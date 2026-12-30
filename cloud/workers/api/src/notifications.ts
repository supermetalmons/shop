import { normalizeFulfillmentStatus } from '../../../../shared/fulfillmentStatus.js';
import { isMismatchedShipmentTracking, resolveFulfillmentTrackingHref } from '../../../../shared/fulfillmentTracking.js';
import { parseDeliveryOrderShipStation } from './deliveryOrderReadModel.js';
import {
  normalizeNotificationEmailRecipient,
  validateNotificationEmailRecipient,
} from '../../../../shared/notificationSubscription.js';

export { normalizeNotificationEmailRecipient } from '../../../../shared/notificationSubscription.js';
export { resolveDeliveryId as resolveNotificationDeliveryId } from './deliveryOrderIdentity.js';

export type DeliveryReadyToShipStatusSnapshot = {
  status?: unknown;
  source?: unknown;
} | null | undefined;

export type ReadyToShipOrderNotificationPlan = {
  buyerRecipient: string | null;
  shipperRecipients: string[];
  shouldBuildOrderEmailItems: boolean;
};

export function planReadyToShipOrderNotifications(args: {
  buyerEmail: unknown;
  shipperRecipients: readonly unknown[];
}): ReadyToShipOrderNotificationPlan {
  const buyerRecipient = validateNotificationEmailRecipient(args.buyerEmail);
  const shipperRecipients = Array.from(
    new Set(
      args.shipperRecipients
        .map((rawRecipient) => normalizeNotificationEmailRecipient(rawRecipient))
        .filter((recipient): recipient is string => Boolean(recipient)),
    ),
  );
  return {
    buyerRecipient,
    shipperRecipients,
    shouldBuildOrderEmailItems: shipperRecipients.length > 0 || Boolean(buyerRecipient),
  };
}

export function shouldNotifyShippersForDeliveryReadyToShipWrite(args: {
  before?: DeliveryReadyToShipStatusSnapshot;
  after?: DeliveryReadyToShipStatusSnapshot;
  ignoredSources?: readonly string[];
}): boolean {
  const source = typeof args.after?.source === 'string' ? args.after.source : '';
  if (source && args.ignoredSources?.includes(source)) return false;
  return args.after?.status === 'ready_to_ship' && args.before?.status !== 'ready_to_ship';
}

type ShipmentTracking = { fulfillmentTrackingCode?: unknown; shipstation?: unknown };

export function buyerNotificationTrackingUrl(order?: ShipmentTracking | null): string | undefined {
  const url = resolveFulfillmentTrackingHref(order?.fulfillmentTrackingCode);
  if (!url || !order?.shipstation) return url;
  const { shipmentId, label } = parseDeliveryOrderShipStation(order);
  return isMismatchedShipmentTracking(url, shipmentId, label) ? undefined : url;
}

export function shouldNotifyBuyerForDeliveryShippedWrite(args: {
  before?: {
    fulfillmentStatus?: unknown;
    fulfillmentTrackingCode?: unknown;
  } | null;
  after?: ShipmentTracking & {
    fulfillmentStatus?: unknown;
    source?: unknown;
  } | null;
  ignoredSources?: readonly string[];
}): boolean {
  const source = typeof args.after?.source === 'string' ? args.after.source : '';
  if (source && args.ignoredSources?.includes(source)) return false;

  return normalizeFulfillmentStatus(args.before?.fulfillmentStatus) !== 'Shipped' &&
    normalizeFulfillmentStatus(args.after?.fulfillmentStatus) === 'Shipped' &&
    Boolean(buyerNotificationTrackingUrl(args.after));
}
