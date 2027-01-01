import { normalizeStripeCheckoutIdentity, stripeCheckoutAnonymousOwnerId } from '../../../../shared/checkoutIdentity.js';
import { DMX_SALE_MAX_QUANTITY } from '../../../../shared/ethereum/dmxSale.js';
import { validDmxShipment } from '../../../../shared/ethereum/dmxShipment.js';
import { DMX_STRIPE_FULFILLMENT_MODE, parseDmxStripeAllocation, parseDmxStripeIdentity, type dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.js';
import type { DmxStripeOrderSummary } from '../../../../shared/ethereum/dmxStripeOrders.js';
import { STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE } from '../../../../shared/fulfillmentSources.js';
import { isPositiveSafeInteger, parsePositiveSafeInteger } from '../../../../shared/positiveInteger.js';
import type { StripeCheckoutStatus } from '../../../../shared/stripeCheckoutState.js';
import { raceReadWithSignal } from './boundedRequest.js';
import { commerceKeys, type CommerceDocumentData, type CommerceDocumentRecord, type D1CommerceRepository } from './commerceRepository.js';
import { buyerShipmentSummary } from './deliveryOrderSummaries.js';
import { dmxAllocationOrderId, type DmxStripeAllocationInput } from './dmxStripeAllocation.js';
import { stripeCheckoutSessionOrderHash } from './stripeCheckout/contract.js';
import type { DmxCheckoutSnapshot } from './stripeCheckout/repository.js';
import { toMillisMaybe } from './time.js';

type ProjectedOrder = DmxStripeOrderSummary & Required<Pick<DmxStripeOrderSummary, 'assignment' | 'revision'>>;
type Checkout = { fields: CommerceDocumentData; status: StripeCheckoutStatus; input: DmxStripeAllocationInput; order: ProjectedOrder };

function sameCards(value: unknown, ids: readonly number[]) {
  return Array.isArray(value) && value.length === ids.length && value.every((id, i) => id === ids[i]);
}

function matchesMetadata(fields: CommerceDocumentData, ids: readonly number[]) {
  return (fields.metadataIds === undefined || sameCards(fields.metadataIds, ids)) &&
    (fields.metadataId === undefined || ids.length === 1 && fields.metadataId === ids[0]);
}

function projectDelivery({ fields, input, order }: Checkout, record: CommerceDocumentRecord | null) {
  if (!record) return;
  const shipment = record.data;
  if (shipment.stripeCheckoutSessionId !== order.sessionId || shipment.dropId !== fields.dropId ||
    shipment.deliveryId !== fields.deliveryId || shipment.source !== STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE ||
    shipment.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE) return;
  try {
    const owner = normalizeStripeCheckoutIdentity(shipment);
    if (owner.ownerKind !== 'anonymous' || owner.authSubject !== fields.authSubject) return;
  } catch {
    return;
  }
  order.revision.delivery = record.version;
  if (shipment.offchainOrderHash !== undefined &&
    shipment.offchainOrderHash !== stripeCheckoutSessionOrderHash(order.sessionId, fields.livemode === true).toString('hex')) return;
  if (shipment.status !== 'ready_to_ship' || shipment.dmxRedemption !== undefined ||
    (shipment.quantity !== undefined && shipment.quantity !== order.quantity)) return;
  const delivery = buyerShipmentSummary({ ...shipment, createdAt: toMillisMaybe(shipment.createdAt),
    processedAt: toMillisMaybe(shipment.processedAt), fulfillmentUpdatedAt: toMillisMaybe(shipment.fulfillmentUpdatedAt) });
  if (!delivery || delivery.items.length !== order.quantity || !validDmxShipment(shipment, delivery, input.chainId)) return;
  const ids = delivery.items.map(item => item.refId);
  if (!matchesMetadata(fields, ids) || !matchesMetadata(shipment, ids)) return;
  if (shipment.dmx !== undefined) {
    const proof = parseDmxStripeAllocation(shipment.dmx);
    if (!proof || proof.chainId !== input.chainId || proof.collectionAddress !== input.collectionAddress ||
      proof.controllerAddress !== input.controllerAddress || proof.orderId !== dmxAllocationOrderId(input) ||
      !sameCards(proof.cardIds, ids)) return;
  }
  order.delivery = delivery;
  order.state = 'ready_to_ship';
  order.assignment = 'confirmed';
}

export type DmxOrderRepository = Pick<D1CommerceRepository, 'getMany'> & {
  stripeCheckouts: Pick<D1CommerceRepository['stripeCheckouts'], 'getDmxCheckouts'>;
};

function projectCheckouts(
  records: (DmxCheckoutSnapshot | null)[],
  network: ReturnType<typeof dmxStripeNetwork>,
  subject: string,
  mode: 'orders' | 'history',
): Checkout[] {
  return records.flatMap((record): Checkout[] => {
    if (!record || record.metadata.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE) return [];
    const { metadata: fields, state: { status, documentVersion } } = record;
    let owner;
    try {
      owner = normalizeStripeCheckoutIdentity(fields);
    } catch (error) {
      if (mode === 'history') return [];
      throw error;
    }
    if (owner.ownerKind !== 'anonymous' || owner.authSubject !== subject) return [];
    const sessionId = record.key.documentId;
    const dmx = parseDmxStripeIdentity(fields.dmx);
    if (fields.dropId !== network.dropId || fields.sessionId !== sessionId || fields.livemode !== network.livemode ||
      !dmx || dmx.chainId !== network.chainId || dmx.collectionAddress !== network.collectionAddress) {
      if (mode === 'history') return [];
      throw new Error('Invalid stored DMX checkout identity.');
    }
    const quantity = parsePositiveSafeInteger(fields.quantity);
    if (!quantity || quantity > DMX_SALE_MAX_QUANTITY) {
      if (mode === 'history') return [];
      throw new Error('Invalid stored DMX quantity.');
    }
    const fulfilled = status === 'fulfilled';
    const retrying = fields.dmxAllocationAttention === true && !fulfilled && status !== 'fulfillment_failed';
    const manualReview = status === 'fulfillment_failed' || retrying;
    const disputed = fulfilled || (!manualReview && record.conflictingShipments);
    const order: ProjectedOrder = {
      sessionId, quantity, revision: { checkout: documentVersion, delivery: 0 }, assignment: disputed ? 'disputed' : 'none',
      state: manualReview ? 'manual_review' : fields.paymentStatus === 'paid' || disputed ? 'allocating' : 'awaiting_payment',
      ...(retrying ? { retrying: true } : {}),
    };
    return [{ fields, status, input: { ...dmx, sessionId, quantity }, order }];
  });
}

export function projectDmxHistory(
  page: Awaited<ReturnType<D1CommerceRepository['queryDmxShipmentHistoryPage']>>,
  network: ReturnType<typeof dmxStripeNetwork>,
  subject: string,
) {
  const checkouts = projectCheckouts(page.checkouts, network, subject, 'history');
  for (const checkout of checkouts) {
    const { deliveryId } = checkout.fields;
    if (checkout.status !== 'fulfilled' || !isPositiveSafeInteger(deliveryId)) continue;
    const key = commerceKeys.deliveryOrder(network.dropId, String(deliveryId));
    projectDelivery(checkout, page.deliveries.get(key.path) ?? null);
  }
  const bySession = new Map(checkouts.map(({ order }) => [order.sessionId, order]));
  const disputes = checkouts.flatMap(({ order }) => order.assignment === 'disputed'
    ? [{ sessionId: order.sessionId, revision: order.revision }] : []);
  const orders = page.orders.flatMap(row => {
    if (row.dropId !== network.dropId) return [];
    if (!row.stripeCheckoutSessionId) return [row];
    const order = bySession.get(row.stripeCheckoutSessionId);
    if (order?.assignment !== 'confirmed' || order.delivery?.deliveryId !== row.deliveryId) return [];
    return [{ ...order.delivery, orderRevision: order.revision }];
  });
  return { orders, nextCursor: page.nextCursor, ...(disputes.length ? { disputes } : {}) };
}

export async function readDmxOrderProjections(
  repository: DmxOrderRepository,
  network: ReturnType<typeof dmxStripeNetwork>,
  sessionIds: readonly string[],
  subject: string,
  signal: AbortSignal,
): Promise<Checkout[]> {
  signal.throwIfAborted();
  const ids = [...new Set(sessionIds)];
  if (!ids.length) return [];
  const records = await raceReadWithSignal(repository.stripeCheckouts.getDmxCheckouts({
    dropId: network.dropId, owner: stripeCheckoutAnonymousOwnerId(subject), sessionIds: ids,
  }), signal);
  signal.throwIfAborted();
  const checkouts = projectCheckouts(records, network, subject, 'orders');
  const fulfilled = checkouts.filter(({ status, fields }) => status === 'fulfilled' && isPositiveSafeInteger(fields.deliveryId));
  if (fulfilled.length) {
    const deliveries = await raceReadWithSignal(repository.getMany(
      fulfilled.map(({ fields }) => commerceKeys.deliveryOrder(network.dropId, String(fields.deliveryId))),
    ), signal);
    signal.throwIfAborted();
    fulfilled.forEach((checkout, index) => projectDelivery(checkout, deliveries[index]));
  }
  return checkouts;
}
