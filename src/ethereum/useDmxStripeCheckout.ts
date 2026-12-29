import { useCallback, useEffect, useMemo, useState, useSyncExternalStore } from 'react';
import { onlineManager, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { DMX_STRIPE_PRICE_CHANGED, dmxStripeNetwork, isDmxStripeSessionId } from '../../shared/ethereum/dmxStripe';
import { DMX_SALE_MAX_QUANTITY, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { createStripeCheckoutSession } from '../api/commerce';
import { ProfileApiError } from '../api/transport';
import { useStripeCheckoutLaunch } from '../hooks/useStripeCheckoutLaunch';
import { currentDmxGuestSubject, subscribeDmxGuestSession, ensureDmxGuestSession } from '../lib/dmxGuestSession';
import { dmxStripeMarkerStorage as markerStorage } from '../lib/dmxStripeCheckoutMarkers';
import { rememberStripeCheckoutStarted } from '../lib/stripeCheckoutMarkers';
import { useDmxCheckoutReturns } from './useDmxCheckoutReturns';
import { DMX_LOOKUP_LIMIT, useDmxOrderHistory, useDmxShipmentRecheck } from './useDmxOrderHistory';
import { dmxSaleConfigKey } from './dmxSale';
import { dmxSaleConfigQuery } from './useDmxSaleConfig';
import { abortableEthereumOperation } from './wallet';
import type { DmxVendingReveal } from './DmxVendingPreview';
import { checkoutFailure, dmxOrderView } from './dmxOrderView';

const subscribeSubject = (listener: () => void) => subscribeDmxGuestSession(listener);
const PAYMENT_POLL_WINDOW_MS = 2 * 60_000;
const PAYMENT_RECOVERY_WINDOW_MS = 30 * 60_000;

async function checkSale(client: QueryClient, chainId: DmxSaleChainId) {
  const offline = 'You’re offline. Reconnect and choose Checkout again.';
  if (!onlineManager.isOnline() || navigator.onLine === false) throw new Error(offline);
  const controller = new AbortController();
  const unsubscribe = onlineManager.subscribe(online => { if (!online) controller.abort(new Error(offline)); });
  try {
    return await abortableEthereumOperation(client.fetchQuery({...dmxSaleConfigQuery(chainId), retry: false}), controller.signal);
  } finally { unsubscribe(); }
}

export function useDmxStripeCheckout(chainId: DmxSaleChainId, config: DmxSaleConfig | undefined, showToast: (message: string) => void) {
  const client = useQueryClient();
  const network = dmxStripeNetwork(chainId);
  const dropId = network.dropId;
  const unitAmountCents = config?.stripeCheckout?.unitAmountCents ?? network.unitAmountCentsDefault;
  const authSubject = useSyncExternalStore(subscribeSubject, currentDmxGuestSubject, () => null);
  const recoveryStartedAt = useMemo(() => Date.now(), [chainId, authSubject]);
  const { launch, busy, stopWaiting } = useStripeCheckoutLaunch(dropId);
  const [sessionError, setSessionError] = useState<Error | null>();
  useEffect(() => {
    let cancelled = false;
    setSessionError(undefined);
    void ensureDmxGuestSession().then(() => { if (!cancelled) setSessionError(null); }, error => {
      if (!cancelled) setSessionError(error instanceof Error ? error : new Error('Could not load your card order session.'));
    });
    return () => { cancelled = true; };
  }, [chainId]);
  const { markers, setMarkers, pending, payment, revealSession, dismissReveal } = useDmxCheckoutReturns(chainId);
  const returnSession = payment?.sessionId;
  const buyerMarkers = useMemo(() => markers.filter(marker =>
    marker.authSubject === authSubject && marker.dropId === dropId && isDmxStripeSessionId(marker.sessionId, chainId)), [markers, authSubject, dropId, chainId]);
  const markersBySession = useMemo(() => new Map(buyerMarkers.map(marker => [marker.sessionId, marker])), [buyerMarkers]);
  const historyPage = useDmxOrderHistory(chainId, authSubject, pending, markersBySession, returnSession);
  const { buyer, history, queryKey: historyKey, readOrders, orderFor } = historyPage;
  const sessions = useMemo(() => {
    const priority = (sessionId: string) => {
      const state = orderFor(sessionId)?.state;
      if (state === 'allocating' || state === 'manual_review') return 0;
      return state === 'ready_to_ship' || state === 'expired' || markersBySession.get(sessionId)?.cancelledAt ? 2 : 1;
    };
    return [...new Set([...(returnSession ? [returnSession] : []),
      ...buyerMarkers.map(marker => marker.sessionId).sort((left, right) => priority(left) - priority(right)),
    ])].slice(0, DMX_LOOKUP_LIMIT).sort();
  }, [buyerMarkers, markersBySession, orderFor, returnSession]);
  const orderKey = ['dmx-stripe-orders', chainId, authSubject, sessions] as const;
  const query = useQuery({
    queryKey: orderKey,
    enabled: !pending && Boolean(authSubject) && sessions.length > 0,
    queryFn: ({ signal }) => readOrders(sessions, signal),
    structuralSharing: false,
    refetchInterval: () => {
      const now = Date.now();
      let interval: number | false = false;
      for (const sessionId of sessions) {
        const marker = markersBySession.get(sessionId);
        const order = orderFor(sessionId);
        if (order?.state === 'ready_to_ship' || order?.state === 'expired') continue;
        if (order?.state === 'allocating' || order?.retrying) return 10_000;
        if (marker?.cancelledAt && order?.state !== 'manual_review') continue;
        const startedAt = payment?.sessionId === sessionId ? payment.receivedAt : marker?.completedAt ?? marker?.createdAt ?? 0;
        if (order?.state !== 'manual_review' &&
          (order && sessionId === revealSession || now < startedAt + PAYMENT_POLL_WINDOW_MS)) return 10_000;
        if (now < Math.max(recoveryStartedAt, startedAt) + PAYMENT_RECOVERY_WINDOW_MS) interval = 60_000;
      }
      return interval;
    },
    retry: 1,
  });
  const freshLookup = !pending && query.isSuccess && query.isFetchedAfterMount && !client.getQueryState(orderKey)?.isInvalidated;
  useDmxShipmentRecheck(historyPage, sessions, pending || query.isPaused || query.isFetching);
  const { orders: orderUpdates, deliveries, unresolved } = useMemo(() =>
    dmxOrderView(buyer, markersBySession, returnSession, freshLookup ? query.data : undefined),
  [buyer, markersBySession, returnSession, freshLookup, query.data]);
  const orders = useMemo(() => orderUpdates.filter(order => order.state !== 'expired' &&
    !(order.state === 'awaiting_payment' && markersBySession.get(order.sessionId)?.cancelledAt)), [orderUpdates, markersBySession]);
  const readyKey = freshLookup && query.data?.filter(order => order.delivery).map(order => order.sessionId).join(',');
  useEffect(() => {
    if (!readyKey) return;
    void client.invalidateQueries({ queryKey: historyKey });
    void client.invalidateQueries({ queryKey: dmxSaleConfigKey(chainId) });
  }, [client, readyKey, historyKey, chainId]);
  const returnedOrder = orderUpdates.find(order => order.sessionId === returnSession);
  const omittedReturn = returnSession && buyer.sessions.get(returnSession)?.checkoutQuantity === null;
  const confirmedOmission = omittedReturn && freshLookup;
  function refresh() {
    setSessionError(undefined);
    void ensureDmxGuestSession().then(session => {
      setSessionError(null);
      if (session.subject !== authSubject) return;
      if (sessions.length) void query.refetch({cancelRefetch: false});
      void historyPage.refresh(sessions);
    }, error => setSessionError(error instanceof Error ? error : new Error('Could not load your card order session.')));
  }

  let reveal: DmxVendingReveal | null = null;
  if (revealSession) {
    const marker = markersBySession.get(revealSession);
    const order = returnedOrder;
    const delivery = order?.delivery;
    const quantity = order?.quantity ?? marker?.quantity;
    if (quantity && quantity <= DMX_SALE_MAX_QUANTITY) {
      const terminalError = freshLookup ? checkoutFailure(order) : undefined;
      const error = terminalError ?? (order?.assignment === 'disputed' || !order && (confirmedOmission || sessionError || query.isError)
        ? 'Order status is unavailable. Please try again.' : undefined);
      const cardIds = delivery?.items.map(item => item.refId) ?? (error ? [] : order?.provisionalCardIds ?? []);
      const assignmentUncertain = !cardIds.length && !error && (query.isError || order?.state === 'allocating' ||
        order?.state === 'unavailable' || order?.retrying === true);
      reveal = { key: revealSession, lookupId: payment?.lookupId, quantity, cardIds, assignmentUncertain,
        error: delivery ? undefined : error,
        retryOrder: !terminalError && !cardIds.length && (error || query.isError) ? refresh : undefined };
    }
  }
  const resolvingReturn = Boolean(revealSession && (sessionError === undefined ||
    !sessionError && authSubject && !freshLookup && (query.isPending || query.isFetching || query.isPaused)));
  const start = useCallback(async (quantity: number, quote?: { config?: DmxSaleConfig; unitAmountCents: number }) => {
    if (resolvingReturn || unitAmountCents === undefined) return;
    const expectedUnitAmountCents = quote?.unitAmountCents ?? unitAmountCents;
    const expectedConfig = quote ? quote.config : config;
    const quoteError = (sale: DmxSaleConfig | null | undefined, expected: DmxSaleConfig | null | undefined) => {
      if (!sale?.saleOpen || !sale.stripeCheckout?.enabled || chainId === 1 && sale.storefrontVisible !== true) {
        return 'Card checkout is unavailable.';
      }
      if (expected && (sale.controllerAddress !== expected.controllerAddress || sale.collectionAddress !== expected.collectionAddress)) {
        return 'This sale changed. Please try again.';
      }
      if (sale.remaining < quantity) return 'That quantity is no longer available.';
      if (sale.stripeCheckout.unitAmountCents !== expectedUnitAmountCents) return DMX_STRIPE_PRICE_CHANGED;
    };
    let invalidQuote: string | undefined;
    let stopWatchingSale: (() => void) | undefined;
    try {
      const returnUrl = new URL('/' + dropId, window.location.origin);
      await launch({
        authSubject,
        request: { dropId, quantity, returnUrl: returnUrl.toString(), expectedUnitAmountCents },
        async prepare() {
          dismissReveal();
          const latest = await checkSale(client, chainId);
          invalidQuote = quoteError(latest, expectedConfig);
          if (invalidQuote) throw new Error(invalidQuote);
          const key = dmxSaleConfigKey(chainId);
          const cache = client.getQueryCache();
          const saleQuery = cache.find({queryKey: key, exact: true});
          const recheck = () => {
            invalidQuote ??= quoteError(client.getQueryData<DmxSaleConfig | null>(key), latest);
          };
          recheck();
          stopWatchingSale = cache.subscribe(event => {
            if (event.query === saleQuery) recheck();
          });
        },
        createSession(request, operationId, onCredential) {
          returnUrl.searchParams.set('dmx_checkout', operationId);
          return createStripeCheckoutSession({ ...request, returnUrl: returnUrl.toString() }, operationId, subject => {
            if (invalidQuote) throw new Error(invalidQuote);
            onCredential?.(subject);
          });
        },
        remember(checkout, operationId, active) {
          if (checkout.livemode !== network.livemode || !isDmxStripeSessionId(checkout.id, chainId)) {
            throw new Error('This checkout returned an unexpected payment mode.');
          }
          const saved = rememberStripeCheckoutStarted({ sessionId: checkout.id, dropId,
            authSubject: checkout.authSubject, createdAt: Date.now(), quantity, operationId }, markerStorage);
          if (active) setMarkers(saved);
        },
        redirect(checkout) {
          if (currentDmxGuestSubject() !== checkout.authSubject) throw new Error('Your checkout session changed. Choose Checkout again.');
          if (invalidQuote) throw new Error(invalidQuote);
          window.location.assign(checkout.url);
        },
      });
    } catch (error) {
      if (error instanceof ProfileApiError && error.message === DMX_STRIPE_PRICE_CHANGED) {
        void client.invalidateQueries({ queryKey: dmxSaleConfigKey(chainId) });
      }
      showToast(error instanceof Error ? error.message : 'Could not open card checkout.');
    } finally {
      stopWatchingSale?.();
    }
  }, [launch, authSubject, client, config, showToast, chainId, dropId, network.livemode, unitAmountCents, resolvingReturn, dismissReveal]);
  const hasSavedOrders = orders.length > 0 || sessions.some(id =>
    !markersBySession.get(id)?.cancelledAt && orderFor(id)?.state !== 'expired');
  const missingOrder = Boolean(omittedReturn || unresolved || hasSavedOrders && !orders.length && !deliveries.length);
  return { busy, start, stopWaiting, unitAmountCents, orders, deliveries, history, reveal, dismissReveal, resolvingReturn, missingOrder,
    hasSavedOrders, loading: query.isFetching || (resolvingReturn && !query.isPaused), error: sessionError || query.error || historyPage.error,
    refresh };
}
