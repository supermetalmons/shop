import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DMX_STRIPE_DROP_ID } from '../../shared/ethereum/dmxStripe';
import { DMX_STRIPE_ORDERS_PATH, parseDmxStripeOrders, type DmxStripeOrderSummary } from '../../shared/ethereum/dmxStripeOrders';
import type { DmxSaleChainId, DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { createStripeCheckoutSession, stripeCheckoutOperationAfterFailure, stripeCheckoutOperationState,
  stripeCheckoutOperationWithCredential, type StripeCheckoutOperationState } from '../api/commerce';
import { getDmxStripeDeliveryHistory } from '../api/profile';
import { callProfileApi } from '../api/transport';
import { useShipmentHistory } from '../hooks/useShipmentHistory';
import { currentDmxGuestSubject, subscribeDmxGuestSession, ensureDmxGuestSession } from '../lib/dmxGuestSession';
import { dmxStripeMarkerStorage as markerStorage } from '../lib/dmxStripeCheckoutMarkers';
import { cancelStripeCheckoutMarker, completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted } from '../lib/stripeCheckoutMarkers';
import { consumeStripeCheckoutReturnFromUrl } from '../lib/stripeCheckoutReturn';
import { dmxSaleConfigKey } from './dmxSale';
import type { ShipmentPageRequest } from '../../shared/shipmentHistory';

const subscribeSubject = (listener: () => void) => subscribeDmxGuestSession(listener);
const historyRuntime = { loadPage: (_identity: unknown, page: ShipmentPageRequest) => getDmxStripeDeliveryHistory(page) };
const PAYMENT_POLL_WINDOW_MS = 2 * 60_000;

function withoutProvisionalCards(order: DmxStripeOrderSummary): DmxStripeOrderSummary {
  const { provisionalCardIds: _provisionalCardIds, ...confirmed } = order;
  return confirmed;
}

function mergeOrders(previous: DmxStripeOrderSummary[], next: DmxStripeOrderSummary[]) {
  const orders = new Map(previous.map(order => [order.sessionId, order]));
  for (const order of next) {
    const known = orders.get(order.sessionId);
    if (order.state === 'unavailable' && known &&
      ['allocating', 'manual_review', 'ready_to_ship'].includes(known.state)) {
      orders.set(order.sessionId, withoutProvisionalCards(known));
      continue;
    }
    orders.set(order.sessionId, order);
  }
  return [...orders.values()];
}

export function useDmxStripeCheckout(chainId: DmxSaleChainId, config: DmxSaleConfig | undefined, showToast: (message: string) => void) {
  const client = useQueryClient();
  const authSubject = useSyncExternalStore(subscribeSubject, currentDmxGuestSubject, () => null);
  const [markers, setMarkers] = useState(() => loadStripeCheckoutMarkers(markerStorage));
  const [checkoutReturn, setCheckoutReturn] = useState<{ sessionId: string; receivedAt: number } | null>(null);
  const [cancelledOperation, setCancelledOperation] = useState<string | null>(null);
  const [observed, setObserved] = useState<{ authSubject: string | null; orders: DmxStripeOrderSummary[]; updatedAt: number }>({ authSubject: null, orders: [], updatedAt: 0 });
  const knownOrders = observed.authSubject === authSubject ? observed.orders : [];
  const returnSession = checkoutReturn?.sessionId;
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const operation = useRef<StripeCheckoutOperationState | null>(null);
  const active = chainId === 11155111;
  const [sessionError, setSessionError] = useState<Error | null>(null);
  useEffect(() => {
    if (!active) return;
    let cancelled = false;
    void ensureDmxGuestSession().then(() => { if (!cancelled) setSessionError(null); }, error => {
      if (!cancelled) setSessionError(error instanceof Error ? error : new Error('Could not load your card order session.'));
    });
    return () => { cancelled = true; };
  }, [active]);
  useEffect(() => {
    if (!active) return;
    const operationId = new URL(window.location.href).searchParams.get('dmx_checkout');
    const result = consumeStripeCheckoutReturnFromUrl();
    if (!result) return;
    if (operationId !== null) {
      const url = new URL(window.location.href);
      url.searchParams.delete('dmx_checkout');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
    if (result.status === 'success') setCheckoutReturn({ sessionId: result.sessionId, receivedAt: Date.now() });
    if (result.status === 'cancel' && operationId) setCancelledOperation(operationId);
  }, [active]);
  useEffect(() => {
    if (!returnSession || !authSubject) return;
    const result = completeStripeCheckoutMarker({ sessionId: returnSession, authSubject, completedAt: Date.now() }, markerStorage);
    if (result.completed) setMarkers(result.markers);
  }, [returnSession, authSubject]);
  useEffect(() => {
    if (!cancelledOperation || !authSubject) return;
    const result = cancelStripeCheckoutMarker({ operationId: cancelledOperation, authSubject }, markerStorage);
    if (result.cancelled) setMarkers(result.markers);
  }, [cancelledOperation, authSubject]);
  useEffect(() => {
    const refresh = () => setMarkers(loadStripeCheckoutMarkers(markerStorage));
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => { window.removeEventListener('focus', refresh); window.removeEventListener('storage', refresh); };
  }, []);
  const buyerMarkers = useMemo(() => markers.filter(marker =>
    marker.authSubject === authSubject && marker.dropId === DMX_STRIPE_DROP_ID), [markers, authSubject]);
  const markersBySession = useMemo(() => new Map(buyerMarkers.map(marker => [marker.sessionId, marker])), [buyerMarkers]);
  const sessions = useMemo(() => {
    const states = new Map(knownOrders.map(order => [order.sessionId, order.state]));
    const priority = (sessionId: string) => {
      const state = states.get(sessionId);
      if (state === 'allocating' || state === 'manual_review') return 0;
      return state === 'ready_to_ship' || state === 'expired' || markersBySession.get(sessionId)?.cancelledAt ? 2 : 1;
    };
    return [...new Set([...(returnSession ? [returnSession] : []),
      ...buyerMarkers.map(marker => marker.sessionId).sort((left, right) => priority(left) - priority(right)),
    ])].slice(0, 20).sort();
  }, [buyerMarkers, markersBySession, knownOrders, returnSession]);
  const shouldPollPayment = (sessionId: string) => {
    const marker = markersBySession.get(sessionId);
    if (marker?.cancelledAt) return false;
    const startedAt = sessionId === returnSession ? checkoutReturn!.receivedAt : marker?.completedAt ?? marker?.createdAt ?? 0;
    return Date.now() < startedAt + PAYMENT_POLL_WINDOW_MS;
  };
  const latestOrderData = (data: DmxStripeOrderSummary[] | undefined, updatedAt: number, fetchedAfterMount = false) =>
    observed.authSubject !== authSubject || updatedAt > observed.updatedAt ||
      updatedAt === observed.updatedAt && fetchedAfterMount ? data : undefined;
  const query = useQuery({
    queryKey: ['dmx-stripe-orders', authSubject, sessions],
    enabled: active && Boolean(authSubject) && sessions.length > 0,
    queryFn: async () => {
      const result = parseDmxStripeOrders(await callProfileApi(DMX_STRIPE_ORDERS_PATH, { sessionIds: sessions }, undefined, { dmxGuestIdentity: true }));
      if (currentDmxGuestSubject() !== authSubject) throw new Error('Your checkout session changed.');
      return result;
    },
    refetchInterval: query => mergeOrders(knownOrders.filter(order => sessions.includes(order.sessionId)),
      latestOrderData(query.state.data, query.state.dataUpdatedAt) ?? []).some(order =>
      order.state === 'allocating' || order.retrying ||
      (order.state === 'awaiting_payment' || order.state === 'unavailable') && shouldPollPayment(order.sessionId)) ||
      !query.state.data && sessions.some(shouldPollPayment) ? 10_000 : false,
    retry: 1,
  });
  const latestData = latestOrderData(query.data, query.dataUpdatedAt, query.isFetchedAfterMount && query.isSuccess);
  useEffect(() => {
    if (!latestData) return;
    setObserved(previous => previous.authSubject === authSubject && previous.updatedAt > query.dataUpdatedAt ? previous : {
      authSubject, updatedAt: query.dataUpdatedAt,
      orders: mergeOrders(previous.authSubject === authSubject ? previous.orders : [], latestData),
    });
  }, [latestData, query.dataUpdatedAt, authSubject]);
  const orders = useMemo(() => mergeOrders(knownOrders, latestData ?? [])
    .map(order => query.isError ? withoutProvisionalCards(order) : order)
    .filter(order => order.state !== 'expired' && !(order.state === 'awaiting_payment' && markersBySession.get(order.sessionId)?.cancelledAt)),
  [knownOrders, latestData, markersBySession, query.isError]);
  const readyKey = orders.filter(order => order.state === 'ready_to_ship').map(order => order.sessionId).join(',');
  const historyKey = useMemo(() => ['dmx-stripe-shipments', authSubject] as const, [authSubject]);
  const historyPage = useQuery({
    queryKey: historyKey,
    enabled: active && Boolean(authSubject),
    queryFn: async () => {
      const page = await getDmxStripeDeliveryHistory({ limit: 50 });
      if (currentDmxGuestSubject() !== authSubject) throw new Error('Your checkout session changed.');
      return page;
    },
    refetchInterval: 60_000,
    retry: 1,
  });
  useEffect(() => {
    if (!readyKey) return;
    void client.invalidateQueries({ queryKey: historyKey });
    void client.invalidateQueries({ queryKey: dmxSaleConfigKey(11155111) });
  }, [client, readyKey, historyKey]);
  const identity = useMemo(() => active && authSubject
    ? { authSubject, sessionWallet: null, scope: 'anonymous' as const, owner: authSubject } : null, [active, authSubject]);
  const history = useShipmentHistory({ identity, initialPage: historyPage.data, revision: historyPage.dataUpdatedAt, namespace: 'dmx' }, historyRuntime);
  const deliveries = useMemo(() => {
    const rows = new Map(orders.flatMap(order => order.delivery ? [[order.delivery.deliveryId, order.delivery] as const] : []));
    for (const order of history.orders.filter(order => order.dropId === DMX_STRIPE_DROP_ID)) {
      const checkout = rows.get(order.deliveryId);
      if (!checkout || (order.fulfillmentUpdatedAt ?? 0) >= (checkout.fulfillmentUpdatedAt ?? 0)) rows.set(order.deliveryId, order);
    }
    return [...rows.values()];
  }, [history.orders, orders]);
  const start = useCallback(async (quantity: number) => {
    if (busyRef.current || !config?.stripeCheckout?.enabled || !config.saleOpen || config.chainId !== 11155111) return;
    busyRef.current = true;
    setBusy(true);
    try {
      const request = { dropId: DMX_STRIPE_DROP_ID, quantity, returnUrl: `${window.location.origin}/${DMX_STRIPE_DROP_ID}` };
      const selected = stripeCheckoutOperationState(operation.current, request, authSubject);
      operation.current = selected;
      const returnUrl = new URL(request.returnUrl);
      returnUrl.searchParams.set('dmx_checkout', selected.operationId);
      const checkout = await createStripeCheckoutSession({ ...request, returnUrl: returnUrl.toString() }, selected.operationId, subject => {
        if (operation.current?.operationId === selected.operationId) operation.current = stripeCheckoutOperationWithCredential(operation.current, subject);
      });
      if (checkout.livemode) throw new Error('This testnet checkout returned an unexpected payment mode.');
      setMarkers(rememberStripeCheckoutStarted({ sessionId: checkout.id, dropId: DMX_STRIPE_DROP_ID,
        authSubject: checkout.authSubject, createdAt: Date.now(), quantity, operationId: selected.operationId }, markerStorage));
      window.location.assign(checkout.url);
      operation.current = null;
    } catch (error) {
      operation.current = stripeCheckoutOperationAfterFailure(operation.current, error);
      showToast(error instanceof Error ? error.message : 'Could not open card checkout.');
    } finally { busyRef.current = false; setBusy(false); }
  }, [authSubject, config, showToast]);
  const hasSavedOrders = orders.length > 0 || sessions.some(sessionId =>
    !markersBySession.get(sessionId)?.cancelledAt && !knownOrders.some(order => order.sessionId === sessionId && order.state === 'expired'));
  return { busy, start, orders, deliveries, history,
    hasSavedOrders, loading: query.isFetching, error: sessionError || query.error || historyPage.error,
    refresh: () => { void ensureDmxGuestSession().then(session => {
      setSessionError(null);
      if (session.subject === authSubject) { void query.refetch(); void historyPage.refetch(); }
    }, error => setSessionError(error instanceof Error ? error : new Error('Could not load your card order session.'))); } };
}
