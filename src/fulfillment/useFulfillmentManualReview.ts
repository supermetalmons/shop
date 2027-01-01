import { useLayoutEffect, useMemo, useRef } from 'react';
import { onlineManager, useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { DEFAULT_MANUAL_REVIEW_LIMIT } from '../../shared/fulfillmentManualReviewPagination';
import { getFulfillmentManualReviewCount, listFulfillmentManualReviewCheckouts } from '../api/fulfillment';
import { ProfileApiError } from '../api/transport';
import type { FulfillmentManualReviewCursor } from '../types';
import { dedupeManualReviewCheckouts } from './manualReview';

const defaultApi = { getFulfillmentManualReviewCount, listFulfillmentManualReviewCheckouts };

function retryDisconnectedReview(failures: number, error: Error) {
  if (failures !== 0 || onlineManager.isOnline()) return false;
  if (error instanceof ProfileApiError) {
    return error.code === 'deadline-exceeded' && error.status === undefined ||
      error.status === 200 && error.details instanceof TypeError;
  }
  return error instanceof TypeError || error instanceof DOMException && error.name === 'NetworkError';
}

const reviewOptions = { staleTime: 'static', gcTime: 0, retryDelay: 0, retry: retryDisconnectedReview } as const;

export function useFulfillmentManualReview(
  { walletAddress, enabled, dropIds, open }: {
    walletAddress: string; enabled: boolean; dropIds: readonly string[]; open: boolean;
  },
  api = defaultApi,
) {
  const client = useQueryClient();
  const active = enabled && Boolean(walletAddress) && dropIds.length > 0;
  const scope = active ? JSON.stringify([walletAddress, dropIds]) : null;
  const count = useQuery({
    ...reviewOptions,
    queryKey: ['fulfillment-manual-review-count', scope],
    enabled: active,
    queryFn: ({ signal }) => api.getFulfillmentManualReviewCount(dropIds, signal),
  });
  const reported = count.data?.count;
  const pageKey = useMemo(() => ['fulfillment-manual-review', scope] as const, [scope]);
  const pages = useInfiniteQuery({
    ...reviewOptions,
    queryKey: pageKey,
    initialPageParam: null as FulfillmentManualReviewCursor | null,
    queryFn: ({ pageParam, signal }) => api.listFulfillmentManualReviewCheckouts({
      dropIds, cursor: pageParam, limit: DEFAULT_MANUAL_REVIEW_LIMIT,
    }, signal),
    getNextPageParam: page => page.nextCursor,
    enabled: query => active && open && Boolean(reported) && query.state.status !== 'error',
  });

  const current = useRef<typeof pageKey | null>(null);
  useLayoutEffect(() => {
    if (!open || !scope) return;
    current.current = pageKey;
    return () => {
      current.current = null;
      void client.cancelQueries({ queryKey: pageKey, exact: true });
    };
  }, [client, open, pageKey, scope]);

  const checkouts = useMemo(() => dedupeManualReviewCheckouts(
    pages.data?.pages.flatMap(page => page.checkouts) ?? [],
  ), [pages.data]);
  const partial = pages.hasNextPage && checkouts.length >= (reported ?? 0);
  const total = pages.data && (!pages.hasNextPage || partial) ? checkouts.length : reported;
  const loading = count.isFetching || pages.isFetching;
  const paused = count.isPaused || pages.isPaused;
  const loadMore = async () => {
    if (current.current !== pageKey || loading || paused) return;
    if (count.isError) await count.refetch({ cancelRefetch: false });
    else if (pages.isLoadingError) await pages.refetch({ cancelRefetch: false });
    else if (pages.hasNextPage) await pages.fetchNextPage({ cancelRefetch: false });
  };
  return {
    visible: active && (Boolean(total) || count.isError || paused || open && loading),
    count: total,
    partial,
    checkouts,
    hasMore: pages.hasNextPage,
    loading,
    paused,
    error: (count.error ?? pages.error)?.message ?? null,
    loadMore,
  };
}
