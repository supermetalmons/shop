import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useInfiniteQuery, useQueryClient, type InfiniteData, type UseInfiniteQueryResult } from '@tanstack/react-query';
import {
  getAdminProfileView,
  getAnonymousStripeDeliveryHistory,
  getProfileShipments,
} from '../api/profile';
import {
  DEFAULT_SHIPMENT_PAGE_LIMIT,
  type ShipmentHistoryCursor,
  type ShipmentHistoryPage,
  type ShipmentPageRequest,
} from '../../shared/shipmentHistory.ts';

export type ShipmentHistoryIdentity = {
  authSubject: string;
  sessionWallet: string | null;
  scope: 'wallet' | 'admin' | 'anonymous';
  owner: string;
};

type ShipmentHistoryOptions = {
  identity: ShipmentHistoryIdentity | null;
  initialPage?: ShipmentHistoryPage;
  revision: number;
};

async function loadShipmentPage(identity: ShipmentHistoryIdentity, page: ShipmentPageRequest, signal: AbortSignal): Promise<ShipmentHistoryPage> {
  if (identity.scope === 'wallet') return getProfileShipments(identity.owner, page, signal);
  if (identity.scope === 'admin') {
    const response = await getAdminProfileView(identity.owner, page, signal);
    return { orders: response.profile.orders ?? [], nextCursor: response.nextCursor ?? null };
  }
  const response = await getAnonymousStripeDeliveryHistory(page, identity.authSubject, signal);
  return { orders: response.orders, nextCursor: response.nextCursor ?? null };
}

type ShipmentHistoryRuntime = {
  loadPage(identity: ShipmentHistoryIdentity, page: ShipmentPageRequest, signal: AbortSignal): Promise<ShipmentHistoryPage>;
};

const DEFAULT_RUNTIME: ShipmentHistoryRuntime = { loadPage: loadShipmentPage };

export function checkShipmentCursor(previous: ShipmentHistoryCursor | null, next: ShipmentHistoryCursor | null) {
  if (next && previous && (next.sortAtMs > previous.sortAtMs ||
    (next.sortAtMs === previous.sortAtMs && next.documentPath >= previous.documentPath))) {
    throw new Error('Shipment history cursor did not advance');
  }
}

export function useShipmentHistory(
  { identity, initialPage, revision }: ShipmentHistoryOptions,
  runtime = DEFAULT_RUNTIME,
) {
  const client = useQueryClient();
  const key = JSON.stringify(identity ? [identity.authSubject, identity.sessionWallet, identity.scope, identity.owner] : null);
  const queryKey = useMemo(() => ['shipmentHistory', key] as const, [key]);
  const seeded = useRef<{ key: string; revision: number } | null>(null);
  const refreshRun = useRef<{ key: string; pending: boolean } | null>(null);
  const query = useInfiniteQuery({
    queryKey,
    enabled: Boolean(identity && initialPage),
    initialPageParam: null as ShipmentHistoryCursor | null,
    initialData: initialPage ? { pages: [initialPage], pageParams: [null] } : undefined,
    queryFn: async ({ pageParam, signal }) => {
      signal.throwIfAborted();
      if (!identity) throw new Error('Shipment history identity is unavailable');
      const page = await runtime.loadPage(identity, { limit: DEFAULT_SHIPMENT_PAGE_LIMIT, cursor: pageParam }, signal);
      signal.throwIfAborted();
      checkShipmentCursor(pageParam, page.nextCursor);
      return page;
    },
    getNextPageParam: (page) => page.nextCursor ?? undefined,
    staleTime: Infinity,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  });
  const { refetch } = query;

  const refreshRetainedPages = useCallback(() => {
    if (refreshRun.current?.key === key) {
      refreshRun.current.pending = true;
      return;
    }
    const run = { key, pending: true };
    refreshRun.current = run;
    void (async () => {
      try {
        if (client.getQueryState(queryKey)?.fetchStatus !== 'idle') {
          await refetch({ cancelRefetch: false });
        }
        while (refreshRun.current === run && run.pending) {
          run.pending = false;
          await refetch({ cancelRefetch: false });
        }
      } finally {
        if (refreshRun.current === run) refreshRun.current = null;
      }
    })();
  }, [client, key, queryKey, refetch]);

  useEffect(() => {
    if (!identity || !initialPage || (seeded.current?.key === key && seeded.current.revision === revision)) return;
    const firstSeed = seeded.current?.key !== key;
    seeded.current = { key, revision };
    const cached = client.getQueryData<InfiniteData<ShipmentHistoryPage, ShipmentHistoryCursor | null>>(queryKey);
    if (!cached || (firstSeed && cached.pages.length <= 1)) {
      void client.cancelQueries({ queryKey, exact: true }).then(() => {
        if (seeded.current?.key !== key || seeded.current.revision !== revision) return;
        client.setQueryData(queryKey, { pages: [initialPage], pageParams: [null] });
      });
    } else if (cached.pages.length <= 1 && !refreshRun.current &&
      (client.getQueryState(queryKey)?.fetchStatus ?? 'idle') === 'idle') {
      client.setQueryData(queryKey, { pages: [initialPage], pageParams: [null] });
    } else {
      refreshRetainedPages();
    }
  }, [client, identity, initialPage, key, queryKey, refreshRetainedPages, revision]);

  useEffect(() => () => {
    seeded.current = null;
    refreshRun.current = null;
    void client.cancelQueries({ queryKey, exact: true });
    client.removeQueries({ queryKey, exact: true });
  }, [client, queryKey]);

  return useShipmentList(query, identity && key);
}

export function useShipmentList(query: UseInfiniteQueryResult<InfiniteData<ShipmentHistoryPage>>, key: string | null) {
  const { refetch } = query;
  const orders = useMemo(() => {
    const unique = new Map<string, ShipmentHistoryPage['orders'][number]>();
    for (const page of query.data?.pages ?? []) {
      for (const order of page.orders) {
        const id = JSON.stringify([order.dropId, order.deliveryId]);
        if (!unique.has(id)) unique.set(id, order);
      }
    }
    return [...unique.values()];
  }, [query.data]);
  const loadingRef = useRef<string | null>(null);
  const fetchMore = useCallback(async () => {
    if (!key || loadingRef.current === key || query.isFetching || !query.hasNextPage) return;
    loadingRef.current = key;
    try {
      await query.fetchNextPage({ cancelRefetch: false });
    } finally {
      if (loadingRef.current === key) loadingRef.current = null;
    }
  }, [key, query.fetchNextPage, query.hasNextPage, query.isFetching]);
  const retry = useCallback(async () => {
    if (query.isFetchNextPageError) await fetchMore();
    else await refetch({ cancelRefetch: false });
  }, [fetchMore, query.isFetchNextPageError, refetch]);

  return {
    orders: key ? orders : [],
    hasMore: Boolean(key && query.hasNextPage),
    loadingMore: query.isFetchingNextPage,
    fetching: query.isFetching,
    error: query.error,
    fetchMore,
    retry,
  };
}
