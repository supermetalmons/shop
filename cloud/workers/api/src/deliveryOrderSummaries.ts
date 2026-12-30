import { parseDeliveryOrderSummary } from '../../../../shared/deliveryOrderSummary.js';
import { readOrderTracking } from '../../../../shared/fulfillmentOrderTracking.js';
import { fulfillmentTrackingForShipment } from '../../../../shared/fulfillmentTracking.js';
import type { DeliveryOrderSummary } from '../../../../shared/contracts.js';
import type { CommerceDocumentRecord } from './commerceRepository.js';
import { isInternalReceiptDeliveryOrderSource } from '../../../../shared/fulfillmentSources.js';
import { resolveDeliveryOrderIdentity } from './deliveryOrderIdentity.js';

export function buyerShipmentSummary(fields: Record<string, unknown>): DeliveryOrderSummary | null {
  const summary = parseDeliveryOrderSummary(fields);
  if (summary?.fulfillmentTrackingCode) {
    const tracking = readOrderTracking(fields);
    if (!tracking.canShowToBuyer(summary.fulfillmentTrackingCode)) {
      delete summary.fulfillmentTrackingCode;
    } else if (summary.fulfillmentStatus === 'Shipped' && tracking.ownership?.mode !== 'manual') {
      summary.fulfillmentTrackingCode = fulfillmentTrackingForShipment(summary.fulfillmentTrackingCode, tracking.label, summary.fulfillmentStatus);
    }
  }
  return summary;
}

export function deliveryOrderSummaryFromDocument(document: Pick<CommerceDocumentRecord, 'key' | 'data'>): DeliveryOrderSummary | null {
  if (isInternalReceiptDeliveryOrderSource(document.data.source)) return null;
  const identity = resolveDeliveryOrderIdentity(document.key, document.data);
  return identity && buyerShipmentSummary({ ...document.data, ...identity });
}
