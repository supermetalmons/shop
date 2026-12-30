import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient, type RefetchOptions } from '@tanstack/react-query';
import { subscribeBrowserRefreshEvents } from '../lib/browserRefreshEvents';
import { IncompleteDevnetInventoryError } from '../lib/inventoryQuery';
import { startWalletPollingWindow, walletPollingActive, type WalletQueryPrefix } from '../lib/walletInventoryPolling';

const IDLE_INTERVAL_MS = 5 * 60_000;
const RECONCILIATION_INTERVAL_MS = 3_000;

type WalletInventoryQuery<T> = {
  queryKey: readonly [...WalletQueryPrefix, boolean];
  queryFn: (context: { signal: AbortSignal }) => Promise<T>;
  activeIntervalMs: number;
  hasPending: (data: T) => boolean;
  reconciling?: boolean;
};

export function useWalletInventoryQuery<T>({ queryKey, queryFn, activeIntervalMs, hasPending, reconciling }: WalletInventoryQuery<T>) {
  const [family, owner, includeDevnet] = queryKey;
  const client = useQueryClient();
  const prefix = useMemo(() => [family, owner] as const, [family, owner]);
  const { retry = 3 } = client.defaultQueryOptions({ queryKey });
  const activity = useMemo(() => {
    const cached = client.getQueryState<T>([...prefix, includeDevnet]);
    return { data: cached?.data, invalidated: cached?.isInvalidated ?? false, updates: -1, fast: false };
  }, [client, prefix, includeDevnet]);
  const query = useQuery<T>({
    queryKey,
    enabled: Boolean(owner),
    queryFn,
    retry: (failures, error) => {
      if (error instanceof IncompleteDevnetInventoryError) return false;
      if (typeof retry === 'function') return retry(failures, error);
      return typeof retry === 'number' ? failures < retry : retry;
    },
    refetchInterval: ({ state }) => {
      if (state.isInvalidated && !activity.invalidated && state.status !== 'error') {
        startWalletPollingWindow(client, prefix);
        activity.fast = true;
      }
      activity.invalidated = state.isInvalidated;
      if (state.fetchStatus === 'idle' && state.dataUpdateCount !== activity.updates) {
        if (reconciling || activity.data !== undefined && activity.data !== state.data) {
          startWalletPollingWindow(client, prefix, state.dataUpdatedAt);
        }
        activity.data = state.data;
        activity.updates = state.dataUpdateCount;
        activity.fast = walletPollingActive(client, prefix) || (state.data !== undefined && hasPending(state.data));
      }
      if (reconciling) return RECONCILIATION_INTERVAL_MS;
      return state.status === 'error' || activity.fast ? activeIntervalMs : IDLE_INTERVAL_MS;
    },
  });
  const { refetch } = query;
  useEffect(() => {
    if (!owner) return;
    return subscribeBrowserRefreshEvents(() => {
      if (document.visibilityState !== 'hidden') void refetch({ cancelRefetch: false });
    });
  }, [owner, refetch]);
  const refreshAfterAction = useCallback((options?: RefetchOptions) => {
    startWalletPollingWindow(client, prefix);
    return refetch(options);
  }, [client, prefix, refetch]);
  return { query, refetch: refreshAfterAction };
}
