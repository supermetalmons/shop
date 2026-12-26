import type { FulfillmentOrder } from '../types';
import { isActiveShipStationLabel } from '../../shared/fulfillmentTracking.ts';
import { isInternalReceiptDeliveryOrderSource } from '../../shared/fulfillmentSources';
import { matchesFulfillmentVisibility, type FulfillmentOrderVisibilityFilter } from '../../shared/fulfillmentOrderVisibility';

export {
  FULFILLMENT_ORDER_VISIBILITY_OPTIONS,
  isRedeemedForIrlFulfillmentOrder,
  normalizeFulfillmentOrderVisibilityFilter,
  type FulfillmentOrderVisibilityFilter,
} from '../../shared/fulfillmentOrderVisibility';

export const DEFAULT_FULFILLMENT_ORDER_VISIBILITY_FILTER: FulfillmentOrderVisibilityFilter = 'not_shipped';

export function canEditFulfillmentOrderAddress(
  order: Pick<
    FulfillmentOrder,
    'source' | 'shipstationShipmentId' | 'shipstationLabel' | 'shipstationPurchaseUnknown'
  >,
  options: { showFullAddress: boolean; hasAddressAccess: boolean },
): boolean {
  return (
    options.showFullAddress &&
    options.hasAddressAccess &&
    !isInternalReceiptDeliveryOrderSource(order.source) &&
    !order.shipstationShipmentId &&
    !isActiveShipStationLabel(order.shipstationLabel) &&
    !order.shipstationPurchaseUnknown
  );
}

export function filterFulfillmentOrdersByVisibility<T extends Pick<FulfillmentOrder, 'source' | 'fulfillmentStatus'>>(
  orders: readonly T[],
  filter: FulfillmentOrderVisibilityFilter,
): T[] {
  return orders.filter(order => matchesFulfillmentVisibility(order, filter));
}
