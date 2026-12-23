import { FULFILLMENT_ORDER_LIMIT, isFulfillmentOrdersCursor } from '../../shared/fulfillmentOrdersPagination';
import { listFulfillmentOrders } from '../api/fulfillment';
import { filterFulfillmentOrdersByVisibility, type FulfillmentOrderVisibilityFilter } from '../lib/fulfillmentOrderVisibility';
import type { FulfillmentOrder, FulfillmentOrdersCursor } from '../types';
import { dedupeOrdersByKey, fulfillmentOrderKey, sortFulfillmentOrders } from './orders';

export type CursorsByDropId = Record<string, FulfillmentOrdersCursor | null>;

export async function fetchFulfillmentOrderPage(
  dropIds: readonly string[],
  cursors: CursorsByDropId | null,
  listOrders: typeof listFulfillmentOrders,
  includeUndated = false,
  signal?: AbortSignal,
) {
  const remaining = dropIds.filter(dropId => !cursors || cursors[dropId]);
  const cursorsByDropId = { ...cursors };
  const pages = await Promise.all(remaining.map(async dropId => {
    const cursor = cursors?.[dropId] ?? null;
    const { orders, nextCursor } = await listOrders({
      dropId, cursor, limit: FULFILLMENT_ORDER_LIMIT, ...(includeUndated && { includeUndated }),
    }, signal);
    if (includeUndated && nextCursor === undefined) throw new Error('Could not confirm the last page of orders.');
    if (nextCursor != null && !isFulfillmentOrdersCursor(nextCursor, cursor, includeUndated)) {
      throw new Error('Invalid fulfillment orders cursor.');
    }
    cursorsByDropId[dropId] = nextCursor ?? null;
    return orders;
  }));
  return { orders: sortFulfillmentOrders(dedupeOrdersByKey(pages.flat())), cursorsByDropId };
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
  let cursors: CursorsByDropId | null = null;
  const checkScope = () => {
    signal?.throwIfAborted();
    if (!isCurrentScope()) throw new DOMException('Fulfillment selection changed.', 'AbortError');
  };
  do {
    checkScope();
    const page = await fetchFulfillmentOrderPage(dropIds, cursors, listOrders, true, signal);
    checkScope();
    const fresh = page.orders.filter(order => !seen.has(fulfillmentOrderKey(order)));
    for (const order of fresh) seen.add(fulfillmentOrderKey(order));
    matches.push(...filterFulfillmentOrdersByVisibility(fresh, orderVisibilityFilter));
    onProgress?.(matches.length);
    cursors = page.cursorsByDropId;
  } while (Object.values(cursors).some(Boolean));
  return matches;
}
