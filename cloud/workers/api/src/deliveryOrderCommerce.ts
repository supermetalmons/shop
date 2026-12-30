import { shippedNotificationState } from '../../../../shared/notificationOutbox.js';
import { NOTIFICATION_PUBLICATION_RETRY_WINDOW_MS } from './notificationOutboxPublication.js';
import type { FulfillmentStatus } from '../../../../shared/fulfillmentStatus.js';
import type { DeliveryOrderFulfillmentResponse } from '../../../../shared/api/fulfillment.js';
import { fulfillmentStatusTracking } from './shipstation/tracking.js';
import {
  decideBuyerOrderShippedNotification,
  isBuyerOrderShippedNotificationEligible,
  shippedNotificationIdempotencyKey,
  type BuyerOrderShippedDecision,
} from './buyerOrderShipped.js';
import { commerceFieldValue, type CommerceDocumentData } from './commerceRepository.js';
import { runFulfillmentTransition, type FulfillmentTransaction } from './fulfillmentStorePersistence.js';
import { ProfileReadError } from './dataAccess.js';
import { deliveryOrderFulfillmentDocument, stageFulfillmentOrder } from './deliveryOrderStore.js';
import type { FulfillmentStatusUpdates } from './fulfillmentDeliveryOrderUpdates.js';

type DeliveryOrderFulfillmentMutation = {
  decision: BuyerOrderShippedDecision;
  order: CommerceDocumentData;
  version: number;
  response: DeliveryOrderFulfillmentResponse;
};

export function setDeliveryOrderFulfillment(args: FulfillmentTransaction & {
  createNotificationJobId: () => string;
  status: FulfillmentStatus | '' | null;
  expectedStatus?: string;
  trackingCode?: string;
  useCarrierTracking?: boolean;
  wallet: string;
}): Promise<DeliveryOrderFulfillmentMutation> {
  return runFulfillmentTransition(args, async (unit, record) => {
    const before = deliveryOrderFulfillmentDocument(record);
    if (args.expectedStatus !== undefined && args.expectedStatus !== (before.fulfillment.fulfillmentStatus ?? 'unset')) {
      throw new ProfileReadError('aborted', 409, 'Refresh the order and try again. The fulfillment status may have changed.');
    }
    const existingOutbox = await unit.getNotificationOutbox(record.key.path, 'shipped');
    let outbox = existingOutbox;
    const cancelledBeforeSend = existingOutbox?.state === 'cancelled' && existingOutbox.attemptCount === 0 &&
      existingOutbox.entries[0]?.state === 'pending' &&
      existingOutbox.entries[0].idempotencyKey === shippedNotificationIdempotencyKey(args.dropId, args.deliveryId);
    const ownership = fulfillmentStatusTracking(record.data, args);
    const updates: FulfillmentStatusUpdates = {
      fulfillmentTrackingOwnership: ownership,
      fulfillmentTrackingCode: ownership.code ?? commerceFieldValue.delete(),
      dropId: args.dropId,
      fulfillmentUpdatedBy: args.wallet,
      fulfillmentStatus: args.status || commerceFieldValue.delete(),
      fulfillmentUpdatedAt: commerceFieldValue.serverTimestamp(),
    };
    const after = deliveryOrderFulfillmentDocument(await stageFulfillmentOrder(unit, record, updates));
    const decision = decideBuyerOrderShippedNotification({
      before: before.fulfillment,
      after: after.data,
      deliveryDocId: args.deliveryId,
      dropId: args.dropId,
      emailState: cancelledBeforeSend ? undefined : existingOutbox?.state,
      createJobId: args.createNotificationJobId,
    });
    if (decision.kind === 'send') {
      const nowMs = typeof args.common.nowMs === 'function' ? args.common.nowMs() : args.common.nowMs;
      const intent = {
        parentPath: record.key.path,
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
    } else if (decision.clearPending || (existingOutbox?.state === 'failed' && !isBuyerOrderShippedNotificationEligible(after.data))) {
      outbox = await unit.cancelNotificationOutbox(record.key.path, 'shipped', decision.reason);
    }
    const publicState = shippedNotificationState(outbox);
    const { fulfillmentStatus, fulfillmentTrackingCode } = after.fulfillment;
    return {
      tracking: after,
      value: {
        decision,
        order: after.data,
        version: after.version,
        response: {
          ...(publicState ? { buyerOrderShippedEmailState: publicState } : {}),
          deliveryId: args.deliveryId,
          fulfillmentStatus: fulfillmentStatus ?? '',
          ...(fulfillmentTrackingCode ? { fulfillmentTrackingCode } : {}),
        },
      },
    };
  });
}
