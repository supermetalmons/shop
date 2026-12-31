import { randomInt } from 'crypto';
import { CommerceWriteConflict, commerceFieldValue, commerceKeys, type CommerceDocumentKey } from '../commerceRepository.js';
import { runCommerceTransaction } from '../commerceTransactions.js';
import { createDeliveryOrder } from '../deliveryOrderStore.js';
import {
  applyStripeCheckoutTransition,
  runStripeCheckoutTransition,
  type StripeCheckoutCommerceContext,
} from './commerce.js';
import { stripeCheckoutJsonObject, stripeCheckoutWriteData } from './writes.js';
import {
  buildStripeOffchainDeliveryOrderDocument,
  buildStripeOffchainOrderMarkerDocument,
  type StripeOffchainDeliveryOrderDocumentInput,
} from './contract.js';
import {
  requireStripeReceiptClaimCode,
  STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE,
} from '../../../../../shared/stripeReceiptClaims.js';
import {
  normalizedMetadataIds,
  stripeFulfillmentTransitions,
  type StripeCheckoutFulfillmentCompletionFields,
  type StripeCheckoutFulfillmentStart,
  type StripeFulfillmentDelivery,
} from './transitions.js';
import { StripeCheckoutProcessingAttemptOwnershipCheckError } from './errors.js';
import { DMX_STRIPE_FULFILLMENT_MODE, parseDmxStripeAllocation } from '../../../../../shared/ethereum/dmxStripe.js';

type StripeOffchainDeliveryOrderMarker = {
  deliveryId: number;
  metadataId?: number;
  metadataIds?: number[];
  receiptTx?: string | null;
};
type WithoutDeliveryId<T> = T extends unknown ? Omit<T, 'deliveryId'> : never;
export type StripeOffchainDeliveryOrderDraft = WithoutDeliveryId<StripeOffchainDeliveryOrderDocumentInput>;
export type StripeOffchainDeliveryOrderResult =
  | { checkoutStatus: 'fulfilled'; deliveryId: number; created?: boolean }
  | { checkoutStatus: 'already_fulfilled'; deliveryId?: number }
  | { checkoutStatus: 'stale_processing_attempt' };

type StripeReceiptClaimCreate = {
  version: 1;
  namespace: typeof STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE;
  code: string;
  dropId: string;
  deliveryId: number;
  owner: string;
  ownerKind: StripeOffchainDeliveryOrderDraft['ownerKind'];
  authSubject?: string;
  receiptOwner: string;
  boxId: number;
  variantKey?: string;
  offchainOrderHash: string;
  stripeCheckoutSessionId?: string | null;
  status: 'unclaimed';
  createdAt: ReturnType<typeof commerceFieldValue.serverTimestamp>;
};

function createStripeCheckoutProcessingAttemptId(nowMs: number): string {
  return `${nowMs.toString(36)}:${randomInt(0, 2 ** 32).toString(36)}`;
}

export async function recordStripeCheckoutRetryableFulfillmentError(params: {
  commerce: StripeCheckoutCommerceContext;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  summarizeError: (err: unknown) => unknown;
  err: unknown;
  attempt: number;
  retryDelayMs: number;
  processingAttemptId?: string;
}): Promise<'recorded' | 'stale'> {
  const { commerce, checkoutKey, processingAttemptId, attempt } = params;
  const error = params.summarizeError(params.err);
  const nextRetryAtMs = Date.now() + params.retryDelayMs;
  return runStripeCheckoutTransition(commerce, checkoutKey, checkout =>
    stripeFulfillmentTransitions.recordRetry(checkout, { processingAttemptId, attempt, error, nextRetryAtMs }),
  ).catch(cause => {
    if (!processingAttemptId) return 'recorded' as const;
    throw new StripeCheckoutProcessingAttemptOwnershipCheckError(cause);
  });
}

export async function markStripeCheckoutFulfillmentFulfilled(
  commerce: StripeCheckoutCommerceContext,
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>,
  params: StripeFulfillmentDelivery,
) {
  return runStripeCheckoutTransition(commerce, checkoutKey, checkout =>
    stripeFulfillmentTransitions.fulfill(checkout, params),
  ).catch(error => {
    if (!params.processingAttemptId) throw error;
    throw new StripeCheckoutProcessingAttemptOwnershipCheckError(error);
  });
}

function positiveInteger(value: unknown): number | undefined {
  const numeric = Math.floor(Number(value));
  return Number.isFinite(numeric) && numeric > 0 ? numeric : undefined;
}

function receiptTxMaybe(value: unknown): string | null | undefined {
  if (typeof value === 'string') return value;
  if (value === null) return null;
  return undefined;
}

function readStripeOffchainDeliveryOrderMarker(marker: Record<string, unknown>): StripeOffchainDeliveryOrderMarker | null {
  const deliveryId = Math.floor(Number(marker.deliveryId));
  if (!Number.isFinite(deliveryId) || deliveryId <= 0) return null;
  const metadataId = positiveInteger(marker.metadataId);
  const metadataIds = normalizedMetadataIds(marker.metadataIds, metadataId);
  const receiptTx = receiptTxMaybe(marker.receiptTx);
  return {
    deliveryId,
    ...(metadataId ? { metadataId } : {}),
    ...(metadataIds.length ? { metadataIds } : {}),
    ...(typeof receiptTx === 'string' || receiptTx === null ? { receiptTx } : {}),
  };
}

export async function fetchStripeOffchainDeliveryOrderMarker(params: {
  commerce: StripeCheckoutCommerceContext;
  dropId: string;
  orderHashHex: string;
}): Promise<StripeOffchainDeliveryOrderMarker | null> {
  params.commerce.signal?.throwIfAborted();
  const marker = await params.commerce.repository.get(commerceKeys.offchainOrder(params.dropId, params.orderHashHex));
  params.commerce.signal?.throwIfAborted();
  return marker ? readStripeOffchainDeliveryOrderMarker(marker.data) : null;
}

export async function startStripeCheckoutFulfillmentDocument(params: {
  commerce: StripeCheckoutCommerceContext;
  dropId: string;
  sessionId: string;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  expectedLivemode?: boolean;
  nowMs?: number;
}): Promise<StripeCheckoutFulfillmentStart> {
  const { commerce, dropId, sessionId, checkoutKey, expectedLivemode } = params;
  const nowMs = Math.floor(Number(params.nowMs ?? Date.now()));
  const processingAttemptId = createStripeCheckoutProcessingAttemptId(nowMs);
  return runStripeCheckoutTransition(commerce, checkoutKey, checkout =>
    stripeFulfillmentTransitions.start(checkout, { dropId, sessionId, expectedLivemode, nowMs, processingAttemptId }),
  );
}

export async function markDmxStripeAllocationAttention(commerce: StripeCheckoutCommerceContext,
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>, processingAttemptId: string, reason: string): Promise<boolean> {
  return runStripeCheckoutTransition(commerce, checkoutKey, checkout =>
    stripeFulfillmentTransitions.attention(checkout, processingAttemptId, reason),
  );
}

export async function releaseStripeCheckoutFulfillmentForRetry(
  commerce: StripeCheckoutCommerceContext,
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>,
  err: unknown,
  params: {
    summarizeError: (err: unknown) => unknown;
    processingAttemptId: string;
    attempt: number;
  },
) {
  const { processingAttemptId, attempt } = params;
  return runStripeCheckoutTransition(commerce, checkoutKey, checkout =>
    stripeFulfillmentTransitions.release(checkout, { processingAttemptId, attempt, summarizeError: () => params.summarizeError(err) }),
  ).catch(error => {
    throw new StripeCheckoutProcessingAttemptOwnershipCheckError(error);
  });
}

export async function markStripeCheckoutFulfillmentFailed(
  commerce: StripeCheckoutCommerceContext,
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>,
  err: unknown,
  params: {
    summarizeError: (err: unknown) => unknown;
    sessionIdentity?: { dropId: string; sessionId: string };
    processingAttemptId?: string;
  },
) {
  const { processingAttemptId, sessionIdentity } = params;
  const error = params.summarizeError(err);
  return runStripeCheckoutTransition(commerce, checkoutKey, checkout =>
    stripeFulfillmentTransitions.fail(checkout, { processingAttemptId, sessionIdentity, error }),
  );
}

export function publishStripeOffchainDeliveryOrder(params: {
  commerce: StripeCheckoutCommerceContext;
  order: StripeOffchainDeliveryOrderDraft;
  checkoutKey: CommerceDocumentKey<'stripe_checkout'>;
  deliveryId: number;
  claimCodes: readonly string[];
  processingAttemptId?: string;
  fulfillmentCompletionFields?: StripeCheckoutFulfillmentCompletionFields;
}): Promise<StripeOffchainDeliveryOrderResult> {
  const { commerce, order, checkoutKey, deliveryId, claimCodes } = params;
  const { dropId, orderHashHex } = order;
  const metadataIds = normalizedMetadataIds(order.metadataIds, order.metadataId);
  const markerKey = commerceKeys.offchainOrder(dropId, orderHashHex);
  const orderKey = commerceKeys.deliveryOrder(dropId, String(deliveryId));
  const claimKeys = claimCodes.map((claimCode) => commerceKeys.claimCode(claimCode));
  return runCommerceTransaction(commerce, async (tx) => {
    await tx.prefetch([markerKey, checkoutKey]);
    const marker = await tx.get(markerKey);
    const checkout = await tx.stripeCheckouts.get(checkoutKey);
    if (marker && order.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE) {
      const stored = parseDmxStripeAllocation(marker.data.dmx);
      if (marker.data.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE || !stored ||
        JSON.stringify(stored) !== JSON.stringify(parseDmxStripeAllocation(order.dmx))) {
        throw new Error('Stripe DMX order allocation conflicts with its existing delivery');
      }
    }
    const existingOrder = marker && readStripeOffchainDeliveryOrderMarker(marker.data);
    const transition = stripeFulfillmentTransitions.fulfill(checkout, {
      ...(existingOrder ?? { deliveryId, metadataIds, receiptTx: order.receiptTx }),
      processingAttemptId: params.processingAttemptId,
      fulfillmentCompletionFields: params.fulfillmentCompletionFields,
    });
    const checkoutStatus = transition.value.status;
    if (checkoutStatus === 'stale_processing_attempt') return { checkoutStatus };
    if (existingOrder) {
      await applyStripeCheckoutTransition(tx, checkoutKey, checkout, transition, commerce);
      return { deliveryId: existingOrder.deliveryId, checkoutStatus };
    }
    if (checkoutStatus === 'already_fulfilled') {
      const deliveryId = positiveInteger(checkout?.metadata.deliveryId);
      return deliveryId ? { deliveryId, checkoutStatus } : { checkoutStatus };
    }

    if (order.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE &&
      await tx.isDmxRedemptionOrderIdReserved(order.dmx.chainId, order.dmx.collectionAddress, deliveryId)) {
      throw new CommerceWriteConflict('already-exists');
    }

    const stripeReceiptClaims = order.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE ? [] : metadataIds.map((boxId, index) => ({
      code: requireStripeReceiptClaimCode(claimCodes[index]),
      boxId,
      status: 'unclaimed',
    }));
    const deliveryOrder: StripeOffchainDeliveryOrderDocumentInput = order.fulfillmentMode === DMX_STRIPE_FULFILLMENT_MODE
      ? { ...order, deliveryId, metadataIds } : {
      ...order,
      deliveryId,
      metadataIds,
      stripeReceiptClaims,
    };
    await tx.prefetch([orderKey, ...claimKeys]);
    const { stripeCheckoutSessionId, ...orderFields } = buildStripeOffchainDeliveryOrderDocument(deliveryOrder);
    await createDeliveryOrder(tx, orderKey, {
      ...orderFields,
      addressSnapshot: stripeCheckoutJsonObject(orderFields.addressSnapshot),
      ...(stripeCheckoutSessionId === undefined ? {} : { stripeCheckoutSessionId }),
      processedAt: commerceFieldValue.serverTimestamp(),
      createdAt: commerceFieldValue.serverTimestamp(),
    });
    await tx.create(markerKey, stripeCheckoutWriteData({
      ...buildStripeOffchainOrderMarkerDocument(deliveryOrder),
      createdAt: commerceFieldValue.serverTimestamp(),
    }));
    if (deliveryOrder.fulfillmentMode !== DMX_STRIPE_FULFILLMENT_MODE) for (const [index, claim] of stripeReceiptClaims.entries()) {
      await tx.create(claimKeys[index], stripeCheckoutWriteData({
        version: 1,
        namespace: STRIPE_RECEIPT_CLAIM_CODE_NAMESPACE,
        code: claim.code,
        dropId,
        deliveryId,
        owner: order.owner,
        ownerKind: order.ownerKind,
        ...(order.authSubject ? { authSubject: order.authSubject } : {}),
        receiptOwner: deliveryOrder.receiptOwner,
        boxId: claim.boxId,
        ...(order.variantKey ? { variantKey: order.variantKey } : {}),
        offchainOrderHash: order.orderHashHex,
        stripeCheckoutSessionId: order.stripeSession.id,
        status: 'unclaimed',
        createdAt: commerceFieldValue.serverTimestamp(),
      } satisfies StripeReceiptClaimCreate));
    }
    await applyStripeCheckoutTransition(tx, checkoutKey, checkout, transition, commerce);
    return { deliveryId, checkoutStatus, created: true };
  }, { shouldRetry: (error) => error.code === 'aborted' });
}
