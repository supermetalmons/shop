import { useCallback, useEffectEvent, useLayoutEffect, useMemo, useReducer, useRef, useState } from 'react';
import { listFulfillmentManualReviewCheckouts, listFulfillmentOrders } from '../api/fulfillment';
import type { FulfillmentOrderVisibilityFilter } from '../lib/fulfillmentOrderVisibility';
import type { FulfillmentOrder, FulfillmentOrdersCursor } from '../types';
import { useFulfillmentManualReview } from './useFulfillmentManualReview';
import { fetchFulfillmentOrderPage } from './orderPages';
import { fulfillmentOrderKey } from './orders';
import type { StatusSaveResult } from './orderTracking';

const defaultFulfillmentApi = { listFulfillmentOrders, listFulfillmentManualReviewCheckouts };

type OrderUpdater = (order: FulfillmentOrder) => FulfillmentOrder;

type FulfillmentOrdersState = {
  generation: number;
  orders: FulfillmentOrder[];
  orderPageKeys: string[][];
  nextCursor: FulfillmentOrdersCursor | null;
  loading: boolean;
  loadingMore: boolean;
  hasMore: boolean;
  ordersLoadError: string | null;
};

type FulfillmentOrdersAction =
  | { type: 'reset'; generation: number; enabled: boolean }
  | { type: 'started' }
  | { type: 'loaded'; orders: FulfillmentOrder[]; nextCursor: FulfillmentOrdersCursor | null }
  | { type: 'failed'; error: string }
  | { type: 'updateOrder'; key: string; update: OrderUpdater };

function createFulfillmentOrdersState(generation = 0, enabled = false): FulfillmentOrdersState {
  return {
    generation,
    orders: [],
    orderPageKeys: [],
    nextCursor: null,
    loading: enabled,
    loadingMore: false,
    hasMore: enabled,
    ordersLoadError: null,
  };
}

function fulfillmentOrdersReducer(state: FulfillmentOrdersState, action: FulfillmentOrdersAction): FulfillmentOrdersState {
  switch (action.type) {
    case 'reset':
      return createFulfillmentOrdersState(action.generation, action.enabled);
    case 'started':
      return {
        ...state,
        loading: state.nextCursor === null,
        loadingMore: state.nextCursor !== null,
        ordersLoadError: null,
      };
    case 'loaded': {
      const seen = new Set(state.orders.map(fulfillmentOrderKey));
      const orders = action.orders.filter(order => !seen.has(fulfillmentOrderKey(order)));
      return {
        ...state,
        orders: state.orders.concat(orders),
        orderPageKeys: orders.length
          ? state.orderPageKeys.concat([orders.map(fulfillmentOrderKey)])
          : state.orderPageKeys,
        nextCursor: action.nextCursor,
        hasMore: action.nextCursor !== null,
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
  }
}

type FulfillmentOrdersOptions = {
  walletAddress: string;
  enabled: boolean;
  dropIds: readonly string[];
  orderVisibilityFilter: FulfillmentOrderVisibilityFilter;
  pendingStatusUpdates: readonly { dropId: string; walletAddress: string; request: Promise<StatusSaveResult> }[];
  onReset: () => void;
};

export function useFulfillmentOrders(
  { walletAddress, enabled, dropIds, orderVisibilityFilter, pendingStatusUpdates, onReset }: FulfillmentOrdersOptions,
  api = defaultFulfillmentApi,
) {
  const [state, dispatch] = useReducer(fulfillmentOrdersReducer, undefined, createFulfillmentOrdersState);
  const [ordersError, setStatusError] = useState<string | null>(null);
  const generationRef = useRef(0);
  const activePage = useRef<AbortController | null>(null);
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
    if (!state.loading && !state.loadingMore) activePage.current = null;
  }, [state]);

  const loadPage = useCallback(async (generation: number, cursor: FulfillmentOrdersCursor | null) => {
    const controller = new AbortController();
    activePage.current = controller;
    try {
      const page = await fetchFulfillmentOrderPage(selectedDropIds, cursor, api.listFulfillmentOrders, {
        mode: 'scroll', visibility: orderVisibilityFilter, signal: controller.signal,
      });
      if (generationRef.current !== generation) return;
      dispatch({ type: 'loaded', ...page });
    } catch (error) {
      controller.abort();
      if (generationRef.current !== generation) return;
      console.error(error);
      const fallback = cursor ? 'Failed to load more orders' : 'Failed to load orders';
      dispatch({ type: 'failed', error: error instanceof Error && error.message ? error.message : fallback });
    }
  }, [api, selectedDropIds, orderVisibilityFilter]);

  const pendingWrites = useEffectEvent(() => pendingStatusUpdates
    .filter(update => selectedDropIds.includes(update.dropId)));

  useLayoutEffect(() => {
    setStatusError(null);
  }, [canLoad, selectedDropIds, walletAddress]);

  useLayoutEffect(() => {
    const generation = ++generationRef.current;
    dispatch({ type: 'reset', generation, enabled: canLoad });
    onReset();
    if (canLoad) {
      const writes = pendingWrites().map(async update => {
        const message = await update.request.then(
          result => result.carrierRetry,
          error => error instanceof Error && error.message ? error.message : 'Failed to update status',
        );
        if (!message || generationRef.current !== generation || update.walletAddress !== walletAddress) return;
        setStatusError(previous => previous ? `${previous} ${message}` : message);
      });
      if (writes.length) {
        void Promise.all(writes).then(() => {
          if (generationRef.current === generation) void loadPage(generation, null);
        });
      } else void loadPage(generation, null);
    }
    return () => {
      generationRef.current += 1;
      activePage.current?.abort();
      activePage.current = null;
    };
  }, [canLoad, enabled, loadPage, onReset, walletAddress]);

  const loadMore = useCallback(async () => {
    if (!isCurrentScope() || activePage.current || state.loading || state.loadingMore || !state.hasMore) return;
    dispatch({ type: 'started' });
    await loadPage(state.generation, state.nextCursor);
  }, [isCurrentScope, loadPage, state.nextCursor, state.generation, state.hasMore, state.loading, state.loadingMore]);

  const updateOrder = useCallback((key: string, update: OrderUpdater) => {
    if (isCurrentScope()) dispatch({ type: 'updateOrder', key, update });
  }, [isCurrentScope]);
  const setOrdersError = useCallback((error: string | null) => {
    if (isCurrentScope()) setStatusError(error);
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
    ordersError,
    loadMore,
    updateOrder,
    setOrdersError,
    isCurrentScope,
  };
}
