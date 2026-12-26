import { FULFILLMENT_ORDER_LIMIT, isFulfillmentOrdersCursor } from '../../shared/fulfillmentOrdersPagination';
import { listFulfillmentOrders } from '../api/fulfillment';
import { filterFulfillmentOrdersByVisibility, type FulfillmentOrderVisibilityFilter } from '../lib/fulfillmentOrderVisibility';
import type { FulfillmentOrder, FulfillmentOrdersCursor } from '../types';
import { dedupeOrdersByKey, fulfillmentOrderKey } from './orders';

const SCROLL_PAGE_SIZE = 100;

export async function fetchFulfillmentOrderPage(
  dropIds: readonly string[],
  cursor: FulfillmentOrdersCursor | null,
  listOrders: typeof listFulfillmentOrders,
  { visibility, mode, signal }: {
    visibility: FulfillmentOrderVisibilityFilter;
    mode: 'scroll' | 'export';
    signal?: AbortSignal;
  },
) {
  if (!dropIds.length) return { orders: [], nextCursor: null };
  const limit = mode === 'export' ? FULFILLMENT_ORDER_LIMIT : SCROLL_PAGE_SIZE;
  const multiple = dropIds.length > 1;
  const { orders, nextCursor } = await listOrders({
    ...(multiple ? { dropIds } : { dropId: dropIds[0] }),
    cursor, limit, visibility, includeUndated: true,
  }, signal);
  if (nextCursor === undefined) throw new Error('Could not confirm the last page of orders.');
  if (nextCursor !== null && !isFulfillmentOrdersCursor(nextCursor, cursor, true, multiple ? dropIds : undefined)) {
    throw new Error('Invalid fulfillment orders cursor.');
  }
  return { orders: dedupeOrdersByKey(orders), nextCursor };
}

type CompleteOrdersOptions = {
  dropIds: readonly string[];
  orderVisibilityFilter: FulfillmentOrderVisibilityFilter;
  isCurrentScope: () => boolean;
  signal?: AbortSignal;
  onProgress?: (matchingCount: number) => void;
};

export async function loadAllFulfillmentOrders(
  { dropIds, orderVisibilityFilter, isCurrentScope, onProgress, signal }: CompleteOrdersOptions,
  listOrders = listFulfillmentOrders,
): Promise<FulfillmentOrder[]> {
  const seen = new Set<string>();
  const matches: FulfillmentOrder[] = [];
  let cursor: FulfillmentOrdersCursor | null = null;
  const checkScope = () => {
    signal?.throwIfAborted();
    if (!isCurrentScope()) throw new DOMException('Fulfillment selection changed.', 'AbortError');
  };
  do {
    checkScope();
    const page = await fetchFulfillmentOrderPage(dropIds, cursor, listOrders, {
      mode: 'export', visibility: orderVisibilityFilter, signal,
    });
    checkScope();
    const fresh = page.orders.filter(order => !seen.has(fulfillmentOrderKey(order)));
    for (const order of fresh) seen.add(fulfillmentOrderKey(order));
    matches.push(...filterFulfillmentOrdersByVisibility(fresh, orderVisibilityFilter));
    onProgress?.(matches.length);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return matches;
}
