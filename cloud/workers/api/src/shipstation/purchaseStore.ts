import { parseDeliveryOrderShipStation } from '../deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument, type DeliveryOrderDocument } from '../deliveryOrderStore.js';
import { mutateDeliveryOrder, type ShipStationOrder } from '../fulfillmentStorePersistence.js';
import type { FulfillmentStoreContext } from '../profileWriteCommerce.js';
import { purchaseState } from './purchaseState.js';
import type { CommandInput } from './orderTransitions.js';
import { rejectIrlShipStationOrder } from './state.js';

export {
  isFailedPurchaseReplay, matchesReviewedError, shipStationQuoteProblem, type ShipStationQuoteEvidence, type ShipStationQuoteSource,
} from './purchaseTransitions.js';

export type LabelOrder = ShipStationOrder & { wallet: string };
type PurchaseOrder = Pick<LabelOrder, 'common' | 'dropId'>;

export function claimFulfillmentShipStationLabelPurchase(args: PurchaseOrder & CommandInput<'purchase-claimed'>) {
  const { common, dropId, body, expected, attemptId, wallet, onWriteAttempt } = args;
  return mutateDeliveryOrder({ common, dropId, deliveryId: body.deliveryId }, 'purchase-claimed', {
    body, expected, attemptId, wallet, onWriteAttempt,
  });
}

export function beginPostageSubmission(args: PurchaseOrder & CommandInput<'purchase-submitting'>) {
  const { common, dropId, body, expected, evidence, nowMs } = args;
  return mutateDeliveryOrder({ common, dropId, deliveryId: body.deliveryId }, 'purchase-submitting', {
    body, expected, evidence, nowMs,
  });
}

export async function loadOrderForLabelAction(common: FulfillmentStoreContext, dropId: string, deliveryId: number) {
  const initial = await loadDeliveryOrderDocument(common, dropId, deliveryId);
  rejectIrlShipStationOrder(initial.data);
  const station = parseDeliveryOrderShipStation(initial.data);
  if (purchaseState(station, common.nowMs) !== 'release-preparation') return initial;
  await mutateDeliveryOrder({ common, deliveryId, dropId }, 'preparation-released', {
    version: initial.version, attemptId: station.labelPurchase.attemptId,
  });
  const refreshed = await loadDeliveryOrderDocument(common, dropId, deliveryId);
  rejectIrlShipStationOrder(refreshed.data);
  return refreshed;
}

export function markExpiredPurchaseUnknown(args: LabelOrder, initial: DeliveryOrderDocument) {
  return mutateDeliveryOrder(args, 'purchase-expired', { version: initial.version, wallet: args.wallet });
}

export function recordPurchaseFailure(args: PurchaseOrder & (
  | { nextStatus: 'unknown' } & CommandInput<'purchase-unknown'>
  | { nextStatus: 'failed' } & CommandInput<'purchase-failed'>
)) {
  const { common, dropId, body, attemptId, shipmentId, wallet, message } = args;
  const order = { common, dropId, deliveryId: body.deliveryId };
  const attempt = { body, attemptId, shipmentId, wallet, message };
  return args.nextStatus === 'unknown'
    ? mutateDeliveryOrder(order, 'purchase-unknown', { ...attempt, acceptedLabel: args.acceptedLabel })
    : mutateDeliveryOrder(order, 'purchase-failed', { ...attempt, evidence: args.evidence, nowMs: args.nowMs });
}
