import { CommerceWriteConflict, isCommerceDeleteField } from './commerceRepository.js';
import { isBuyerOrderShippedNotificationEligible } from './buyerOrderShipped.js';
import { runCommerceTransaction } from './commerceTransactions.js';
import { ProfileReadError } from './dataAccess.js';
import { parseDeliveryFulfillmentState, parseDeliveryOrderShipStation } from './deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument, updateDeliveryOrder, type DeliveryOrderDocument } from './deliveryOrderStore.js';
import type { FulfillmentDeliveryOrderUpdates } from './fulfillmentDeliveryOrderUpdates.js';
import type { FulfillmentStoreContext } from './profileWriteCommerce.js';

export async function mutateDeliveryOrder<T>(args: {
  build: (document: DeliveryOrderDocument) => {
    value: T;
    updates?: FulfillmentDeliveryOrderUpdates;
    matchesRetiredTracking?: (code: string) => boolean;
  };
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
}): Promise<T> {
  try {
    const committed = await runCommerceTransaction({
      nowMs: args.common.nowMs,
      repository: args.common.repository,
      signal: args.common.signal,
    }, async (unit) => {
      const record = await loadDeliveryOrderDocument({ repository: unit }, args.dropId, args.deliveryId);
      const mutation = args.build(record);
      const tracking = mutation.updates?.fulfillmentTrackingCode;
      const trackingCode = isCommerceDeleteField(tracking) ? null :
        tracking ?? parseDeliveryFulfillmentState(record.data).fulfillmentTrackingCode ?? null;
      if (tracking !== undefined || mutation.matchesRetiredTracking) {
        const label = mutation.updates?.['shipstation.label'];
        const shipmentId = mutation.updates?.['shipstation.shipmentId'] ?? parseDeliveryOrderShipStation(record.data).shipmentId;
        const outbox = mutation.matchesRetiredTracking ? await unit.getNotificationOutbox(record.key.path, 'shipped') : null;
        const saved = outbox?.state === 'pending' ? outbox.entries[0].payload : undefined;
        if ((tracking !== undefined || saved) && !isBuyerOrderShippedNotificationEligible({
          ...record.data,
          fulfillmentTrackingCode: trackingCode,
          ...(label ? { shipstation: { shipmentId, label: isCommerceDeleteField(label) ? undefined : label } } : {}),
        }, saved, mutation.matchesRetiredTracking)) {
          await unit.cancelNotificationOutbox(record.key.path, 'shipped', 'order-no-longer-eligible');
        }
      }
      if (mutation.updates) await updateDeliveryOrder(unit, record.key, mutation.updates);
      return {
        value: mutation.value,
        trackingCode,
        version: mutation.updates ? unit.stagedDocumentVersion(record.key) : record.version,
      };
    });
    if (args.common.orderTracking) {
      args.common.orderTracking.snapshot = {
        fulfillmentTrackingCode: committed.trackingCode,
        fulfillmentTrackingVersion: committed.version,
      };
    }
    return committed.value;
  } catch (error) {
    if (error instanceof CommerceWriteConflict) {
      throw new ProfileReadError('aborted', 409, 'The delivery order changed. Try again.');
    }
    throw error;
  }
}
