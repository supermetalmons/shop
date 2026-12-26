import { commerceFieldValue, CommerceWriteConflict, type CommerceUnitOfWork } from './commerceRepository.js';
import { transitionShipStation, type CommandArgs, type CommandResult, type ShipStationCommand } from './shipstation/orderTransitions.js';
import type { OrderTransition } from './shipstation/transitionTypes.js';
import { decideShipmentEmail, planShipmentEmail, type ShipmentEmailReview } from './shipstation/shipmentEmail.js';
import { runCommerceTransaction, type CommerceTransactionTarget } from './commerceTransactions.js';
import { ProfileReadError } from './dataAccess.js';
import { captureShipStationTracking, type FulfillmentTrackingSource } from './shipstation/state.js';
import { loadDeliveryOrderDocument, stageFulfillmentOrder, type DeliveryOrderDocument } from './deliveryOrderStore.js';
import type { FulfillmentDeliveryOrderUpdates } from './fulfillmentDeliveryOrderUpdates.js';
import type { FulfillmentStoreContext } from './profileWriteCommerce.js';

export type FulfillmentTransaction = {
  common: CommerceTransactionTarget & Pick<FulfillmentStoreContext, 'orderTracking'>;
  deliveryId: number;
  dropId: string;
};

export async function runFulfillmentTransition<T>(
  args: FulfillmentTransaction,
  transition: (unit: CommerceUnitOfWork, record: DeliveryOrderDocument) => Promise<{ tracking: FulfillmentTrackingSource; value: T }>,
): Promise<T> {
  try {
    const committed = await runCommerceTransaction(args.common, async unit => {
      const record = await loadDeliveryOrderDocument({ repository: unit }, args.dropId, args.deliveryId);
      return transition(unit, record);
    });
    if (args.common.orderTracking) captureShipStationTracking(args.common, committed.tracking);
    return committed.value;
  } catch (error) {
    if (error instanceof CommerceWriteConflict) {
      throw new ProfileReadError('aborted', 409, 'The delivery order changed. Try again.');
    }
    throw error;
  }
}

export type { ShipmentEmailReview } from './shipstation/shipmentEmail.js';

const SHIPMENT_EMAIL_REVIEW_MS = 120_000;

export type ShipStationOrder = { common: FulfillmentStoreContext; deliveryId: number; dropId: string };

async function stageShipStationOrder(
  unit: CommerceUnitOfWork, record: DeliveryOrderDocument, { updates, email }: OrderTransition<unknown>, nowMs: number,
): Promise<DeliveryOrderDocument> {
  const plan = email && planShipmentEmail(record.data, email);
  if (!plan || plan.kind === 'skip') return stageFulfillmentOrder(unit, record, updates);
  const outbox = plan.kind === 'finish' || plan.readOutbox ? await unit.getNotificationOutbox(record.key.path, 'shipped') : null;
  const entry = outbox?.state === 'pending' ? outbox.entries[0] : undefined;
  const preview = () => updates ? unit.previewUpdate(record.key, updates).data : record.data;
  const decision = decideShipmentEmail(plan, record.data, preview, entry, nowMs);
  let review: FulfillmentDeliveryOrderUpdates['fulfillmentShippedLabel'];
  switch (decision.kind) {
    case 'hold':
      decision.review.id ??= crypto.randomUUID();
      review = {
        jobId: decision.jobId, reviewId: decision.review.id,
        reviewUntilMs: nowMs + SHIPMENT_EMAIL_REVIEW_MS,
        ...(decision.trackingUrl ? { trackingUrl: decision.trackingUrl } : {}),
      };
      break;
    case 'resolve':
      if (decision.cancel) await unit.cancelNotificationOutbox(record.key.path, 'shipped', 'order-no-longer-eligible');
      if (decision.release) review = commerceFieldValue.delete();
      break;
    case 'keep':
      break;
  }
  return stageFulfillmentOrder(unit, record, review ? { ...updates, fulfillmentShippedLabel: review } : updates);
}

async function applyCommand<K extends ShipStationCommand>(
  unit: CommerceUnitOfWork, record: DeliveryOrderDocument, { common, deliveryId, dropId }: ShipStationOrder,
  ...request: CommandArgs<K>
) {
  const { nowMs } = common;
  const change = transitionShipStation({ record, nowMs, dropId, deliveryId }, ...request);
  const tracking = await stageShipStationOrder(unit, record, change, nowMs);
  return { tracking, value: change.value };
}

export async function finishShipmentEmailReview(args: ShipStationOrder, review: ShipmentEmailReview) {
  const { id } = review;
  if (!id) return;
  await runCommerceTransaction({ ...args.common, signal: AbortSignal.timeout(5_000) }, async unit => {
    const record = await loadDeliveryOrderDocument({ repository: unit }, args.dropId, args.deliveryId);
    await applyCommand(unit, record, args, 'review-finished', { id });
  });
}

export function mutateDeliveryOrder<K extends ShipStationCommand>(
  args: ShipStationOrder, ...request: CommandArgs<K>
): Promise<CommandResult<K>> {
  return runFulfillmentTransition(args, (unit, record) => applyCommand(unit, record, args, ...request));
}
