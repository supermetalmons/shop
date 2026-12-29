import { useCallback, useEffect, useEffectEvent, useMemo } from 'react';
import { skipToken, useInfiniteQuery, useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { dmxOrdersRoute } from '../../shared/api/dmxOrders';
import { DMX_CHECKOUT_GUEST_HEADER } from '../../shared/ethereum/dmxStripe';
import type { DmxSaleChainId } from '../../shared/ethereum/dmxSale';
import { DEFAULT_SHIPMENT_PAGE_LIMIT, type ShipmentHistoryCursor } from '../../shared/shipmentHistory';
import { endpoint } from '../api/endpoint';
import { getDmxStripeDeliveryHistory } from '../api/profile';
import { callProfileApi } from '../api/transport';
import { currentDmxGuestSubject } from '../lib/dmxGuestSession';
import { dmxHistoryRows, emptyBuyer, updateDmxOrders, visibleOrder, type DmxBuyerOrders } from './dmxOrderView';

const readDmxOrders = endpoint(dmxOrdersRoute, 'Invalid DMX order response.');
export const DMX_LOOKUP_LIMIT = 20;

export function useDmxOrderHistory(chainId: DmxSaleChainId, subject: string | null, pending: boolean,
  markers: ReadonlyMap<string, { quantity?: number }>, returnSession?: string) {
  const client = useQueryClient();
  const buyerKey = ['dmx-stripe-buyer', chainId, subject] as const;
  const buyer = useQuery<DmxBuyerOrders>({ queryKey: buyerKey, queryFn: skipToken }).data ?? emptyBuyer;
  const orderFor = useCallback((id: string) => visibleOrder(buyer.sessions.get(id), markers.get(id)?.quantity), [buyer, markers]);
  const currentBuyer = () => client.getQueryData<DmxBuyerOrders>(buyerKey) ?? emptyBuyer;
  const queryKey = useMemo(() => ['dmx-stripe-shipments', chainId, subject] as const, [subject, chainId]);
  const query = useInfiniteQuery({
    queryKey,
    enabled: !!subject && !pending,
    initialPageParam: null as ShipmentHistoryCursor | null,
    queryFn: async ({ pageParam, signal }) => {
      const started = currentBuyer().version;
      const page = await getDmxStripeDeliveryHistory({ limit: DEFAULT_SHIPMENT_PAGE_LIMIT, cursor: pageParam ?? undefined },
        chainId, subject, signal);
      if (currentDmxGuestSubject() !== subject) throw new Error('Your checkout session changed.');
      signal.throwIfAborted();
      if (page.disputes?.length) {
        const disputes = page.disputes;
        client.setQueryData<DmxBuyerOrders>(buyerKey, (current = emptyBuyer) =>
          updateDmxOrders(current, { source: 'disputes', started, disputes }));
      }
      return { ...page, started };
    },
    getNextPageParam: page => page.nextCursor,
    structuralSharing: false,
    refetchInterval: 60_000,
    retry: 1,
  });
  const record = useEffectEvent((data: NonNullable<typeof query.data>) => {
    const history = dmxHistoryRows(chainId, data.pages);
    const readVersions = new Map(data.pages.flatMap(page => page.orders.map(row => [row, page.started] as const)));
    client.setQueryData<DmxBuyerOrders>(buyerKey, (current = emptyBuyer) => updateDmxOrders(current,
      { source: 'history', history, readVersions, complete: !query.hasNextPage, markers, returnSession }));
  });
  useEffect(() => {
    if (query.isFetchedAfterMount && query.isSuccess && query.data) record(query.data);
  }, [query.isFetchedAfterMount, query.isSuccess, query.data]);

  async function readOrders(ids: string[], signal: AbortSignal, verification = false) {
    const before = currentBuyer();
    const { orders } = await readDmxOrders(callProfileApi, {
      sessionIds: ids, ...(chainId === 1 ? { chainId } : {}),
    }, undefined, {
      signal, dmxGuestIdentity: true, credentialSubjectHeader: DMX_CHECKOUT_GUEST_HEADER, expectedAuthSubject: subject,
    });
    if (currentDmxGuestSubject() !== subject) throw new Error('Your checkout session changed.');
    signal.throwIfAborted();
    client.setQueryData<DmxBuyerOrders>(buyerKey, (current = emptyBuyer) =>
      updateDmxOrders(current, { source: 'checkout', before, ids, orders, verification }));
    return orders;
  }

  const fetchMore = async () => {
    if (subject && query.hasNextPage && !query.isFetching) await query.fetchNextPage({ cancelRefetch: false });
  };
  const refresh = async (active?: string[]) => {
    if (active) client.setQueryData<DmxBuyerOrders>(buyerKey, current => current &&
      updateDmxOrders(current, { source: 'retry', active }));
    await query.refetch({ cancelRefetch: false });
  };
  return {
    buyer, orderFor, readOrders, queryKey, refresh, fresh: query.isFetchedAfterMount && query.isSuccess, error: query.error,
    history: { ...buyer.history, hasMore: query.hasNextPage, fetching: query.isFetching, loadingMore: query.isFetchingNextPage,
      fetchMore, retry: query.isFetchNextPageError ? fetchMore : refresh, error: query.data ? query.error : null },
  };
}

export function useDmxShipmentRecheck(page: ReturnType<typeof useDmxOrderHistory>, sessions: string[], lookupBusy: boolean) {
  const { buyer, queryKey, readOrders, fresh } = page;
  const [, chainId, subject] = queryKey;
  const batches: string[][] = [];
  if (fresh) {
    const ids: string[] = [];
    for (const [id, entry] of buyer.sessions) {
      if (entry.verified || entry.listing === undefined) continue;
      if (entry.listing === null) {
        if (!page.history.hasMore) ids.push(id);
      } else if (entry.checkoutQuantity === null || !sessions.includes(id) && page.orderFor(id)?.assignment === 'disputed') {
        ids.push(id);
      }
    }
    for (let i = 0; i < ids.length; i += DMX_LOOKUP_LIMIT) batches.push(ids.slice(i, i + DMX_LOOKUP_LIMIT));
  }
  useQueries({ queries: batches.map(ids => ({
    queryKey: ['dmx-stripe-orders', chainId, subject, ids, 'verify', buyer.history.version],
    enabled: !lookupBusy,
    queryFn: ({ signal }) => readOrders(ids, signal, true),
    retry: 1, gcTime: 0,
  })) });
}
