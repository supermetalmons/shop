import { useCallback, useEffect, useSyncExternalStore } from 'react';
import { focusManager, hashKey, onlineManager, useQuery, useQueryClient, type QueryKey } from '@tanstack/react-query';
import { DEFAULT_SHIPMENT_PAGE_LIMIT } from '../../shared/shipmentHistory';
import { getAnonymousStripeDeliveryHistory, getShipmentPresence } from '../api/profile';
import { isRetryableApiError } from '../lib/apiErrors';
import { pendingStripeCheckoutRecoverySessionIds, stripeCheckoutRetryDelay } from '../lib/stripeCheckoutRecovery';

type Options = {
  queryKey: QueryKey;
  attempt?: string;
  authSubject: string | null;
  historyEnabled: boolean;
  verifyReturn: boolean;
  returnSessionId: string | null;
  sessionIds: string[];
  stopAt: number;
  confirm: (scope: 'anonymous') => void;
};

function useGuestRead<T>({ queryKey, enabled, stopAt, read, pending, historyRevision }: {
  queryKey: QueryKey;
  enabled: boolean;
  stopAt: number;
  read: (signal: AbortSignal) => Promise<T>;
  pending: (data: T) => boolean;
  historyRevision?: string;
}) {
  const client = useQueryClient();
  const key = hashKey(queryKey);
  // React Query retains the last good page. Only this effect schedules requests.
  const query = useQuery({ queryKey, queryFn: ({ signal }) => read(signal), enabled: false, retry: false, networkMode: 'always' });
  const { refetch } = query;

  useEffect(() => {
    if (!enabled) return;
    let stopped = false;
    let running = false;
    let due = 0;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout>;

    async function run() {
      clearTimeout(timer);
      if (stopped || running || !focusManager.isFocused() || !onlineManager.isOnline()) return;
      const start = Date.now();
      if (start < due) {
        timer = setTimeout(run, due - start);
        return;
      }
      running = true;
      const { data, error } = await refetch();
      running = false;
      if (stopped) return;
      const retry = error ? isRetryableApiError(error) : data !== undefined && pending(data);
      const final = start >= stopAt;
      const firstLateHistoryError = historyRevision && error && retries === 0;
      if (!retry || (final && !firstLateHistoryError)) {
        stopped = true;
        return;
      }
      const now = Date.now();
      const delay = final ? 1_000 : stripeCheckoutRetryDelay({
        hasPendingWork: true, retryable: true, now, stopAt, retryIndex: retries,
      });
      due = now + (delay ?? 0);
      retries++;
      void run();
    }

    const unsubscribeFocus = focusManager.subscribe(run);
    const unsubscribeOnline = onlineManager.subscribe(run);
    queueMicrotask(run);
    return () => {
      stopped = true;
      clearTimeout(timer);
      unsubscribeFocus();
      unsubscribeOnline();
      if (running) void client.cancelQueries({ queryKey, exact: true });
    };
  }, [client, key, enabled, stopAt, refetch, historyRevision]);
  return query;
}

export function useStripeGuestRecovery({
  queryKey, attempt, authSubject, historyEnabled, verifyReturn, returnSessionId, sessionIds, stopAt, confirm,
}: Options) {
  const selectors = historyEnabled ? sessionIds : verifyReturn && returnSessionId ? [returnSessionId] : [];
  const polling = useSyncExternalStore(useCallback((expire: () => void) => {
    const delay = stopAt - Date.now();
    if (delay <= 0) return () => {};
    const timer = setTimeout(expire, delay);
    return () => clearTimeout(timer);
  }, [stopAt]), () => Date.now() < stopAt, () => false);

  const presence = useGuestRead({
    queryKey: [...queryKey, 'presence', attempt, selectors],
    enabled: selectors.length > 0,
    stopAt,
    read: signal => getShipmentPresence({ scope: 'anonymous', stripeSessionIds: selectors }, authSubject, signal),
    pending: data => pendingStripeCheckoutRecoverySessionIds(selectors, data.stripeSessionIds).length > 0,
  });
  const matches = presence.data?.stripeSessionIds;
  const returnMatched = Boolean(returnSessionId && matches?.includes(returnSessionId));
  useEffect(() => {
    if (returnMatched) confirm('anonymous');
  }, [returnMatched, confirm]);

  const retryingPresence = presence.isPending || isRetryableApiError(presence.error);
  const history = useGuestRead({
    queryKey: [...queryKey, 'orders'],
    enabled: historyEnabled && presence.isFetched,
    stopAt,
    read: signal => getAnonymousStripeDeliveryHistory({ limit: DEFAULT_SHIPMENT_PAGE_LIMIT }, authSubject, signal),
    pending: () => retryingPresence,
    historyRevision: hashKey([attempt, selectors, matches, retryingPresence]),
  });

  const orders = history.data?.orders ?? [];
  const verified = returnSessionId ? returnMatched : Boolean(matches?.length);
  return {
    orders,
    nextCursor: history.data?.nextCursor ?? null,
    updatedAt: history.dataUpdatedAt,
    visible: historyEnabled && (polling || orders.length > 0),
    initialLoading: historyEnabled && polling && !history.data && (!presence.isFetched || history.isFetching),
    waitingForFulfillment: historyEnabled && polling && verified && !orders.length && !history.error,
    error: history.error,
  };
}
