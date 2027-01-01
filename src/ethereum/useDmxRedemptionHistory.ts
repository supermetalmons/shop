import { useInfiniteQuery, type QueryClient } from '@tanstack/react-query';
import type { EthereumSession } from '../../shared/ethereum/api';
import { MAX_SHIPMENT_PAGE_LIMIT, type ShipmentHistoryCursor } from '../../shared/shipmentHistory';
import { checkShipmentCursor, useShipmentList } from '../hooks/useShipmentHistory';
import { ethereumApi } from './api';
import { ethereumPollInterval, ethereumReadRefetchInterval, runEthereumRead } from './readRetry';

const historyKey = (scope: string | null) => ['dmx-redemption-shipments', scope] as const;

export async function refreshDmxRedemptionHistory(client: QueryClient, scope: string) {
  const filter = { queryKey: historyKey(scope), type: 'active' } as const;
  const active = client.getQueryCache().findAll(filter);
  if (!active.length) return;
  await Promise.allSettled(active.map(query => query.promise));
  await client.refetchQueries({ ...filter, predicate: query => active.includes(query) }, { cancelRefetch: false });
}

export function useDmxRedemptionHistory(scope: string | null, session: EthereumSession | null,
  rejectSession: (error: unknown, session: EthereumSession) => void) {
  const key = scope && session ? `${scope}:${session.expiresAtMs}` : null;
  const query = useInfiniteQuery({
    queryKey: [...historyKey(scope), session?.expiresAtMs] as const,
    enabled: Boolean(key),
    initialPageParam: null as ShipmentHistoryCursor | null,
    queryFn: async ({ client, queryKey, signal, pageParam: cursor }) => {
      if (!session || !key) throw new Error('Sign in to view your shipments.');
      try {
        const page = await runEthereumRead({ client, queryKey, signal, retainCooldown: true }, readSignal =>
          ethereumApi.shipments(session, readSignal, { limit: MAX_SHIPMENT_PAGE_LIMIT, cursor }));
        checkShipmentCursor(cursor, page.nextCursor);
        return page;
      } catch (error) { rejectSession(error, session); throw error; }
    },
    getNextPageParam: page => page.nextCursor,
    refetchInterval: current => ethereumReadRefetchInterval(current, false) || ethereumPollInterval(current, 30_000),
    retry: false,
    gcTime: 0,
  });
  const history = useShipmentList(query, key);
  return { ...history, ready: query.isSuccess, initialError: query.isLoadingError, error: query.data ? query.error : null };
}
