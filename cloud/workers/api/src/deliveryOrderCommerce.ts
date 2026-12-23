import { shippedNotificationState } from '../../../../shared/notificationOutbox.js';
import { NOTIFICATION_PUBLICATION_RETRY_WINDOW_MS } from './notificationOutboxPublication.js';
import type { FulfillmentStatus } from '../../../../shared/fulfillmentStatus.js';
import type { DeliveryOrderFulfillmentResponse } from '../../../../shared/api/fulfillment.js';
import {
  fulfillmentTrackingForShipment, isShipStationLabelTrackingCode, sanitizeFulfillmentTrackingCode, shipStationTrackingHref,
} from '../../../../shared/fulfillmentTracking.js';
import { parseDeliveryOrderShipStation } from './deliveryOrderReadModel.js';
import {
  decideBuyerOrderShippedNotification,
  isBuyerOrderShippedNotificationEligible,
  type BuyerOrderShippedDecision,
} from './buyerOrderShipped.js';
import {
  CommerceWriteConflict,
  commerceFieldValue,
  type CommerceDocumentData,
  type CommerceUnitOfWork,
  type D1CommerceRepository,
} from './commerceRepository.js';
import { runCommerceTransaction, type CommerceTransactionTarget } from './commerceTransactions.js';
import { ProfileReadError } from './dataAccess.js';
import {
  deliveryOrderFulfillmentDocument,
  loadDeliveryOrderDocument,
  updateDeliveryOrder,
  type DeliveryOrderFulfillmentDocument,
} from './deliveryOrderStore.js';
import type { DeliveryOrderFulfillmentUpdates } from './deliveryOrderUpdates.js';

type DeliveryOrderFulfillmentMutation = {
  decision: BuyerOrderShippedDecision;
  order: CommerceDocumentData;
  response: DeliveryOrderFulfillmentResponse;
};

async function loadDeliveryOrderFulfillment(
  reader: Pick<D1CommerceRepository, 'get'>,
  dropId: string,
  deliveryId: number,
): Promise<DeliveryOrderFulfillmentDocument> {
  const record = await loadDeliveryOrderDocument({ repository: reader }, dropId, deliveryId);
  return deliveryOrderFulfillmentDocument(record);
}

async function withDeliveryOrderFulfillment<T>(
  args: { common: CommerceTransactionTarget; deliveryId: number; dropId: string },
  operation: (unit: CommerceUnitOfWork, document: DeliveryOrderFulfillmentDocument) => Promise<T>,
): Promise<T> {
  try {
    return await runCommerceTransaction(args.common, async (unit) => {
      const document = await loadDeliveryOrderFulfillment(unit, args.dropId, args.deliveryId);
      return operation(unit, document);
    });
  } catch (error) {
    if (error instanceof CommerceWriteConflict) {
      throw new ProfileReadError('aborted', 409, 'The delivery order changed. Try again.');
    }
    throw error;
  }
}

export function setDeliveryOrderFulfillment(args: {
  common: CommerceTransactionTarget;
  createNotificationJobId: () => string;
  deliveryId: number;
  dropId: string;
  status: FulfillmentStatus | '' | null;
  expectedStatus?: string;
  trackingCode?: string;
  useCarrierTracking?: boolean;
  wallet: string;
}): Promise<DeliveryOrderFulfillmentMutation> {
  return withDeliveryOrderFulfillment(args, async (unit, document) => {
    if (args.expectedStatus !== undefined && args.expectedStatus !== (document.fulfillment.fulfillmentStatus ?? 'unset')) {
      throw new ProfileReadError('aborted', 409, 'Refresh the order and try again. The fulfillment status may have changed.');
    }
    const existingOutbox = await unit.getNotificationOutbox(document.key.path, 'shipped');
    let outbox = existingOutbox;
    const cancelledBeforeSend = existingOutbox?.state === 'cancelled' && existingOutbox.attemptCount === 0 &&
      existingOutbox.entries[0]?.state === 'pending' &&
      existingOutbox.entries[0].idempotencyKey === `${args.dropId}:${args.deliveryId}:order_shipped`;
    const nextStatus = args.status || '';
    const { shipmentId, label } = parseDeliveryOrderShipStation(document.data);
    const unlinked = label && label.shipmentId !== shipmentId;
    let nextTrackingCode = document.fulfillment.fulfillmentTrackingCode;
    const preserveLegacyTracking = !shipmentId && label && nextTrackingCode &&
      args.trackingCode === undefined && !args.useCarrierTracking;
    if (preserveLegacyTracking) {
      nextTrackingCode = fulfillmentTrackingForShipment(nextTrackingCode, label, document.fulfillment.fulfillmentStatus);
    } else if (nextStatus === 'Shipped') {
      if (args.trackingCode !== undefined) nextTrackingCode = sanitizeFulfillmentTrackingCode(args.trackingCode);
      if (unlinked && (args.useCarrierTracking || isShipStationLabelTrackingCode(nextTrackingCode, label))) {
        throw new ProfileReadError('failed-precondition', 409, 'Check the label in ShipStation. It does not match the order shipment.');
      }
      if (args.useCarrierTracking) {
        nextTrackingCode = shipStationTrackingHref(label);
        if (!nextTrackingCode) throw new ProfileReadError('aborted', 409, 'Carrier tracking is unavailable. Refresh the order.');
      } else if (!unlinked) {
        nextTrackingCode = fulfillmentTrackingForShipment(nextTrackingCode, label, document.fulfillment.fulfillmentStatus);
      }
    } else if (unlinked && isShipStationLabelTrackingCode(nextTrackingCode, label)) {
      nextTrackingCode = undefined;
    }
    const order: CommerceDocumentData = {
      ...document.data,
      dropId: args.dropId,
      fulfillmentUpdatedBy: args.wallet,
    };
    if (nextStatus) order.fulfillmentStatus = nextStatus;
    else delete order.fulfillmentStatus;
    if (nextStatus === 'Shipped') {
      if (nextTrackingCode) order.fulfillmentTrackingCode = nextTrackingCode;
      else delete order.fulfillmentTrackingCode;
    }
    const decision = decideBuyerOrderShippedNotification({
      before: document.fulfillment,
      after: order,
      deliveryDocId: args.deliveryId,
      dropId: args.dropId,
      emailState: cancelledBeforeSend ? undefined : existingOutbox?.state,
      createJobId: args.createNotificationJobId,
    });
    const updates: DeliveryOrderFulfillmentUpdates = {
      dropId: args.dropId,
      fulfillmentUpdatedBy: args.wallet,
      fulfillmentStatus: nextStatus || commerceFieldValue.delete(),
      fulfillmentUpdatedAt: commerceFieldValue.serverTimestamp(),
    };
    if (nextStatus === 'Shipped') {
      updates.fulfillmentTrackingCode = nextTrackingCode || commerceFieldValue.delete();
    }
    await updateDeliveryOrder(unit, document.key, updates);
    if (decision.kind === 'send') {
      const nowMs = typeof args.common.nowMs === 'function' ? args.common.nowMs() : args.common.nowMs;
      const intent = {
        parentPath: document.key.path,
        family: 'shipped' as const,
        dropId: args.dropId,
        generation: decision.jobId,
        entries: [{
          kind: 'buyer_order_shipped' as const,
          jobId: decision.jobId,
          idempotencyKey: decision.idempotencyKey,
          state: 'pending' as const,
        }],
        retryUntilMs: nowMs + NOTIFICATION_PUBLICATION_RETRY_WINDOW_MS,
      };
      outbox = cancelledBeforeSend
        ? await unit.replaceNotificationOutbox(intent)
        : await unit.enqueueNotificationOutbox(intent);
    } else if (decision.clearPending || (existingOutbox?.state === 'failed' && !isBuyerOrderShippedNotificationEligible(order))) {
      outbox = await unit.cancelNotificationOutbox(document.key.path, 'shipped', decision.reason);
    }
    const publicState = shippedNotificationState(outbox);
    return {
      decision,
      order,
      response: {
        ...(publicState ? { buyerOrderShippedEmailState: publicState } : {}),
        deliveryId: args.deliveryId,
        fulfillmentStatus: nextStatus,
        ...(nextTrackingCode ? { fulfillmentTrackingCode: nextTrackingCode } : {}),
      },
    };
  });
}
