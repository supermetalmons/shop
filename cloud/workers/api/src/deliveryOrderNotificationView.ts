import { validateNotificationEmailRecipient } from '../../../../shared/notificationSubscription.js';
import { buyerNotificationTrackingUrl, resolveNotificationDeliveryId, shouldNotifyBuyerForDeliveryShippedWrite } from './notifications.js';
import { parseDeliveryAddressSnapshot, parseDeliveryOrderOwnership, parseDeliveryOrderStatus } from './deliveryOrderReadModel.js';
import { buildBuyerVisibleOrderEmailItems, buildShipperVisibleOrderEmailItems } from './orderEmailItems.js';
import { summarizeShipperReadyOrderItems } from './notificationEmails.js';

export function parseDeliveryOrderNotificationView(order: Record<string, unknown>) {
  return {
    ...parseDeliveryOrderStatus(order),
    owner: parseDeliveryOrderOwnership(order).owner ?? '',
    resolveDeliveryId: (deliveryDocId: number | string, dropId?: string) => resolveNotificationDeliveryId({
      deliveryDocId,
      storedDeliveryId: order.deliveryId,
      dropId,
      storedDropId: order.dropId,
    }),
    get buyerRecipient() {
      return validateNotificationEmailRecipient(parseDeliveryAddressSnapshot(order).email);
    },
    get trackingUrl() {
      return buyerNotificationTrackingUrl(order);
    },
    get shippedWithTracking() {
      return shouldNotifyBuyerForDeliveryShippedWrite({ after: order });
    },
    buyerItems: (dropId: string) => buildBuyerVisibleOrderEmailItems(order, { dropId }),
    shipperItems: (dropId: string) => buildShipperVisibleOrderEmailItems(order, { dropId }),
    get shipperSummary() {
      return summarizeShipperReadyOrderItems(order);
    },
  };
}

export type DeliveryOrderNotificationView = ReturnType<typeof parseDeliveryOrderNotificationView>;
