import type { NotificationOutboxEntry } from '../../../../../shared/notificationOutbox.js';
import { readOrderTracking } from '../../../../../shared/fulfillmentOrderTracking.js';
import { resolveFulfillmentTrackingHref } from '../../../../../shared/fulfillmentTracking.js';
import {
  isBuyerOrderShippedNotificationEligible, retiredShipmentEmailUrl, shipmentEmailHeld, shipmentEmailUrl,
} from '../buyerOrderShipped.js';
import type { CommerceDocumentData } from '../commerceRepositoryTypes.js';
import { isRecord, ProfileReadError } from '../dataAccess.js';
import { parseDeliveryFulfillmentState } from '../deliveryOrderReadModel.js';
import type { LabelChange } from './tracking.js';

export type ShipmentEmailReview = { id?: string };

export type ShipmentEmailIntent =
  | { kind: 'purchase-claimed' | 'shipment-linked' }
  | { kind: 'review-requested'; review: ShipmentEmailReview }
  | { kind: 'review-finished'; id: string }
  | {
      kind: 'label';
      change: LabelChange['kind'];
      trackingChanged: boolean;
      confirmedVoid: boolean;
      matchesRetiredTracking?: (code: string) => boolean;
      review?: ShipmentEmailReview;
      completedReviewId?: string;
    };

type EmailPlan =
  | { kind: 'skip' }
  | { kind: 'finish'; jobId: unknown }
  | {
      kind: 'check';
      readOutbox: boolean;
      trackingChanged: boolean;
      release: boolean;
      confirmedVoid: boolean;
      review?: ShipmentEmailReview;
      reviewId?: string;
      completedReviewId?: string;
      matchesRetiredTracking?: (code: string) => boolean;
    };

export function planShipmentEmail(order: CommerceDocumentData, intent: ShipmentEmailIntent): EmailPlan {
  const saved = order.fulfillmentShippedLabel;
  const reviewId = isRecord(saved) && typeof saved.reviewId === 'string' ? saved.reviewId : undefined;
  if (intent.kind === 'review-finished') {
    return isRecord(saved) && reviewId === intent.id ? { kind: 'finish', jobId: saved.jobId } : { kind: 'skip' };
  }
  const label = intent.kind === 'label' ? intent : undefined;
  const review = intent.kind === 'review-requested' ? intent.review : label?.review;
  const trackingChanged = label?.trackingChanged ?? false;
  const matchesRetiredTracking = label?.matchesRetiredTracking;
  const readOutbox = !!matchesRetiredTracking || reviewId !== undefined ||
    (!!review && parseDeliveryFulfillmentState(order).fulfillmentStatus === 'Shipped');
  if (!readOutbox && !trackingChanged) return { kind: 'skip' };
  return {
    kind: 'check', readOutbox, trackingChanged, reviewId, review, matchesRetiredTracking,
    completedReviewId: label?.completedReviewId,
    confirmedVoid: label?.confirmedVoid ?? false,
    release: reviewId !== undefined && !!label && label.change !== 'keep',
  };
}

type EmailDecision =
  | { kind: 'keep' }
  | { kind: 'hold'; review: ShipmentEmailReview; jobId: string; trackingUrl?: string }
  | { kind: 'resolve'; cancel: boolean; release: boolean };

export function decideShipmentEmail(
  plan: Exclude<EmailPlan, { kind: 'skip' }>,
  before: CommerceDocumentData,
  preview: () => CommerceDocumentData,
  entry: NotificationOutboxEntry | undefined,
  nowMs: number,
): EmailDecision {
  if (plan.kind === 'finish') {
    const cancel = !!entry && entry.jobId === plan.jobId && !isBuyerOrderShippedNotificationEligible(before, entry);
    return { kind: 'resolve', cancel, release: true };
  }
  if (!entry && !plan.trackingChanged) return { kind: 'keep' };
  const { review, reviewId, matchesRetiredTracking } = plan;
  const held = entry && shipmentEmailHeld(before, entry, nowMs);
  if (held && reviewId !== undefined && reviewId !== (review?.id ?? plan.completedReviewId)) {
    if (plan.confirmedVoid) return { kind: 'keep' };
    throw new ProfileReadError('aborted', 409, 'ShipStation is checking the shipment. Refresh the order and try again.');
  }
  if (review && entry) {
    const url = entry.payload ? shipmentEmailUrl(before, entry)
      : resolveFulfillmentTrackingHref(parseDeliveryFulfillmentState(before).fulfillmentTrackingCode);
    const previous = retiredShipmentEmailUrl(before, entry);
    const trackingUrl = url && (matchesRetiredTracking?.(url) || readOrderTracking(preview()).isRetired(url)) ? url : previous;
    if (held && trackingUrl === previous) return { kind: 'keep' };
    return { kind: 'hold', jobId: entry.jobId, review, trackingUrl };
  }
  return {
    kind: 'resolve', release: plan.release,
    cancel: !isBuyerOrderShippedNotificationEligible(preview(), entry, matchesRetiredTracking),
  };
}
