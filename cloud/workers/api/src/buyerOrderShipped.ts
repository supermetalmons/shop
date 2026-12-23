import { parseDeliveryOrderNotificationView, type DeliveryOrderNotificationView } from './deliveryOrderNotificationView.js';
import { parseFulfillmentTrackingOwnership } from './deliveryOrderReadModel.js';
import type { NotificationOutboxEntry } from '../../../../shared/notificationOutbox.js';
import { resolveFulfillmentTrackingHref } from '../../../../shared/trackingLinks.js';
import { isRecord } from './dataAccess.js';
import { isBuyerTrackingEligible } from './shipstation/tracking.js';
import { buildBuyerOrderShippedEmailContent } from './notificationEmails.js';
import { shouldNotifyBuyerForDeliveryShippedWrite } from './notifications.js';
import { isInternalReceiptDeliveryOrderSource } from '../../../../shared/fulfillmentSources.js';
import {
  createNotificationEmailJobV1,
  isNotificationEmailIdempotencyKey,
  isNotificationEmailJobId,
  type NotificationEmailJobV1,
} from '../../../../shared/notificationEmailJob.js';
import { fulfillmentProductForDrop } from '../../../../shared/fulfillmentProducts.js';

const BUYER_ORDER_SHIPPED_EMAIL_PENDING = 'pending' as const;
export const BUYER_ORDER_SHIPPED_EMAIL_QUEUED = 'queued' as const;

export type BuyerOrderShippedDecision =
  | {
      kind: 'send';
      deliveryId: number;
      idempotencyKey: string;
      jobId: string;
    }
  | {
      kind: 'skip';
      clearPending: boolean;
      reason:
        | 'already-queued'
        | 'publication-failed'
        | 'cancelled'
        | 'ignored-source'
        | 'invalid-delivery-id'
        | 'missing-or-invalid-recipient'
        | 'not-first-shipped-with-tracking'
        | 'pending-no-longer-shipped'
        | 'already-pending';
    };

type DeliveryOrder = Record<string, unknown>;

function isIgnoredSource(order: DeliveryOrderNotificationView): boolean {
  return isInternalReceiptDeliveryOrderSource(order.source) || order.source === 'ethereum';
}

function shippedWithTracking(order: DeliveryOrderNotificationView): boolean {
  return !isIgnoredSource(order) && order.shippedWithTracking;
}

type ShipmentEmail = Pick<NotificationOutboxEntry, 'jobId' | 'payload' | 'trackingUrl'>;

function legacyShipmentEmailUrl(payload: NotificationEmailJobV1) {
  return resolveFulfillmentTrackingHref(/^Tracking: (.+)$/m.exec(payload.text)?.[1]);
}

export function shipmentEmailUrl(order: DeliveryOrder, entry?: ShipmentEmail) {
  if (entry?.payload) return entry.trackingUrl ?? legacyShipmentEmailUrl(entry.payload);
  const url = parseDeliveryOrderNotificationView(order).trackingUrl;
  return url && isBuyerTrackingEligible(order, url) ? url : undefined;
}

export function retiredShipmentEmailUrl(order: DeliveryOrder, entry?: ShipmentEmail) {
  const saved = order.fulfillmentShippedLabel;
  return entry && isRecord(saved) && saved.jobId === entry.jobId && typeof saved.trackingUrl === 'string'
    ? saved.trackingUrl : undefined;
}

export function shipmentEmailHeld(order: DeliveryOrder, entry: ShipmentEmail, nowMs: number) {
  const saved = order.fulfillmentShippedLabel;
  return isRecord(saved) && saved.jobId === entry.jobId && typeof saved.reviewUntilMs === 'number' &&
    saved.reviewUntilMs > nowMs;
}

export function isBuyerOrderShippedNotificationEligible(
  order: DeliveryOrder,
  entry?: ShipmentEmail,
  matchesRetiredTracking?: (code: string) => boolean,
): boolean {
  const notification = parseDeliveryOrderNotificationView(order);
  if (!shippedWithTracking(notification) || !notification.buyerRecipient) return false;
  const retiredUrl = retiredShipmentEmailUrl(order, entry);
  const url = !entry?.payload && retiredUrl && parseFulfillmentTrackingOwnership(order)?.mode !== 'manual'
    ? retiredUrl : shipmentEmailUrl(order, entry);
  if (!url) return false;
  return isBuyerTrackingEligible(order, url, retiredUrl === url || matchesRetiredTracking?.(url));
}

export function decideBuyerOrderShippedNotification(args: {
  before: DeliveryOrder;
  after: DeliveryOrder;
  deliveryDocId: number;
  dropId: string;
  emailState?: unknown;
  createJobId?: () => string;
}): BuyerOrderShippedDecision {
  const after = parseDeliveryOrderNotificationView(args.after);
  const pending = args.emailState === BUYER_ORDER_SHIPPED_EMAIL_PENDING;
  if (args.emailState === 'failed' || args.emailState === 'cancelled') {
    return { kind: 'skip', clearPending: false, reason: args.emailState === 'failed' ? 'publication-failed' : 'cancelled' };
  }
  if (args.emailState === BUYER_ORDER_SHIPPED_EMAIL_QUEUED) {
    return { kind: 'skip', clearPending: false, reason: 'already-queued' };
  }
  if (isIgnoredSource(after)) {
    return { kind: 'skip', clearPending: pending, reason: 'ignored-source' };
  }

  if (pending && !after.shippedWithTracking) {
    return { kind: 'skip', clearPending: true, reason: 'pending-no-longer-shipped' };
  }
  if (!pending && (!shouldNotifyBuyerForDeliveryShippedWrite(args) || !shipmentEmailUrl(args.after))) {
    return { kind: 'skip', clearPending: false, reason: 'not-first-shipped-with-tracking' };
  }

  const deliveryId = after.resolveDeliveryId(String(args.deliveryDocId));
  if (!deliveryId) return { kind: 'skip', clearPending: pending, reason: 'invalid-delivery-id' };
  if (!after.buyerRecipient) {
    return { kind: 'skip', clearPending: pending, reason: 'missing-or-invalid-recipient' };
  }

  if (pending) return { kind: 'skip', clearPending: false, reason: 'already-pending' };
  const jobId = args.createJobId ? args.createJobId() : crypto.randomUUID();
  if (!isNotificationEmailJobId(jobId)) throw new Error('Invalid buyer order shipped notification job ID');
  const idempotencyKey = `${args.dropId}:${deliveryId}:order_shipped`;
  if (!isNotificationEmailIdempotencyKey(idempotencyKey)) {
    throw new Error('Invalid buyer order shipped notification idempotency key');
  }
  return { kind: 'send', deliveryId, idempotencyKey, jobId };
}

export async function createBuyerOrderShippedNotificationJob(args: {
  deliveryId: number;
  dropId: string;
  idempotencyKey: string;
  jobId: string;
  order: DeliveryOrder;
}): Promise<{ payload: NotificationEmailJobV1; trackingUrl: string }> {
  const order = parseDeliveryOrderNotificationView(args.order);
  const trackingUrl = shipmentEmailUrl(args.order);
  if (!trackingUrl) throw new Error('Buyer order shipped notification requires a valid tracking URL');
  const recipient = order.buyerRecipient;
  if (!recipient) throw new Error('Buyer order shipped notification requires a valid recipient');
  const drop = fulfillmentProductForDrop(args.dropId);
  if (!drop?.buyerNotifications) throw new Error('Buyer order shipped notification requires a supported drop');
  const message = {
    idempotencyKey: args.idempotencyKey,
    recipients: [recipient],
    dropId: args.dropId,
    dropName: drop.displayName,
    deliveryId: args.deliveryId,
    items: await order.buyerItems(args.dropId),
    trackingUrl,
  };
  const email = buildBuyerOrderShippedEmailContent(message);
  const payload = createNotificationEmailJobV1({
    jobId: args.jobId,
    kind: 'buyer_order_shipped',
    idempotencyKey: message.idempotencyKey,
    recipients: message.recipients,
    subject: email.subject,
    text: email.text,
    html: email.html,
    context: { dropId: args.dropId, deliveryId: args.deliveryId },
  });
  return { payload, trackingUrl };
}
