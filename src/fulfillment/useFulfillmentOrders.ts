import { useCallback, useLayoutEffect, useMemo, useReducer, useRef } from 'react';
import { listFulfillmentManualReviewCheckouts, listFulfillmentOrders } from '../api/fulfillment';
import type { FulfillmentOrder, FulfillmentOrdersCursor } from '../types';
import { useFulfillmentManualReview } from './useFulfillmentManualReview';
import { dedupeOrdersByKey, fulfillmentOrderKey, sortFulfillmentOrders } from './orders';

const FULFILLMENT_ORDER_REQUEST_LIMIT = 1000;
const defaultFulfillmentApi = { listFulfillmentOrders, listFulfillmentManualReviewCheckouts };

type CursorsByDropId = Record<string, FulfillmentOrdersCursor | null>;
type OrderUpdater = (order: FulfillmentOrder) => FulfillmentOrder;

type FulfillmentOrdersState = {
  generation: number;
  orders: FulfillmentOrder[];
  orderPageKeys: string[][];
  cursorsByDropId: CursorsByDropId | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  ordersLoadError: string | null;
  ordersError: string | null;
};

type FulfillmentOrdersAction =
  | { type: 'reset'; generation: number; enabled: boolean }
  | { type: 'started' }
  | { type: 'loaded'; orders: FulfillmentOrder[]; cursorsByDropId: CursorsByDropId }
  | { type: 'failed'; error: string }
  | { type: 'updateOrder'; key: string; update: OrderUpdater }
  | { type: 'setError'; error: string | null };

function createFulfillmentOrdersState(generation = 0, enabled = false): FulfillmentOrdersState {
  return {
    generation,
    orders: [],
    orderPageKeys: [],
    cursorsByDropId: null,
    loading: enabled,
    loadingMore: false,
    hasMore: enabled,
    ordersLoadError: null,
    ordersError: null,
  };
}

function fulfillmentOrdersReducer(state: FulfillmentOrdersState, action: FulfillmentOrdersAction): FulfillmentOrdersState {
  switch (action.type) {
    case 'reset':
      return createFulfillmentOrdersState(action.generation, action.enabled);
    case 'started':
      return {
        ...state,
        loading: state.cursorsByDropId === null,
        loadingMore: state.cursorsByDropId !== null,
        ordersLoadError: null,
      };
    case 'loaded': {
      const orders = sortFulfillmentOrders(dedupeOrdersByKey(action.orders, new Set(state.orders.map(fulfillmentOrderKey))));
      return {
        ...state,
        orders: state.orders.concat(orders),
        orderPageKeys: orders.length
          ? state.orderPageKeys.concat([orders.map(fulfillmentOrderKey)])
          : state.orderPageKeys,
        cursorsByDropId: action.cursorsByDropId,
        hasMore: Object.values(action.cursorsByDropId).some(Boolean),
        loading: false,
        loadingMore: false,
      };
    }
    case 'failed':
      return { ...state, ordersLoadError: action.error, loading: false, loadingMore: false };
    case 'updateOrder':
      return {
        ...state,
        orders: state.orders.map((order) => fulfillmentOrderKey(order) === action.key ? action.update(order) : order),
      };
    case 'setError':
      return { ...state, ordersError: action.error };
  }
}

type FulfillmentOrdersOptions = {
  walletAddress: string;
  enabled: boolean;
  dropIds: readonly string[];
  onReset: () => void;
};

export function useFulfillmentOrders(
  { walletAddress, enabled, dropIds, onReset }: FulfillmentOrdersOptions,
  api = defaultFulfillmentApi,
) {
  const [state, dispatch] = useReducer(fulfillmentOrdersReducer, undefined, createFulfillmentOrdersState);
  const generationRef = useRef(0);
  const paginationPendingRef = useRef(false);
  const dropIdsKey = JSON.stringify(dropIds);
  const selectedDropIds = useMemo<string[]>(() => JSON.parse(dropIdsKey), [dropIdsKey]);
  const canLoad = enabled && Boolean(walletAddress) && selectedDropIds.length > 0;
  const manualReview = useFulfillmentManualReview(
    { walletAddress, enabled, dropIds: selectedDropIds },
    api.listFulfillmentManualReviewCheckouts,
  );
  const isCurrentScope = useCallback(
    () => canLoad && generationRef.current === state.generation,
    [canLoad, state.generation],
  );

  useLayoutEffect(() => {
    if (!state.loading && !state.loadingMore) paginationPendingRef.current = false;
  }, [state]);

  const loadPage = useCallback(async (generation: number, cursors: CursorsByDropId | null) => {
    paginationPendingRef.current = true;
    const dropIds = selectedDropIds.filter((dropId) => !cursors || cursors[dropId]);
    try {
      const responses = await Promise.all(dropIds.map(async (dropId) => {
        const { orders, nextCursor } = await api.listFulfillmentOrders({
          limit: FULFILLMENT_ORDER_REQUEST_LIMIT, cursor: cursors?.[dropId] ?? null, dropId,
        });
        return { dropId, orders, nextCursor };
      }));
      if (generationRef.current !== generation) return;
      const cursorsByDropId = { ...cursors };
      for (const response of responses) cursorsByDropId[response.dropId] = response.nextCursor ?? null;
      dispatch({ type: 'loaded', orders: responses.flatMap((response) => response.orders), cursorsByDropId });
    } catch (error) {
      if (generationRef.current !== generation) return;
      console.error(error);
      const fallback = cursors ? 'Failed to load more orders' : 'Failed to load orders';
      dispatch({ type: 'failed', error: error instanceof Error && error.message ? error.message : fallback });
    }
  }, [api, selectedDropIds]);

  useLayoutEffect(() => {
    const generation = ++generationRef.current;
    paginationPendingRef.current = false;
    dispatch({ type: 'reset', generation, enabled: canLoad });
    onReset();
    if (canLoad) void loadPage(generation, null);
    return () => {
      generationRef.current += 1;
      paginationPendingRef.current = false;
    };
  }, [canLoad, enabled, loadPage, onReset, walletAddress]);

  const loadMore = useCallback(async () => {
    if (!isCurrentScope() || paginationPendingRef.current || state.loading || state.loadingMore || !state.hasMore) return;
    dispatch({ type: 'started' });
    await loadPage(state.generation, state.cursorsByDropId);
  }, [isCurrentScope, loadPage, state.cursorsByDropId, state.generation, state.hasMore, state.loading, state.loadingMore]);

  const updateOrder = useCallback((key: string, update: OrderUpdater) => {
    if (isCurrentScope()) dispatch({ type: 'updateOrder', key, update });
  }, [isCurrentScope]);
  const setOrdersError = useCallback((error: string | null) => {
    if (isCurrentScope()) dispatch({ type: 'setError', error });
  }, [isCurrentScope]);

  return {
    scopeVersion: state.generation,
    orders: state.orders,
    orderPageKeys: state.orderPageKeys,
    ...manualReview,
    loading: state.loading,
    loadingMore: state.loadingMore,
    hasMore: state.hasMore,
    ordersLoadError: state.ordersLoadError,
    ordersError: state.ordersError,
    loadMore,
    updateOrder,
    setOrdersError,
    isCurrentScope,
  };
}
