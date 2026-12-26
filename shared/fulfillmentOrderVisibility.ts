import type { FulfillmentOrder } from './contracts.ts';
import { isAdminIrlRedeemDeliveryOrderSource } from './fulfillmentSources.ts';

export const FULFILLMENT_ORDER_VISIBILITY_OPTIONS = [
  { value: 'not_shipped', label: 'Not shipped' },
  { value: 'shipped', label: 'Shipped' },
  { value: 'redeemed_for_irl', label: 'Redeemed for IRL' },
  { value: 'all', label: 'All' },
] as const;

export type FulfillmentOrderVisibilityFilter = (typeof FULFILLMENT_ORDER_VISIBILITY_OPTIONS)[number]['value'];

export function normalizeFulfillmentOrderVisibilityFilter(value: unknown): FulfillmentOrderVisibilityFilter | undefined {
  return FULFILLMENT_ORDER_VISIBILITY_OPTIONS.find(option => option.value === value)?.value;
}

export function isRedeemedForIrlFulfillmentOrder(order: Pick<FulfillmentOrder, 'source'>): boolean {
  return isAdminIrlRedeemDeliveryOrderSource(order.source?.trim());
}

export function matchesFulfillmentVisibility(
  order: Pick<FulfillmentOrder, 'source' | 'fulfillmentStatus'>,
  visibility: FulfillmentOrderVisibilityFilter,
): boolean {
  if (isRedeemedForIrlFulfillmentOrder(order)) return visibility === 'redeemed_for_irl';
  if (visibility === 'redeemed_for_irl') return false;
  const status = order.fulfillmentStatus === 'Shipped' ? 'shipped' : 'not_shipped';
  return visibility === 'all' || visibility === status;
}
