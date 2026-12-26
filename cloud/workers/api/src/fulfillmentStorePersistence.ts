import { commerceFieldValue, CommerceWriteConflict, type CommerceUnitOfWork } from './commerceRepository.js';
import { isBuyerOrderShippedNotificationEligible, retiredShipmentEmailUrl, shipmentEmailHeld, shipmentEmailUrl } from './buyerOrderShipped.js';
import { resolveFulfillmentTrackingHref } from '../../../../shared/fulfillmentTracking.js';
import type { FulfillmentShipStationLabel } from '../../../../shared/contracts.js';
import { runCommerceTransaction, type CommerceTransactionTarget } from './commerceTransactions.js';
import { isRecord, ProfileReadError } from './dataAccess.js';
import { captureShipStationTracking, type FulfillmentTrackingSource } from './shipstation/state.js';
import { isRetiredShipStationTracking, retainShipStationTracking } from './shipstation/tracking.js';
import { parseDeliveryFulfillmentState } from './deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument, stageFulfillmentOrder, updateDeliveryOrder, type DeliveryOrderDocument } from './deliveryOrderStore.js';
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
    captureShipStationTracking(args.common, committed.tracking);
    return committed.value;
  } catch (error) {
    if (error instanceof CommerceWriteConflict) {
      throw new ProfileReadError('aborted', 409, 'The delivery order changed. Try again.');
    }
    throw error;
  }
}

export type ShipmentEmailReview = { id?: string };
const SHIPMENT_EMAIL_REVIEW_MS = 120_000;

export async function finishShipmentEmailReview(
  args: { common: FulfillmentStoreContext; deliveryId: number; dropId: string },
  review: ShipmentEmailReview,
) {
  if (!review.id) return;
  await runCommerceTransaction({ ...args.common, signal: AbortSignal.timeout(5_000) }, async unit => {
    const record = await loadDeliveryOrderDocument({ repository: unit }, args.dropId, args.deliveryId);
    const saved = record.data.fulfillmentShippedLabel;
    if (!isRecord(saved) || saved.reviewId !== review.id) return;
    const outbox = await unit.getNotificationOutbox(record.key.path, 'shipped');
    if (outbox?.state === 'pending' && saved.jobId === outbox.entries[0].jobId &&
      !isBuyerOrderShippedNotificationEligible(record.data, outbox.entries[0])) {
      await unit.cancelNotificationOutbox(record.key.path, 'shipped', 'order-no-longer-eligible');
    }
    await updateDeliveryOrder(unit, record.key, { fulfillmentShippedLabel: commerceFieldValue.delete() });
  });
}

type DeliveryMutation<T> = {
  value: T;
  updates?: FulfillmentDeliveryOrderUpdates;
  matchesRetiredTracking?: (code: string) => boolean;
  observedVoid?: FulfillmentShipStationLabel;
  trackingEvidence?: readonly FulfillmentShipStationLabel[];
  emailReview?: ShipmentEmailReview;
  completedReviewId?: string;
};

async function reconcileShipmentEmail(
  unit: CommerceUnitOfWork, record: DeliveryOrderDocument, mutation: DeliveryMutation<unknown>, nowMs: number,
): Promise<FulfillmentDeliveryOrderUpdates['fulfillmentShippedLabel']> {
  const { matchesRetiredTracking, emailReview, updates } = mutation;
  const tracking = updates?.fulfillmentTrackingCode;
  const label = updates?.['shipstation.label'];
  const startingPurchase = updates?.['shipstation.labelPurchase.status'] === 'purchasing';
  if (tracking === undefined && !matchesRetiredTracking && !label && !updates?.['shipstation.shipmentId'] && !emailReview &&
    !(startingPurchase && record.data.fulfillmentShippedLabel)) return;

  const fulfillment = parseDeliveryFulfillmentState(record.data);
  const saved = record.data.fulfillmentShippedLabel;
  const reviewing = isRecord(saved) && typeof saved.reviewId === 'string';
  const inspect = matchesRetiredTracking || reviewing || (emailReview && fulfillment.fulfillmentStatus === 'Shipped');
  const outbox = inspect ? await unit.getNotificationOutbox(record.key.path, 'shipped') : null;
  const entry = outbox?.state === 'pending' ? outbox.entries[0] : undefined;
  if (!entry && tracking === undefined) return;

  const held = entry && shipmentEmailHeld(record.data, entry, nowMs);
  if (held && reviewing && saved.reviewId !== (emailReview?.id ?? mutation.completedReviewId)) {
    if (mutation.observedVoid) return;
    throw new ProfileReadError('aborted', 409, 'ShipStation is checking the shipment. Refresh the order and try again.');
  }
  const after = updates ? unit.previewUpdate(record.key, updates).data : record.data;
  if (emailReview && entry) {
    const url = entry.payload ? shipmentEmailUrl(record.data, entry) : resolveFulfillmentTrackingHref(fulfillment.fulfillmentTrackingCode);
    const previous = retiredShipmentEmailUrl(record.data, entry);
    const retired = url && (matchesRetiredTracking?.(url) || isRetiredShipStationTracking(after, url)) ? url : previous;
    if (!held || retired !== previous) {
      const reviewId = emailReview.id ??= crypto.randomUUID();
      return {
        jobId: entry.jobId, reviewId, reviewUntilMs: nowMs + SHIPMENT_EMAIL_REVIEW_MS,
        ...(retired ? { trackingUrl: retired } : {}),
      };
    }
    return;
  }

  if (!isBuyerOrderShippedNotificationEligible(after, entry, matchesRetiredTracking)) {
    await unit.cancelNotificationOutbox(record.key.path, 'shipped', 'order-no-longer-eligible');
  }
  if (reviewing && label) return commerceFieldValue.delete();
}

export async function mutateDeliveryOrder<T>(args: {
  build: (document: DeliveryOrderDocument) => DeliveryMutation<T>;
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
}): Promise<T> {
  return runFulfillmentTransition(args, async (unit, record) => {
    const { updates: changes, ...mutation } = args.build(record);
    const updates = { ...changes };
    retainShipStationTracking(record.data, updates, mutation.observedVoid, mutation.trackingEvidence);
    const patch = changes || updates.fulfillmentLabelTracking ? updates : undefined;
    const review = await reconcileShipmentEmail(unit, record, { ...mutation, updates: patch }, args.common.nowMs);
    const tracking = await stageFulfillmentOrder(unit, record, review ? { ...patch, fulfillmentShippedLabel: review } : patch);
    return { tracking, value: mutation.value };
  });
}
