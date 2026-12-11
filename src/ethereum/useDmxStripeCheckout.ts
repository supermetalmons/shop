import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { onlineManager, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { DMX_CHECKOUT_GUEST_HEADER, DMX_STRIPE_PRICE_CHANGED, dmxStripeNetwork, isDmxStripeSessionId } from '../../shared/ethereum/dmxStripe';
import { DMX_STRIPE_ORDERS_PATH, parseDmxStripeOrders, type DmxStripeOrderSummary } from '../../shared/ethereum/dmxStripeOrders';
import { DMX_SALE_MAX_QUANTITY, type DmxSaleChainId, type DmxSaleConfig } from '../../shared/ethereum/dmxSale';
import { isTarotTokenId } from '../../shared/ethereum/tarotCard';
import { createStripeCheckoutSession, stripeCheckoutOperationAfterFailure, stripeCheckoutOperationState,
  stripeCheckoutOperationWithCredential, type StripeCheckoutOperationState } from '../api/commerce';
import { getDmxStripeDeliveryHistory } from '../api/profile';
import { callProfileApi, ProfileApiError } from '../api/transport';
import { useShipmentHistory, type ShipmentHistoryIdentity } from '../hooks/useShipmentHistory';
import { currentDmxGuestSubject, subscribeDmxGuestSession, ensureDmxGuestSession } from '../lib/dmxGuestSession';
import { dmxStripeMarkerStorage as markerStorage } from '../lib/dmxStripeCheckoutMarkers';
import { cancelStripeCheckoutMarker, completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted } from '../lib/stripeCheckoutMarkers';
import { consumeStripeCheckoutReturnFromUrl } from '../lib/stripeCheckoutReturn';
import { blockRouteReload } from '../lib/routeLoading';
import { dmxSaleConfigKey } from './dmxSale';
import { dmxSaleConfigQuery } from './useDmxSaleConfig';
import { abortableEthereumOperation } from './operationReconciliation';
import type { ShipmentPageRequest } from '../../shared/shipmentHistory';
import type { DmxVendingReveal } from './DmxVendingPreview';
import { dmxAssignmentFingerprint, useDmxShipmentDisputes } from './useDmxShipmentDisputes';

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

function withoutProvisionalCards(order: DmxStripeOrderSummary): DmxStripeOrderSummary {
  const { provisionalCardIds: _provisionalCardIds, ...confirmed } = order;
  return confirmed;
}

function checkoutFailure(order?: DmxStripeOrderSummary) {
  if (order?.state === 'expired') return 'This checkout expired before payment.';
  if (order?.state === 'manual_review' && !order.retrying) return 'Your payment was received. Contact support about this card order.';
}

function mergeOrders(previous: DmxStripeOrderSummary[], next: DmxStripeOrderSummary[] | undefined, requested: readonly string[]) {
  if (!next) return previous;
  const orders = new Map(previous.map(order => [order.sessionId, order]));
  const returned = new Set(next.map(order => order.sessionId));
  for (const sessionId of requested) {
    if (!returned.has(sessionId)) orders.delete(sessionId);
  }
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
  const network = dmxStripeNetwork(chainId);
  const dropId = network.dropId;
  const unitAmountCents = config?.stripeCheckout?.unitAmountCents ?? network.unitAmountCentsDefault;
  const historyRuntime = useMemo(() => ({
    loadPage: (identity: ShipmentHistoryIdentity, page: ShipmentPageRequest) => getDmxStripeDeliveryHistory(page, chainId, identity.authSubject),
  }), [chainId]);
  const authSubject = useSyncExternalStore(subscribeSubject, currentDmxGuestSubject, () => null);
  const recoveryStartedAt = useMemo(() => Date.now(), [chainId, authSubject]);
  const [markers, setMarkers] = useState(() => loadStripeCheckoutMarkers(markerStorage));
  const [checkoutReturn, setCheckoutReturn] = useState<{ chainId: DmxSaleChainId; sessionId: string; receivedAt: number } | null>(null);
  const [cancelledOperation, setCancelledOperation] = useState<string | null>(null);
  const [observed, setObserved] = useState<{ chainId: DmxSaleChainId; authSubject: string | null; orders: DmxStripeOrderSummary[]; requested: string[]; updatedAt: number }>({ chainId, authSubject: null, orders: [], requested: [], updatedAt: 0 });
  const sameBuyer = observed.chainId === chainId && observed.authSubject === authSubject;
  const knownOrders = sameBuyer ? observed.orders : [];
  const returnSession = checkoutReturn?.chainId === chainId ? checkoutReturn.sessionId : undefined;
  const [dismissedReveal, setDismissedReveal] = useState<string>();
  const revealSession = returnSession !== dismissedReveal ? returnSession : undefined;
  const dismissReveal = useCallback(() => setDismissedReveal(returnSession), [returnSession]);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const operation = useRef<StripeCheckoutOperationState | null>(null);
  const checkoutScope = useRef({ chainId, active: true });
  useLayoutEffect(() => {
    const scope = { chainId, active: true };
    checkoutScope.current = scope;
    busyRef.current = false;
    operation.current = null;
    setBusy(false);
    return () => { scope.active = false; };
  }, [chainId]);
  const [sessionError, setSessionError] = useState<Error | null>();
  useEffect(() => {
    let cancelled = false;
    setSessionError(undefined);
    void ensureDmxGuestSession().then(() => { if (!cancelled) setSessionError(null); }, error => {
      if (!cancelled) setSessionError(error instanceof Error ? error : new Error('Could not load your card order session.'));
    });
    return () => { cancelled = true; };
  }, [chainId]);
  useLayoutEffect(() => {
    const operationId = new URL(window.location.href).searchParams.get('dmx_checkout');
    const result = consumeStripeCheckoutReturnFromUrl();
    if (!result) return;
    if (operationId !== null) {
      const url = new URL(window.location.href);
      url.searchParams.delete('dmx_checkout');
      window.history.replaceState(window.history.state, '', `${url.pathname}${url.search}${url.hash}`);
    }
    if (result.status === 'success' && isDmxStripeSessionId(result.sessionId, chainId)) setCheckoutReturn({ chainId, sessionId: result.sessionId, receivedAt: Date.now() });
    if (result.status === 'cancel' && operationId) setCancelledOperation(operationId);
  }, [chainId]);
  useEffect(() => {
    if (!returnSession || !authSubject) return;
    const result = completeStripeCheckoutMarker({ sessionId: returnSession, authSubject, completedAt: Date.now() }, markerStorage);
    if (result.completed) setMarkers(result.markers);
  }, [returnSession, authSubject]);
  useEffect(() => {
    if (!cancelledOperation || !authSubject || !markers.some(marker => marker.operationId === cancelledOperation &&
      marker.authSubject === authSubject && marker.dropId === dropId && isDmxStripeSessionId(marker.sessionId, chainId) && !marker.cancelledAt)) return;
    const result = cancelStripeCheckoutMarker({ operationId: cancelledOperation, authSubject, dropId }, markerStorage);
    if (result.cancelled) setMarkers(result.markers);
  }, [cancelledOperation, authSubject, markers, dropId, chainId]);
  useEffect(() => {
    const refresh = () => setMarkers(loadStripeCheckoutMarkers(markerStorage));
    window.addEventListener('focus', refresh);
    window.addEventListener('storage', refresh);
    return () => { window.removeEventListener('focus', refresh); window.removeEventListener('storage', refresh); };
  }, []);
  const buyerMarkers = useMemo(() => markers.filter(marker =>
    marker.authSubject === authSubject && marker.dropId === dropId && isDmxStripeSessionId(marker.sessionId, chainId)), [markers, authSubject, dropId, chainId]);
  const markersBySession = useMemo(() => new Map(buyerMarkers.map(marker => [marker.sessionId, marker])), [buyerMarkers]);
  const selection = useMemo(() => {
    const states = new Map(knownOrders.map(order => [order.sessionId, order.state]));
    const priority = (sessionId: string) => {
      const state = states.get(sessionId);
      if (state === 'allocating' || state === 'manual_review') return 0;
      return state === 'ready_to_ship' || state === 'expired' || markersBySession.get(sessionId)?.cancelledAt ? 2 : 1;
    };
    return [...new Set([...(returnSession ? [returnSession] : []),
      ...buyerMarkers.map(marker => marker.sessionId).sort((left, right) => priority(left) - priority(right)),
    ])].slice(0, 20).sort().join(',');
  }, [buyerMarkers, markersBySession, knownOrders, returnSession]);
  const sessions = useMemo(() => selection ? selection.split(',') : [], [selection]);
  const latestOrderData = (data: DmxStripeOrderSummary[] | undefined, updatedAt: number, fetchedAfterMount = false) =>
    observed.chainId !== chainId || observed.authSubject !== authSubject || updatedAt > observed.updatedAt ||
      updatedAt === observed.updatedAt && fetchedAfterMount ? data : undefined;
  const query = useQuery({
    queryKey: ['dmx-stripe-orders', chainId, authSubject, sessions],
    enabled: Boolean(authSubject) && sessions.length > 0,
    queryFn: async () => {
      const result = parseDmxStripeOrders(await callProfileApi(DMX_STRIPE_ORDERS_PATH, { sessionIds: sessions,
        ...(chainId === 1 ? { chainId } : {}) }, undefined,
      { dmxGuestIdentity: true, credentialSubjectHeader: DMX_CHECKOUT_GUEST_HEADER, expectedAuthSubject: authSubject }), chainId);
      if (currentDmxGuestSubject() !== authSubject) throw new Error('Your checkout session changed.');
      return result;
    },
    refetchInterval: query => {
      const bySession = new Map(mergeOrders(knownOrders.filter(order => sessions.includes(order.sessionId)),
        latestOrderData(query.state.data, query.state.dataUpdatedAt), sessions).map(order => [order.sessionId, order]));
      const now = Date.now();
      let interval: number | false = false;
      for (const sessionId of sessions) {
        const order = bySession.get(sessionId);
        if (order?.state === 'ready_to_ship' || order?.state === 'expired') continue;
        if (order?.state === 'allocating' || order?.retrying) return 10_000;
        const marker = markersBySession.get(sessionId);
        if (marker?.cancelledAt && order?.state !== 'manual_review') continue;
        const startedAt = sessionId === returnSession ? checkoutReturn!.receivedAt : marker?.completedAt ?? marker?.createdAt ?? 0;
        if (order?.state !== 'manual_review' &&
          (order && sessionId === revealSession || now < startedAt + PAYMENT_POLL_WINDOW_MS)) return 10_000;
        if (now < Math.max(recoveryStartedAt, startedAt) + PAYMENT_RECOVERY_WINDOW_MS) interval = 60_000;
      }
      return interval;
    },
    retry: 1,
  });
  const latestData = latestOrderData(query.data, query.dataUpdatedAt, query.isFetchedAfterMount && query.isSuccess);
  useEffect(() => {
    if (!latestData) return;
    setObserved(previous => previous.chainId === chainId && previous.authSubject === authSubject && previous.updatedAt > query.dataUpdatedAt ? previous : {
      chainId, authSubject, requested: sessions, updatedAt: query.dataUpdatedAt,
      orders: mergeOrders(previous.chainId === chainId && previous.authSubject === authSubject ? previous.orders : [], latestData, sessions),
    });
  }, [latestData, query.dataUpdatedAt, authSubject, chainId, sessions]);
  const freshLookup = query.isSuccess && query.isFetchedAfterMount &&
    (latestData !== undefined || sameBuyer && observed.requested === sessions);
  const orderUpdates = useMemo(() => mergeOrders(knownOrders, latestData, sessions)
    .map(order => order.provisionalCardIds && (!freshLookup || !sessions.includes(order.sessionId)) ? withoutProvisionalCards(order) : order),
  [knownOrders, latestData, sessions, freshLookup]);
  const orders = useMemo(() => orderUpdates.filter(order => order.state !== 'expired' &&
    !(order.state === 'awaiting_payment' && markersBySession.get(order.sessionId)?.cancelledAt)), [orderUpdates, markersBySession]);
  const readyKey = orders.filter(order => order.state === 'ready_to_ship').map(order => order.sessionId).join(',');
  const historyKey = useMemo(() => ['dmx-stripe-shipments', chainId, authSubject] as const, [authSubject, chainId]);
  const historyPage = useQuery({
    queryKey: historyKey,
    enabled: Boolean(authSubject),
    queryFn: async () => {
      const page = await getDmxStripeDeliveryHistory({ limit: 50 }, chainId, authSubject);
      if (currentDmxGuestSubject() !== authSubject) throw new Error('Your checkout session changed.');
      return page;
    },
    refetchInterval: 60_000,
    retry: 1,
  });
  useEffect(() => {
    if (!readyKey) return;
    void client.invalidateQueries({ queryKey: historyKey });
    void client.invalidateQueries({ queryKey: dmxSaleConfigKey(chainId) });
  }, [client, readyKey, historyKey, chainId]);
  const identity = useMemo(() => authSubject
    ? { authSubject, sessionWallet: null, scope: 'anonymous' as const, owner: authSubject } : null, [authSubject]);
  const history = useShipmentHistory({ identity, initialPage: historyPage.data, revision: historyPage.dataUpdatedAt, namespace: chainId === 1 ? 'dmx-mainnet' : 'dmx' }, historyRuntime);
  const checkedSessions = latestData ? sessions : sameBuyer ? observed.requested : undefined;
  const checkedAt = latestData ? query.dataUpdatedAt : observed.updatedAt;
  const returnedOrder = orderUpdates.find(order => order.sessionId === returnSession);
  const omittedReturn = returnSession && !returnedOrder && checkedSessions?.includes(returnSession);
  const seenShipments = useRef(new Set<string>());
  const missingShipment = omittedReturn && historyPage.isFetchedAfterMount && historyPage.isSuccess &&
    history.orders.find(shipment => shipment.dropId === dropId && shipment.stripeCheckoutSessionId === returnSession);
  const shipmentEvidence = missingShipment && JSON.stringify([chainId, authSubject, returnSession, missingShipment.deliveryId,
    missingShipment.items.map(item => item.refId)]);
  const refetchOrders = query.refetch;
  useEffect(() => {
    if (!shipmentEvidence || seenShipments.current.has(shipmentEvidence)) return;
    seenShipments.current.add(shipmentEvidence);
    void refetchOrders({cancelRefetch: false});
  }, [shipmentEvidence, refetchOrders]);
  const { disputed: rejectedHistory, save: saveDisputes } = useDmxShipmentDisputes(chainId, authSubject);
  const { deliveries, ambiguous, rejected } = useMemo(() => {
    let rejected = rejectedHistory;
    if (freshLookup && rejected.size) for (const order of query.data ?? []) {
      const cardIds = order.delivery?.items.map(item => item.refId) ?? order.provisionalCardIds;
      const key = cardIds && dmxAssignmentFingerprint(order.sessionId, cardIds);
      if (key && rejected.has(key)) {
        rejected = new Set(rejected);
        rejected.delete(key);
      }
    }
    const bySession = new Map(orderUpdates.map(order => {
      const ids = order.delivery?.items.map(item => item.refId) ?? order.provisionalCardIds;
      const key = ids && dmxAssignmentFingerprint(order.sessionId, ids);
      return [order.sessionId, {order, key}] as const;
    }));
    const rows = new Map([...bySession.values()].flatMap(({order, key}) => order.delivery && !checkoutFailure(order) && !(key && rejected.has(key))
      ? [[order.delivery.deliveryId, order.delivery] as const] : []));
    const firstShipment = new Map<string, typeof history.orders[number]>();
    const ambiguous = new Set<string>();
    for (const shipment of history.orders) {
      if (shipment.dropId !== dropId) continue;
      const sessionId = shipment.stripeCheckoutSessionId;
      const known = sessionId ? bySession.get(sessionId) : undefined;
      const checkout = known?.order;
      const existing = rows.get(shipment.deliveryId);
      if (existing && existing.stripeCheckoutSessionId !== sessionId) continue;
      if (checkoutFailure(checkout) || (sessionId === returnSession && omittedReturn)) continue;
      if (checkout?.state === 'awaiting_payment' && (sessionId === revealSession ||
        checkedSessions?.includes(checkout.sessionId) && historyPage.dataUpdatedAt <= checkedAt)) continue;
      const ids = shipment.items.map(item => item.refId);
      const key = sessionId && (known?.key || rejected.size) ? dmxAssignmentFingerprint(sessionId, ids) : undefined;
      if (key && known?.key && key !== known.key && !rejected.has(key)) rejected = new Set(rejected).add(key);
      if (checkout?.delivery) {
        if (rows.has(shipment.deliveryId) && shipment.deliveryId === checkout.delivery.deliveryId &&
          (shipment.fulfillmentUpdatedAt ?? 0) >= (checkout.delivery.fulfillmentUpdatedAt ?? 0)) {
          rows.set(shipment.deliveryId, { ...shipment, items: checkout.delivery.items });
        }
        continue;
      }
      if (sessionId) {
        const first = firstShipment.get(sessionId);
        if (first) {
          if (first.items.length !== shipment.items.length || first.items.some((item, index) =>
            item.kind !== shipment.items[index].kind || item.refId !== shipment.items[index].refId)) {
            rows.delete(first.deliveryId);
            ambiguous.add(sessionId);
          }
          continue;
        }
        firstShipment.set(sessionId, shipment);
        if (key && rejected.has(key)) continue;
      }
      const quantity = checkout?.quantity ?? (sessionId ? markersBySession.get(sessionId)?.quantity : undefined);
      if ((revealSession && sessionId === revealSession && !quantity) || (quantity && quantity !== shipment.items.length)) continue;
      if (!shipment.items.every(item => item.kind === 'dude' && isTarotTokenId(item.refId)) || new Set(ids).size !== ids.length) continue;
      rows.set(shipment.deliveryId, shipment);
    }
    return { deliveries: [...rows.values()], ambiguous, rejected };
  }, [history.orders, historyPage.dataUpdatedAt, orderUpdates, markersBySession, dropId, revealSession,
    returnSession, omittedReturn, checkedAt, checkedSessions, rejectedHistory, freshLookup, query.data]);
  useLayoutEffect(() => saveDisputes(rejected), [rejected, saveDisputes]);
  function refresh() {
    setSessionError(undefined);
    void ensureDmxGuestSession().then(session => {
      setSessionError(null);
      if (session.subject !== authSubject) return;
      void query.refetch({cancelRefetch: false});
      void historyPage.refetch({cancelRefetch: false});
    }, error => setSessionError(error instanceof Error ? error : new Error('Could not load your card order session.')));
  }

  let reveal: DmxVendingReveal | null = null;
  if (revealSession) {
    const marker = markersBySession.get(revealSession);
    const order = returnedOrder;
    const delivery = deliveries.find(delivery => delivery.stripeCheckoutSessionId === revealSession);
    const quantity = order?.quantity ?? marker?.quantity;
    if (quantity && quantity <= DMX_SALE_MAX_QUANTITY) {
      const terminalError = checkoutFailure(order);
      const error = terminalError ?? (ambiguous.has(revealSession) || !order && (omittedReturn || sessionError || query.isError)
        ? 'Order status is unavailable. Please try again.' : undefined);
      const cardIds = delivery?.items.map(item => item.refId) ?? (error ? [] : order?.provisionalCardIds ?? []);
      const assignmentUncertain = !cardIds.length && !error && (query.isError || order?.state === 'allocating' ||
        order?.state === 'unavailable' || order?.retrying === true);
      reveal = { key: revealSession, quantity, cardIds, assignmentUncertain,
        error: delivery ? undefined : error,
        retryOrder: !terminalError && !cardIds.length && (error || query.isError) ? refresh : undefined };
    }
  }
  const resolvingReturn = Boolean(revealSession && (sessionError === undefined ||
    !sessionError && authSubject && !freshLookup && (query.isPending || query.isFetching || query.isPaused)));
  const start = useCallback(async (quantity: number, quote?: { config?: DmxSaleConfig; unitAmountCents: number }) => {
    if (resolvingReturn || busyRef.current || unitAmountCents === undefined) return;
    const expectedUnitAmountCents = quote?.unitAmountCents ?? unitAmountCents;
    const expectedConfig = quote ? quote.config : config;
    dismissReveal();
    const scope = checkoutScope.current;
    busyRef.current = true;
    setBusy(true);
    let stopWatchingSale: (() => void) | undefined;
    const releaseReload = blockRouteReload();
    try {
      const latest = await checkSale(client, chainId);
      if (!scope.active || checkoutScope.current !== scope) return;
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
      let invalidQuote = quoteError(latest, expectedConfig);
      if (invalidQuote) throw new Error(invalidQuote);
      if (chainId === 1) {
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
      }
      const request = { dropId, quantity, returnUrl: `${window.location.origin}/${dropId}`, expectedUnitAmountCents };
      const selected = stripeCheckoutOperationState(operation.current, request, authSubject);
      operation.current = selected;
      const returnUrl = new URL(request.returnUrl);
      returnUrl.searchParams.set('dmx_checkout', selected.operationId);
      const checkout = await createStripeCheckoutSession({ ...request, returnUrl: returnUrl.toString() }, selected.operationId, subject => {
        if (!scope.active || authSubject && authSubject !== subject) throw new Error('Your checkout session changed. Choose Checkout again.');
        if (invalidQuote) throw new Error(invalidQuote);
        if (operation.current?.operationId === selected.operationId) operation.current = stripeCheckoutOperationWithCredential(operation.current, subject);
      });
      if (checkout.livemode !== network.livemode || !isDmxStripeSessionId(checkout.id, chainId)) {
        throw new Error('This checkout returned an unexpected payment mode.');
      }
      const saved = rememberStripeCheckoutStarted({ sessionId: checkout.id, dropId,
        authSubject: checkout.authSubject, createdAt: Date.now(), quantity, operationId: selected.operationId }, markerStorage);
      if (scope.active && checkoutScope.current === scope) {
        setMarkers(saved);
        operation.current = null;
        if (currentDmxGuestSubject() !== checkout.authSubject) throw new Error('Your checkout session changed. Choose Checkout again.');
        if (invalidQuote) throw new Error(invalidQuote);
        window.location.assign(checkout.url);
      }
    } catch (error) {
      if (scope.active && checkoutScope.current === scope) {
        operation.current = stripeCheckoutOperationAfterFailure(operation.current, error);
        if (error instanceof ProfileApiError && error.message === DMX_STRIPE_PRICE_CHANGED) {
          void client.invalidateQueries({ queryKey: dmxSaleConfigKey(chainId) });
        }
        showToast(error instanceof Error ? error.message : 'Could not open card checkout.');
      }
    } finally {
      releaseReload();
      stopWatchingSale?.();
      if (scope.active && checkoutScope.current === scope) { busyRef.current = false; setBusy(false); }
    }
  }, [authSubject, client, config, showToast, chainId, dropId, network.livemode, unitAmountCents, resolvingReturn, dismissReveal]);
  const hasSavedOrders = orders.length > 0 || sessions.some(sessionId =>
    !markersBySession.get(sessionId)?.cancelledAt && !knownOrders.some(order => order.sessionId === sessionId && order.state === 'expired'));
  const missingOrder = Boolean(omittedReturn || ambiguous.size || hasSavedOrders && !orders.length && !deliveries.length);
  const visibleOrders = ambiguous.size ? orders.map(order => ambiguous.has(order.sessionId) ? withoutProvisionalCards(order) : order) : orders;
  return { busy, start, unitAmountCents, orders: visibleOrders, deliveries, history, reveal, dismissReveal, resolvingReturn, missingOrder,
    hasSavedOrders, loading: query.isFetching || (resolvingReturn && !query.isPaused), error: sessionError || query.error || historyPage.error,
    refresh };
}
