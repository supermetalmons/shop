import { CommerceWriteConflict, isCommerceDeleteField } from './commerceRepository.js';
import { isBuyerOrderShippedNotificationEligible } from './buyerOrderShipped.js';
import { runCommerceTransaction } from './commerceTransactions.js';
import { ProfileReadError } from './dataAccess.js';
import { parseDeliveryOrderShipStation } from './deliveryOrderReadModel.js';
import { loadDeliveryOrderDocument, updateDeliveryOrder, type DeliveryOrderDocument } from './deliveryOrderStore.js';
import type { FulfillmentDeliveryOrderUpdates } from './fulfillmentDeliveryOrderUpdates.js';
import type { FulfillmentStoreContext } from './profileWriteCommerce.js';

export async function mutateDeliveryOrder<T>(args: {
  build: (document: DeliveryOrderDocument) => {
    value: T;
    updates?: FulfillmentDeliveryOrderUpdates;
  };
  common: FulfillmentStoreContext;
  deliveryId: number;
  dropId: string;
}): Promise<T> {
  try {
    return await runCommerceTransaction({
      nowMs: args.common.nowMs,
      repository: args.common.repository,
      signal: args.common.signal,
    }, async (unit) => {
      const record = await loadDeliveryOrderDocument({ repository: unit }, args.dropId, args.deliveryId);
      const mutation = args.build(record);
      if (mutation.updates) {
        const tracking = mutation.updates.fulfillmentTrackingCode;
        const previous = mutation.updates['shipstation.label'] && parseDeliveryOrderShipStation(record.data);
        const shipmentId = mutation.updates['shipstation.shipmentId'] ?? previous?.shipmentId;
        const label = previous?.label;
        const removesConflict = shipmentId && label && label.shipmentId !== shipmentId;
        const outbox = removesConflict ? await unit.getNotificationOutbox(record.key.path, 'shipped') : null;
        const saved = outbox?.state === 'pending' ? outbox.entries[0].payload : undefined;
        if ((tracking !== undefined || saved) && !isBuyerOrderShippedNotificationEligible({
          ...record.data,
          fulfillmentTrackingCode: isCommerceDeleteField(tracking) ? undefined : tracking ?? record.data.fulfillmentTrackingCode,
          ...(removesConflict ? { shipstation: { shipmentId, label } } : {}),
        }, saved)) {
          await unit.cancelNotificationOutbox(record.key.path, 'shipped', 'order-no-longer-eligible');
        }
        await updateDeliveryOrder(unit, record.key, mutation.updates);
      }
      return mutation.value;
    });
  } catch (error) {
    if (error instanceof CommerceWriteConflict) {
      throw new ProfileReadError('aborted', 409, 'The delivery order changed. Try again.');
    }
    throw error;
  }
}
