import assert from 'node:assert/strict';
import test, { after, afterEach, mock, type TestContext } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { environmentManager, onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DMX_MAINNET_COLLECTION, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../../../shared/ethereum/dmxSale.ts';
import { DMX_CHECKOUT_GUEST_HEADER, DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID, DMX_STRIPE_PRICE_CHANGED, DMX_STRIPE_QUOTE_HEADER } from '../../../shared/ethereum/dmxStripe.ts';
import { STRIPE_CHECKOUT_OPERATION_HEADER } from '../../../shared/contracts.ts';
import type { DmxOrderDispute, DmxShipment } from '../../../shared/ethereum/dmxShipment.ts';
import type { EthereumWallet } from '../../../src/ethereum/useEthereumWallet.ts';
import { dmxControllerScope, saveDmxPurchase } from '../../../src/ethereum/dmxSale.ts';
import { anonymousSessionTestHooks, currentAnonymousSubject, ensureAnonymousSession } from '../../../src/lib/anonymousSession.ts';
import { dmxGuestSessionTestHooks, currentDmxGuestSubject, ensureDmxGuestSession } from '../../../src/lib/dmxGuestSession.ts';
import { logoutSolanaSessions } from '../../../src/lib/logoutSolanaSessions.ts';
import { scheduleRouteReload } from '../../../src/lib/routeLoading.ts';
import { clearStaffWalletSession, saveStaffWalletSession } from '../../../src/lib/staffWalletSession.ts';
import { completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted, saveStripeCheckoutMarkers } from '../../../src/lib/stripeCheckoutMarkers.ts';
import { dmxStripeMarkerStorage as markerStorage } from '../../../src/lib/dmxStripeCheckoutMarkers.ts';
import { createBrowserLockManager } from '../../helpers/browserLocks.ts';
import { mintAvailabilityText, setupFrontendDom } from '../../helpers/frontendDom.ts';

const { dom, captureNavigation } = setupFrontendDom();
Object.defineProperty(navigator, 'locks', {configurable: true, value: createBrowserLockManager()});
const { act, cleanup, fireEvent, render, renderHook, waitFor, within } = await import('@testing-library/react');
const { default: DmxSalePage, SalePageWithFeedback, visibleToast, watchToastTimer } = await import('../../helpers/dmxSalePage.tsx');
const { useDmxStripeCheckout } = await import('../../../src/ethereum/useDmxStripeCheckout.ts');
const { createStripeCheckoutSession } = await import('../../../src/api/commerce.ts');

const SUBJECT = 'anon:123e4567-e89b-42d3-a456-426614174000';
const OTHER_SUBJECT = 'anon:123e4567-e89b-42d3-a456-426614174001';
const SESSION = 'cs_test_dmx_frontend';
const CHECKOUT_URL = 'https://checkout.stripe.com/c/pay/cs_test_dmx_frontend';
const ROUTE = `/${DMX_STRIPE_DROP_ID}`;
const CONFIG_PATH = '/ethereum/dmx-sale/config';
const ORDER_PATH = '/api/checkout/dmx/orders';
const HISTORY_PATH = '/api/checkout/dmx/history';
const config: DmxSaleConfig = {chainId: 11155111, collectionAddress: `0x${'11'.repeat(20)}`,
  controllerAddress: `0x${'22'.repeat(20)}`, priceWei: DMX_SALE_PRICE_WEI, maxQuantity: 15,
  remaining: 499, saleOpen: true, stripeCheckout: {enabled: true, unitAmountCents: 125}};
const clients = new Set<QueryClient>();
const redirects: string[] = [];

afterEach(async () => {
  cleanup();
  window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', {persisted: true}));
  for (const client of clients) client.clear();
  clients.clear();
  await clearStaffWalletSession();
  dom.window.localStorage.clear();
  dom.window.sessionStorage.clear();
  anonymousSessionTestHooks.resetValidation();
  dmxGuestSessionTestHooks.resetValidation();
  dom.reconfigure({url: `https://mons.shop${ROUTE}`});
  redirects.length = 0;
  Object.defineProperty(globalThis, 'window', {configurable: true, value: dom.window});
  mock.restoreAll();
});
after(() => dom.window.close());

function seedSession(subject = SUBJECT) {
  dom.window.localStorage.setItem(anonymousSessionTestHooks.storageKey, JSON.stringify({subject,
    refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000}));
  anonymousSessionTestHooks.resetValidation();
  dom.window.localStorage.setItem(dmxGuestSessionTestHooks.storageKey, JSON.stringify({subject,
    refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000}));
  dmxGuestSessionTestHooks.resetValidation();
}

function seedMarker(sessionId = SESSION, authSubject = SUBJECT, extra: { createdAt?: number; operationId?: string; dropId?: string } = {}) {
  rememberStripeCheckoutStarted({sessionId, authSubject, dropId: DMX_STRIPE_DROP_ID, quantity: 2,
    createdAt: Date.now(), ...extra}, markerStorage);
}

async function waitForOrderState(client: QueryClient, state: string, sessionId = SESSION) {
  await waitFor(() => {
    const orders = client.getQueryCache().findAll({queryKey: ['dmx-stripe-orders'], type: 'active'})
      .flatMap(query => query.state.data as Array<{sessionId: string; state: string}> ?? []);
    assert.equal(orders.find(order => order.sessionId === sessionId)?.state, state);
  });
}

function mountCheckout(client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})) {
  clients.add(client);
  const {result, unmount} = renderHook(() => useDmxStripeCheckout(11155111, config, () => {}), {
    wrapper: ({children}: {children: ReactNode}) => createElement(QueryClientProvider, {client}, children),
  });
  return {result, client, unmount, refresh: (key: string) => act(async () => { await client.invalidateQueries({queryKey: [key]}); })};
}

function orderPollDelay(client: QueryClient) {
  const query = client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false, type: 'active'})!;
  return (query.options as {refetchInterval: (query: unknown) => number | false}).refetchInterval(query);
}

function accelerateRecoveryPolling(t: TestContext) {
  const wasServer = environmentManager.isServer();
  environmentManager.setIsServer(() => false);
  t.after(() => environmentManager.setIsServer(() => wasServer));
  const setInterval = globalThis.setInterval;
  mock.method(globalThis, 'setInterval', (...[callback, delay, ...args]: Parameters<typeof setInterval>) =>
    setInterval(callback, delay === 60_000 ? 25 : delay, ...args));
}

function delivery(overrides: Partial<DmxShipment> = {}): DmxShipment {
  return {dropId: DMX_STRIPE_DROP_ID, deliveryId: 42, stripeCheckoutSessionId: SESSION,
    status: 'ready_to_ship', fulfillmentStatus: 'Preparing', createdAt: Date.now(),
    items: [{kind: 'dude', refId: 777}, {kind: 'dude', refId: 2}], ...overrides};
}

function fixture(walletOverrides: Partial<EthereumWallet> = {}) {
  dom.reconfigure({url: `https://mons.shop${ROUTE}`});
  captureNavigation(redirects);
  const requests: Array<{path: string; body: Record<string, unknown>; headers: Headers; credentials?: RequestCredentials}> = [];
  const state = {config: {...config}, configWait: null as Promise<void> | null, mainnetConfigWait: null as Promise<void> | null, mainnetConfig: {...config, chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION,
    priceWei: '130000000000000000', saleOpen: false, storefrontVisible: true, stripeCheckout: {enabled: false, unitAmountCents: 19900}} as DmxSaleConfig, subject: SUBJECT, orders: [] as unknown[], history: [] as DmxShipment[],
    disputes: [] as DmxOrderDispute[], guestWait: null as Promise<void> | null,
    checkout: {id: SESSION, url: CHECKOUT_URL, livemode: false}, checkoutWait: null as Promise<void> | null,
    checkoutError: null as Error | null};
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), dom.window.location.origin).pathname;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    requests.push({path, body, headers: new Headers(init?.headers), credentials: init?.credentials});
    if (path === '/ethereum/dmx-sale/inventory' && walletOverrides.address) {
      return Response.json({items: [], nextCursor: null, observedBlock: 30});
    }
    if (path === CONFIG_PATH) {
      if (state.configWait) await state.configWait;
      return Response.json(state.config);
    }
    if (path === '/ethereum/dmx-sale/mainnet/config') {
      if (state.mainnetConfigWait) await state.mainnetConfigWait;
      return Response.json(state.mainnetConfig);
    }
    if (path === '/api/auth/anonymous/session' || path === '/api/auth/dmx/session') {
      if (path === '/api/auth/dmx/session' && state.guestWait) await state.guestWait;
      return Response.json({subject: state.subject, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});
    }
    if (path === '/api/checkout/session') {
      await state.checkoutWait;
      if (state.checkoutError) throw state.checkoutError;
      return Response.json(state.checkout);
    }
    if (path === ORDER_PATH) return Response.json({orders: state.orders.filter(order =>
      (body.sessionIds as string[]).includes((order as {sessionId: string}).sessionId))});
    if (path === HISTORY_PATH) return Response.json({orders: state.history, nextCursor: null,
      ...(state.disputes.length ? {disputes: state.disputes} : {})});
    assert.fail(`Unexpected request: ${path}`);
  });
  const connections = mock.fn();
  const wallet: EthereumWallet = {address: null, provider: null, ready: true, status: 'disconnected',
    providerAvailability: 'unavailable', wallets: [], error: null, connect: connections,
    chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {}, ...walletOverrides};
  const inventory = {inventoryItems: [], selected: new Set<string>(), toggleSelected() {}, pendingRevealIds: new Set<string>(),
    canOpenBoxesForDropId: () => false, onReveal() {}, revealLoading: null, revealDisabled: false,
    inventoryEmptyStateVisibility: 'visible' as const};
  const toasts: string[] = [];
  const mount = (initialChainId: DmxSaleConfig['chainId'] = 11155111) => {
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
    clients.add(client);
    const page = (chainId: DmxSaleConfig['chainId']) => createElement(QueryClientProvider, {client}, createElement(DmxSalePage, {
      key: chainId, chainId, wallet, inventory, header: null, blocked: false, suspended: false, showToast: message => toasts.push(message),
    }));
    const view = render(page(initialChainId));
    return {view, client, changeChain: (chainId: DmxSaleConfig['chainId']) => {
      dom.reconfigure({url: `https://mons.shop/${chainId === 11155111 ? DMX_STRIPE_DROP_ID : 'divination_machina_x'}`});
      view.rerender(page(chainId));
    }};
  };
  return {requests, state, connections, toasts, mount, wallet, inventory};
}

for (const outcome of ['open', 'price changed', 'low stock', 'sold out', 'paused', 'checkout disabled'] as const) {
  test(`a first-paint checkout click checks the Sepolia sale when it is ${outcome}`, async () => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    f.state.configWait = gate.promise;
    f.state.config = {...config, remaining: outcome === 'low stock' ? 1 : outcome === 'sold out' ? 0 : 15, saleOpen: outcome !== 'paused',
      stripeCheckout: {enabled: outcome !== 'checkout disabled', unitAmountCents: outcome === 'price changed' ? 125 : 100}};
    const {view} = f.mount();
    const slider = view.getByRole('slider');
    const checkout = view.getByRole('button', {name: /Checkout/});
    assert.equal(checkout.hasAttribute('disabled'), false);
    assert.equal(view.getByRole('button', {name: /^Mint/}).hasAttribute('disabled'), false);
    fireEvent.change(slider, {target: {value: '3'}});
    assert.match(checkout.textContent || '', /\$3\.00/);
    fireEvent.click(checkout);
    assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
    await act(async () => gate.resolve());
    if (outcome === 'open') {
      await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
      assert.equal(f.requests.find(request => request.path === '/api/checkout/session')?.body.quantity, 3);
    } else {
      await waitFor(() => assert.ok(f.toasts.some(message => /price changed|quantity is no longer|unavailable/.test(message))));
      assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
      assert.equal(view.getByRole('slider'), slider);
      assert.ok(view.getByRole('button', {name: /Checkout/}) === checkout);
      assert.equal(checkout.hasAttribute('disabled'), ['paused', 'sold out', 'checkout disabled'].includes(outcome));
      if (outcome === 'paused' || outcome === 'sold out') assert.ok(!view.getByRole('button', {name: 'Connect wallet'}).hasAttribute('disabled'));
    }
  });
}

for (const source of ['browser', 'query manager'] as const) test(`offline Sepolia checkout fails before verifying the quote (${source})`, async t => {
  const f = fixture();
  const {view, client} = f.mount();
  const checkout = await view.findByRole('button', {name: /Checkout.*\$1\.25/});
  const reads = f.requests.filter(request => request.path === CONFIG_PATH).length;
  const online = source === 'browser' ? t.mock.getter(navigator, 'onLine', () => false) : undefined;
  try {
    if (!online) await act(async () => onlineManager.setOnline(false));
    fireEvent.click(checkout);
    await waitFor(() => assert.ok(f.toasts.some(message => message.includes('offline'))));
    assert.equal(checkout.hasAttribute('disabled'), false);
    assert.equal(view.getByRole('button', {name: /^Mint/}).hasAttribute('disabled'), false);
    assert.equal(f.requests.filter(request => request.path === CONFIG_PATH).length, reads);
  } finally {
    online?.mock.restore();
    await act(async () => onlineManager.setOnline(true));
  }
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  assert.deepEqual(redirects, []);
  fireEvent.click(checkout);
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
});

test('going offline abandons checkout without cancelling the shared first sale read', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.state.configWait = gate.promise;
  f.state.config.stripeCheckout = {enabled: true, unitAmountCents: 100};
  const {view, client} = f.mount();
  const checkout = view.getByRole('button', {name: /Checkout/});
  fireEvent.click(checkout);
  try {
    await waitFor(() => assert.equal(f.requests.filter(request => request.path === CONFIG_PATH).length, 1));
    await act(async () => onlineManager.setOnline(false));
    await waitFor(() => assert.ok(f.toasts.some(message => message.includes('offline'))));
    assert.equal(checkout.hasAttribute('disabled'), false);
    await act(async () => gate.resolve());
    assert.deepEqual(client.getQueryData(['dmx-sale', 'config', 11155111]), f.state.config);
  } finally {
    gate.resolve();
    await act(async () => onlineManager.setOnline(true));
  }
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  assert.deepEqual(redirects, []);
  fireEvent.click(checkout);
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
});

for (const staff of [false, true]) test(`card checkout uses anonymous Stripe protocol without an Ethereum wallet${staff ? ', even with a staff session' : ''}`, async () => {
  const f = fixture();
  if (staff) await saveStaffWalletSession({wallet: 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz',
    token: `mons_staff_v1.123e4567-e89b-42d3-a456-426614174000.${'A'.repeat(43)}`,
    refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});
  const {view} = f.mount();
  fireEvent.change(await view.findByRole('slider'), {target: {value: '3'}});
  const checkout = await view.findByRole('button', {name: /Checkout/});
  assert.match(checkout.textContent || '', /\$3\.75/);
  assert.equal(checkout.hasAttribute('disabled'), false);
  fireEvent.click(checkout);
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
  const calls = f.requests.filter(request => request.path === '/api/checkout/session');
  assert.equal(calls.length, 1);
  const operationId = calls[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER)!;
  assert.match(operationId, /^[0-9a-f-]{36}$/);
  assert.deepEqual(calls[0].body, {dropId: DMX_STRIPE_DROP_ID, quantity: 3,
    returnUrl: `https://mons.shop${ROUTE}?dmx_checkout=${operationId}`});
  assert.equal(calls[0].headers.get(DMX_STRIPE_QUOTE_HEADER), '125');
  assert.equal(calls[0].headers.get(DMX_CHECKOUT_GUEST_HEADER), SUBJECT);
  assert.equal(calls[0].headers.get('authorization'), null);
  assert.equal(calls[0].headers.get('X-Mons-CSRF'), '1');
  assert.equal(calls[0].credentials, 'same-origin');
  assert.equal(f.connections.mock.callCount(), 0);
  assert.equal(f.requests.some(request => /inventory|tarot|staff\/auth/.test(request.path)), false);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(({sessionId, authSubject, quantity, status}) =>
    ({sessionId, authSubject, quantity, status})), [{sessionId: SESSION, authSubject: SUBJECT, quantity: 3, status: 'started'}]);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].operationId, operationId);
  assert.equal(dom.window.localStorage.getItem('monsStripeCheckoutMarkers:v2'), null);
});

for (const once of [true, false]) test(`DMX preserves earlier checkouts when storage fails ${once ? 'once' : 'throughout checkout'}`, async () => {
  const f = fixture();
  seedSession();
  seedMarker('cs_test_earlier');
  const {result} = mountCheckout();
  const lookups = () => f.requests.filter(request => request.path === ORDER_PATH).at(-1)?.body.sessionIds;
  await waitFor(() => assert.deepEqual(lookups(), ['cs_test_earlier']));
  seedMarker('cs_test_other', OTHER_SUBJECT);
  const get = dom.window.Storage.prototype.getItem;
  let failures = once ? 1 : Infinity;
  const read = mock.method(dom.window.Storage.prototype, 'getItem', function(this: Storage, key: string) {
    if (key.startsWith('dmx:') && failures-- > 0) throw new Error('Storage unavailable');
    return get.call(this, key);
  });
  await act(async () => { await result.current.start(1); });
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  read.mock.restore();
  assert.deepEqual(redirects, [CHECKOUT_URL]);
  assert.equal(result.current.hasSavedOrders, true);
  assert.deepEqual(lookups(), [SESSION, 'cs_test_earlier']);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(m => m.sessionId).sort(),
    [...(once ? [SESSION] : []), 'cs_test_earlier', 'cs_test_other']);
  f.state.orders = [{sessionId: SESSION, quantity: 1, state: 'allocating'}];
  const kept = loadStripeCheckoutMarkers(markerStorage).filter(m => m.sessionId !== 'cs_test_earlier');
  saveStripeCheckoutMarkers(kept, markerStorage);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await waitFor(() => assert.deepEqual(result.current.orders.map(order => order.sessionId), [SESSION]));
  assert.deepEqual(lookups(), [SESSION]);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(m => m.sessionId).sort(), [SESSION, 'cs_test_other']);
  saveStripeCheckoutMarkers([], markerStorage);
  await act(async () => window.dispatchEvent(new dom.window.Event('storage')));
  assert.equal(result.current.hasSavedOrders, false);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
});

test('DMX stays on the shop when both marker stores are full and retries the same checkout', async t => {
  const f = fixture();
  seedSession();
  const {view} = f.mount();
  const checkout = await view.findByRole('button', {name: /Checkout.*\$1\.25/});
  const full = t.mock.method(dom.window.Storage.prototype, 'setItem', () => { throw new DOMException('Full', 'QuotaExceededError'); });
  fireEvent.click(checkout);
  await waitFor(() => assert.ok(f.toasts.length || redirects.length));
  assert.deepEqual(redirects, []);
  assert.ok(f.toasts.includes('Could not save your checkout. Free up browser storage or close other shop tabs, then try again.'));
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  assert.equal(dom.window.sessionStorage.length, 0);
  full.mock.restore();
  fireEvent.click(await view.findByRole('button', {name: /Checkout.*\$1\.25/}));
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
  const ids = f.requests.filter(req => req.path === '/api/checkout/session').map(req => req.headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
  assert.ok(ids[0]);
  assert.deepEqual(ids, [ids[0], ids[0]]);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].operationId, ids[0]);
});

async function startTabCheckout(t: TestContext, method: 'getItem' | 'setItem' = 'setItem') {
  const f = fixture();
  seedSession();
  const first = mountCheckout();
  const blocked = t.mock.method(markerStorage, method, () => { throw new Error('Storage unavailable'); });
  await act(async () => { await first.result.current.start(1); });
  assert.deepEqual(redirects, [CHECKOUT_URL]);
  first.unmount();
  const operationId = f.requests.find(req => req.path === '/api/checkout/session')!.headers.get(STRIPE_CHECKOUT_OPERATION_HEADER);
  assert.ok(operationId);
  return {f, blocked, operationId};
}

for (const method of ['getItem', 'setItem'] as const) test(`DMX preserves the order through Stripe and reload after ${method} fails`, async t => {
  const {f, blocked} = await startTabCheckout(t, method);
  blocked.mock.restore();
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  seedMarker('cs_test_another_guest', OTHER_SUBJECT);
  captureNavigation(redirects);
  f.state.orders = [{sessionId: SESSION, quantity: 1, state: 'allocating'}];
  const returned = mountReturningCheckout();
  await waitForOrderState(returned.client, 'allocating');
  assert.equal(window.location.search, '');
  returned.unmount();
  captureNavigation(redirects);
  const reload = mountCheckout();
  await waitFor(() => assert.equal(reload.client.isFetching(), 0));
  assert.deepEqual(reload.result.current.orders.map(order => order.sessionId), [SESSION]);
  assert.equal(orderPollDelay(reload.client), 10_000);
  const saved = loadStripeCheckoutMarkers(markerStorage);
  assert.equal(saved.find(marker => marker.sessionId === SESSION)?.status, 'completed');
  assert.ok(saved.some(marker => marker.authSubject === OTHER_SUBJECT));
  assert.equal(dom.window.sessionStorage.length, 0);
  assert.equal(f.requests.filter(req => req.path === '/api/checkout/session').length, 1);
});

for (const success of [false, true]) test(`a tab-only DMX ${success ? 'payment' : 'cancellation'} survives reload before shared storage recovers`, async t => {
  const {f, blocked, operationId} = await startTabCheckout(t);
  const search = success ? `stripe_checkout=success&session_id=${SESSION}` : `stripe_checkout=cancel&dmx_checkout=${operationId}`;
  f.state.orders = [{sessionId: SESSION, quantity: 1, state: 'awaiting_payment'}];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?${search}`});
  captureNavigation(redirects);
  const returned = mountCheckout();
  await waitForOrderState(returned.client, 'awaiting_payment');
  assert.equal(window.location.search, '');
  assert.equal(orderPollDelay(returned.client), success ? 10_000 : false);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  returned.unmount();
  captureNavigation(redirects);
  const reload = mountCheckout();
  await waitForOrderState(reload.client, 'awaiting_payment');
  assert.equal(reload.result.current.hasSavedOrders, success);
  assert.equal(orderPollDelay(reload.client), success ? 10_000 : false);
  blocked.mock.restore();
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  const [marker] = loadStripeCheckoutMarkers(markerStorage);
  assert.equal(marker.status, success ? 'completed' : 'started');
  assert.equal(Boolean(marker.cancelledAt), !success);
  assert.equal(dom.window.sessionStorage.length, 0);
});

function blockTabReads(t: TestContext) {
  const get = dom.window.Storage.prototype.getItem;
  return t.mock.method(dom.window.Storage.prototype, 'getItem', function(this: Storage, key: string) {
    if (this === dom.window.sessionStorage) throw new Error('Tab storage unavailable');
    return get.call(this, key);
  });
}

for (const retry of ['focus', 'next start', 'focus after start']) test(`a failed tab read recovers the earlier checkout on ${retry}`, async t => {
  const {f, blocked} = await startTabCheckout(t);
  const read = blockTabReads(t);
  captureNavigation(redirects);
  const next = mountCheckout();
  if (retry !== 'focus after start') read.mock.restore();
  const later = 'cs_test_later';
  f.state.checkout = {id: later, url: `https://checkout.stripe.com/c/pay/${later}`, livemode: false};
  f.state.orders = [SESSION, later].map(sessionId => ({sessionId, quantity: 1, state: 'allocating'}));
  if (retry === 'focus') {
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    await waitForOrderState(next.client, 'allocating');
  }
  await act(async () => { await next.result.current.start(1); });
  if (retry === 'focus after start') {
    assert.deepEqual(redirects, [CHECKOUT_URL]);
    read.mock.restore();
    await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
    await waitForOrderState(next.client, 'allocating');
    await waitForOrderState(next.client, 'allocating', later);
    await act(async () => { await next.result.current.start(1); });
    const requests = f.requests.filter(req => req.path === '/api/checkout/session');
    assert.equal(requests[2].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), requests[1].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
  }
  assert.deepEqual(redirects, [CHECKOUT_URL, f.state.checkout.url]);
  next.unmount();
  blocked.mock.restore();
  captureNavigation(redirects);
  const reload = mountCheckout();
  await waitForOrderState(reload.client, 'allocating', later);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(row => row.sessionId).sort(), [SESSION, later]);
  assert.equal(dom.window.sessionStorage.length, 0);
});

async function unmountDuringCheckout(f: ReturnType<typeof fixture>, first: ReturnType<typeof mountCheckout>) {
  const gate = Promise.withResolvers<void>();
  f.state.checkoutWait = gate.promise;
  let launch!: Promise<void>;
  act(() => { launch = first.result.current.start(1); });
  await waitFor(() => assert.ok(f.requests.some(req => req.path === '/api/checkout/session')));
  first.unmount();
  return () => act(async () => { gate.resolve(); await launch; });
}

test('a late checkout response survives a failed write after its page unmounts', async t => {
  const f = fixture();
  seedSession();
  const finish = await unmountDuringCheckout(f, mountCheckout());
  const next = mountCheckout();
  const blocked = t.mock.method(markerStorage, 'setItem', () => { throw new Error('Storage full'); });
  await finish();
  assert.deepEqual(redirects, []);
  blocked.mock.restore();
  f.state.orders = [{sessionId: SESSION, quantity: 1, state: 'allocating'}];
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await waitForOrderState(next.client, 'allocating');
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].sessionId, SESSION);
});

for (const repriced of [false, true]) test(`double clicks are guarded and an uncertain retry ${repriced ? 'rotates after repricing' : 'keeps the operation ID'}`, async () => {
  const f = fixture();
  let release!: () => void;
  f.state.checkoutWait = new Promise<void>(resolve => { release = resolve; });
  f.state.checkoutError = new TypeError('Connection lost after submission');
  const {view, client} = f.mount();
  const checkout = await view.findByRole('button', {name: /Checkout.*\$1\.25/});
  fireEvent.click(checkout);
  fireEvent.click(checkout);
  await waitFor(() => assert.equal(f.requests.filter(request => request.path === '/api/checkout/session').length, 1));
  assert.ok(view.getByRole('button', {name: /Opening Stripe/}).hasAttribute('disabled'));
  await act(async () => release());
  await waitFor(() => assert.ok(f.toasts.some(message => message.includes('Connection lost'))));
  f.state.checkoutError = null;
  if (repriced) {
    f.state.config.stripeCheckout = {enabled: true, unitAmountCents: 150};
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-sale', 'config']}); });
    await view.findByRole('button', {name: /Checkout.*\$1\.50/});
  }
  fireEvent.click(await view.findByRole('button', {name: /Checkout/}));
  await waitFor(() => assert.equal(redirects.length, 1));
  const calls = f.requests.filter(request => request.path === '/api/checkout/session');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER) === calls[1].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), !repriced);
  assert.equal(calls[0].body.returnUrl === calls[1].body.returnUrl, !repriced);
  assert.deepEqual(calls.map(call => call.headers.get(DMX_STRIPE_QUOTE_HEADER)), ['125', repriced ? '150' : '125']);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1);
});

for (const chainId of [1, 11155111] as const) test(`a price change at checkout creation on ${chainId} updates the buttons and the retry binds the new quote`, async () => {
  const f = chainId === 1 ? mainnetFixture() : fixture();
  const sale = chainId === 1 ? f.state.mainnetConfig : f.state.config;
  const before = chainId === 1 ? 20000 : 125;
  const after = chainId === 1 ? 19900 : 150;
  sale.stripeCheckout = {enabled: true, unitAmountCents: before};
  const fetch = globalThis.fetch;
  const attempts: Headers[] = [];
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), dom.window.location.origin).pathname === '/api/checkout/session') {
      attempts.push(new Headers(init?.headers));
      if (attempts.length === 1) {
        sale.stripeCheckout = {enabled: true, unitAmountCents: after};
        return Response.json({ok: false, error: {code: 'failed-precondition', message: DMX_STRIPE_PRICE_CHANGED}}, {status: 409});
      }
    }
    return fetch(input, init);
  });
  const {view} = f.mount(chainId);
  fireEvent.click(await view.findByRole('button', {name: chainId === 1 ? /Checkout.*\$200/ : /Checkout.*\$1\.25/}));
  await waitFor(() => assert.ok(f.toasts.includes(DMX_STRIPE_PRICE_CHANGED)));
  const next = await view.findByRole('button', {name: chainId === 1 ? /Checkout.*\$199/ : /Checkout.*\$1\.50/});
  assert.deepEqual(redirects, []);
  assert.equal(attempts.length, 1);
  fireEvent.click(next);
  await waitFor(() => assert.equal(redirects.length, 1));
  assert.deepEqual(attempts.map(headers => headers.get(DMX_STRIPE_QUOTE_HEADER)), [String(before), String(after)]);
  assert.notEqual(attempts[0].get(STRIPE_CHECKOUT_OPERATION_HEADER), attempts[1].get(STRIPE_CHECKOUT_OPERATION_HEADER));
});

for (const cached of [false, true]) test(`checkout during guest bootstrap ${cached ? 'requires a fresh click after identity rotation' : 'uses the first authenticated guest'}`, async () => {
  if (cached) seedSession();
  const f = fixture();
  f.state.subject = OTHER_SUBJECT;
  f.state.config.stripeCheckout = {enabled: true, unitAmountCents: 100};
  const gate = Promise.withResolvers<void>();
  f.state.guestWait = gate.promise;
  const {view} = f.mount();
  const checkout = view.getByRole('button', {name: /Checkout/});
  fireEvent.click(checkout);
  await act(async () => gate.resolve());
  if (cached) {
    await waitFor(() => assert.ok(f.toasts.includes('Your checkout session changed. Choose Checkout again.')));
    assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
    fireEvent.click(checkout);
  }
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(marker => marker.authSubject), [OTHER_SUBJECT]);
});

test('a guest change during checkout keeps the original owner marker and prevents navigation', async () => {
  seedSession();
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.state.checkoutWait = gate.promise;
  const {view} = f.mount();
  fireEvent.click(await view.findByRole('button', {name: /Checkout.*\$1\.25/}));
  await waitFor(() => assert.ok(f.requests.some(request => request.path === '/api/checkout/session')));
  seedSession(OTHER_SUBJECT);
  f.state.subject = OTHER_SUBJECT;
  await act(async () => {
    window.dispatchEvent(new dom.window.StorageEvent('storage', {key: dmxGuestSessionTestHooks.storageKey, storageArea: dom.window.localStorage}));
    gate.resolve();
  });
  await waitFor(() => assert.ok(f.toasts.includes('Your checkout session changed. Choose Checkout again.')));
  assert.deepEqual(redirects, []);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(marker => marker.authSubject), [SUBJECT]);
});

for (const chainId of [11155111, 1] as const) for (const changed of [false, true]) test(`DMX ${chainId} checkout refreshes rejected credentials and ${changed ? 'requires a new click for a different guest' : 'retries the same operation for the same guest'}`, async () => {
  const f = chainId === 1 ? mainnetFixture() : fixture();
  seedSession();
  const {view} = f.mount(chainId);
  const checkout = await view.findByRole('button', {name: chainId === 1 ? /Checkout.*\$199/ : /Checkout.*\$1\.25/});
  await act(async () => { await ensureDmxGuestSession(); });
  const fetch = globalThis.fetch;
  const subjects: Array<string | null> = [];
  const operations: Array<string | null> = [];
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), window.location.origin).pathname === '/api/checkout/session') {
      const headers = new Headers(init?.headers);
      subjects.push(headers.get(DMX_CHECKOUT_GUEST_HEADER));
      operations.push(headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
      if (subjects.length === 1) {
        return Response.json({error: {code: 'unauthenticated', message: 'Authentication required.'}}, {status: 401});
      }
    }
    return fetch(input, init);
  });
  f.state.subject = changed ? OTHER_SUBJECT : SUBJECT;
  fireEvent.click(checkout);
  if (changed) {
    await waitFor(() => assert.ok(f.toasts.includes('Authentication changed. Please retry.')));
    assert.deepEqual(subjects, [SUBJECT]);
    assert.deepEqual(redirects, []);
    assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
    fireEvent.click(checkout);
  }
  await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
  assert.deepEqual(subjects, [SUBJECT, f.state.subject]);
  assert.equal(operations[0] === operations[1], !changed);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(marker => marker.authSubject), [f.state.subject]);
});

for (const chainId of [11155111, 1] as const) for (const rejected of [false, true]) {
  test(`DMX ${chainId} keeps paginated history scoped when the guest changes ${rejected ? 'after a rejected read' : 'before a read'}`, async () => {
    const f = fixture();
    seedSession();
    const dropId = chainId === 1 ? DMX_MAINNET_STRIPE_DROP_ID : DMX_STRIPE_DROP_ID;
    const sessionId = chainId === 1 ? 'cs_live_example' : SESSION;
    seedMarker(sessionId, SUBJECT, {dropId});
    const reads: Array<{subject: string | null; cursor: boolean}> = [];
    const fetch = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      if (new URL(String(input), window.location.origin).pathname !== HISTORY_PATH) return fetch(input, init);
      const {shipmentsPage} = JSON.parse(String(init?.body));
      const subject = new Headers(init?.headers).get(DMX_CHECKOUT_GUEST_HEADER);
      reads.push({subject, cursor: Boolean(shipmentsPage.cursor)});
      if (subject !== f.state.subject) return Response.json({error: {code: 'unauthenticated', message: 'Session changed.'}}, {status: 401});
      if (subject === OTHER_SUBJECT) return Response.json({orders: [], nextCursor: null});
      const id = shipmentsPage.cursor ? 41 : 42;
      return Response.json({orders: [delivery({dropId, deliveryId: id, stripeCheckoutSessionId: sessionId + '_' + id,
        orderRevision: {checkout: 2, delivery: 1}})],
        nextCursor: {version: 1, owner: `anonymous:${SUBJECT}`, sortAtMs: id, documentPath: `drops/${dropId}/deliveryOrders/${id}`}});
    });
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
    clients.add(client);
    const {result} = renderHook(() => useDmxStripeCheckout(chainId, undefined, () => {}), {
      wrapper: ({children}: {children: ReactNode}) => createElement(QueryClientProvider, {client}, children),
    });
    await waitFor(() => assert.ok(result.current.history.hasMore));
    assert.equal(f.requests.find(request => request.path === ORDER_PATH)?.headers.get(DMX_CHECKOUT_GUEST_HEADER), SUBJECT);
    await act(async () => { await result.current.history.fetchMore(); });
    await waitFor(() => assert.equal(result.current.history.orders.length, 2));
    assert.deepEqual(reads, [{subject: SUBJECT, cursor: false}, {subject: SUBJECT, cursor: true}]);
    f.state.subject = OTHER_SUBJECT;
    if (!rejected) dmxGuestSessionTestHooks.resetValidation();
    await act(async () => { await result.current.history.fetchMore(); });
    await waitFor(() => assert.ok(reads.some(read => read.subject === OTHER_SUBJECT)));
    assert.deepEqual(reads.filter(read => read.subject === OTHER_SUBJECT), [{subject: OTHER_SUBJECT, cursor: false}]);
    assert.equal(reads.filter(read => read.cursor).length, rejected ? 2 : 1);
    assert.deepEqual(result.current.history.orders, []);
    assert.deepEqual(result.current.deliveries, []);
  });
}

test('success return consumes only Stripe parameters and keeps unassigned states out of shipments', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  seedMarker('cs_test_foreign_buyer', OTHER_SUBJECT);
  dom.reconfigure({url: `https://mons.shop${ROUTE}?keep=1&stripe_checkout=success&session_id=${SESSION}#cards`});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1#cards`);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).find(marker => marker.sessionId === SESSION)?.status, 'completed');
  const statusRequest = f.requests.find(request => request.path === ORDER_PATH)!;
  assert.deepEqual(statusRequest.body, {sessionIds: [SESSION]});
  assert.equal(statusRequest.headers.get('authorization'), null);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitForOrderState(client, 'allocating');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'manual_review'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('Your payment was received. Contact support about this card order.');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(view.queryByRole('img', {name: 'Card #777'}), null);
  const shipped = delivery({fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://carrier.example/track/42'});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: {...shipped,
    claimCode: 'DO-NOT-EXPOSE', claimUrl: 'https://mons.shop/nfc?code=DO-NOT-EXPOSE'}}];
  f.state.history = [shipped];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 1);
  for (const id of [777, 2]) {
    const image = view.getByRole('img', {name: `Card #${id}`});
    assert.equal(image.getAttribute('src'), `https://cdn.lil.org/nft/dmx/cards/${id}.webp`);
    assert.ok(image.classList.contains('dmx-card--listed'));
  }
  assert.equal(view.getByRole('link', {name: 'Tracking'}).getAttribute('href'), 'https://carrier.example/track/42');
  assert.equal(view.queryByRole('button', {name: /claim|secret/i}), null);
  assert.equal(view.container.querySelector('a[href*="/nfc"], a[href*="/claim"]'), null);
  assert.doesNotMatch(view.container.textContent || '', /DO-NOT-EXPOSE/);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('reload recovers the saved order without a return URL or another payment', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const first = f.mount();
  await waitForOrderState(first.client, 'allocating');
  const machineDialog = {name: 'Divination Machina X vending machine'};
  await first.view.findByRole('dialog', machineDialog);
  first.view.unmount();
  first.client.clear();
  anonymousSessionTestHooks.resetValidation();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const second = f.mount();
  await second.view.findByRole('img', {name: 'Card #777'});
  assert.equal(second.view.queryByRole('dialog', machineDialog), null);
  assert.equal(f.requests.filter(request => request.path === '/api/checkout/session').length, 0);
  assert.equal(f.connections.mock.callCount(), 0);
  assert.deepEqual(redirects, []);
});

test('the vending machine follows only the returning checkout through allocation and delivery', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const otherSession = 'cs_test_previous_order';
  f.state.history = [delivery({stripeCheckoutSessionId: otherSession})];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  const {result, refresh: refreshQuery} = mountReturningCheckout();
  await waitFor(() => assert.equal(result.current.deliveries.length, 1));
  assert.equal(result.current.reveal?.key, SESSION);
  assert.equal(result.current.reveal?.quantity, 2);
  assert.deepEqual(result.current.reveal?.cardIds, []);
  const refresh = () => refreshQuery('dmx-stripe-orders');
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [12, 34]}];
  await refresh();
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [12, 34]));
  const baseFetch = globalThis.fetch;
  const offline = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input), window.location.origin).pathname === ORDER_PATH) throw new TypeError('Disconnected');
    return baseFetch(input, init);
  });
  await refresh();
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, []));
  assert.equal(result.current.reveal?.error, undefined);
  assert.equal(result.current.reveal?.assignmentUncertain, true);
  offline.mock.restore();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'manual_review'}];
  await refresh();
  await waitFor(() => assert.ok(result.current.reveal?.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.equal(result.current.reveal?.assignmentUncertain, false);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery({deliveryId: 43})}];
  await refresh();
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
  assert.equal(result.current.reveal?.error, undefined);
  act(() => result.current.dismissReveal());
  await refresh();
  assert.equal(result.current.reveal, null);
});

test('a missing saved checkout resists outside dismissal, recovers, and finishes after all cards are revealed', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  let clock = 0;
  mock.method(performance, 'now', () => clock);
  Object.defineProperty(dom.window.HTMLImageElement.prototype, 'decode', {configurable: true, value: async () => {}});
  try {
    const {view} = f.mount();
    await view.findByText('Order status is unavailable. Please try again.');
    const overlay = view.getByRole('dialog');
    fireEvent.click(overlay);
    assert.equal(view.getByRole('dialog'), overlay);
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [63, 27]}];
    await view.findByText('Processing', undefined, {timeout: 2_500});
    fireEvent.click(await view.findByRole('button', {name: 'Insert a coin'}));
    await view.findByText('Turn the knob');
    assert.ok(view.getByRole('dialog') === overlay);
    for (let i = 0; i < 3; i++) {
      clock += 300;
      fireEvent.click(view.getByRole('button', {name: 'Turn the knob'}));
    }
    await within(overlay).findByRole('img', {name: 'Card #63'});
    fireEvent.click(overlay);
    assert.equal(view.getByRole('dialog'), overlay);
    fireEvent.click(view.getByRole('button', {name: 'Insert a coin'}));
    await view.findByText('Turn the knob');
    for (let i = 0; i < 4; i++) {
      clock += 300;
      fireEvent.click(view.getByRole('button', {name: 'Turn the knob'}));
    }
    await within(overlay).findByRole('img', {name: 'Card #27'});
    fireEvent.click(overlay);
    await waitFor(() => assert.ok(!view.queryByRole('dialog')));
    assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  } finally {
    Reflect.deleteProperty(dom.window.HTMLImageElement.prototype, 'decode');
  }
});

test('a returning unavailable order keeps polling and an expired order can be closed', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'unavailable'}];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const {view, client} = f.mount();
  await waitForOrderState(client, 'unavailable');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  const later = Date.now() + 3 * 60_000;
  const clock = mock.method(Date, 'now', () => later);
  assert.equal(orderPollDelay(client), 10_000);
  clock.mock.restore();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'expired'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('This checkout expired before payment.');
  assert.equal(view.getByRole('button', {name: 'Insert a coin'}).getAttribute('aria-disabled'), 'true');
  assert.equal(orderPollDelay(client), false);
  fireEvent.click(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.ok(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.equal(view.queryByRole('button', {name: 'Return to shop'}), null);
  fireEvent.keyDown(view.getByRole('dialog'), {key: 'Escape'});
  assert.equal(view.queryByRole('dialog', {name: 'Divination Machina X vending machine'}), null);
  assert.equal(f.toasts.at(-1), 'This checkout expired before payment.');
});

async function openExpiredCheckout({solanaWallet, buyer, provider = null}: {
  solanaWallet?: string; buyer?: string; provider?: EthereumWallet['provider'];
}) {
  const {wallet, inventory, state} = fixture(buyer
    ? {address: buyer, provider, status: 'connected', providerAvailability: 'available'} : {});
  seedSession();
  seedMarker();
  state.orders = [{sessionId: SESSION, quantity: 2, state: 'expired'}];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  clients.add(client);
  let warn!: (message: string) => void;
  const view = render(createElement(QueryClientProvider, {client}, createElement(SalePageWithFeedback, {
    wallet, inventory, header: null, blocked: false, suspended: false, solanaWallet,
    onFeedback: feedback => { warn = feedback.showSubmissionWarning; },
  })));
  const dialog = await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  await within(dialog).findByText('This checkout expired before payment.');
  return {state, view, warn, close: () => fireEvent.click(within(dialog).getByRole('button', {name: 'Close vending machine'}))};
}

test('an uncertain wallet mint after closing an expired checkout keeps its warning', async t => {
  const buyer = '0x' + '33'.repeat(20);
  const {view, close} = await openExpiredCheckout({buyer, provider: {request: async ({method}) => {
    if (method === 'eth_accounts') return [buyer];
    if (method === 'eth_chainId') return '0xaa36a7';
    if (method === 'eth_getBlockByNumber') return {number: '0x1e', hash: '0x' + '4'.repeat(64)};
    if (method === 'eth_getTransactionCount') return '0x1';
    if (method === 'eth_estimateGas') return '0x18000';
    if (method === 'eth_sendTransaction') throw new Error('Response unavailable');
    assert.fail(method);
  }}});
  const fadeToast = watchToastTimer(t);
  close();
  fireEvent.click(view.getByRole('button', {name: /^Mint/}));
  await waitFor(() => assert.ok(!view.getByRole('button', {name: /Check previous mint/}).hasAttribute('disabled')));
  assert.equal(visibleToast(), 'This checkout expired before payment.');
  fadeToast();
  assert.match(visibleToast()!, /check your wallet activity before minting again/i);
});

test('checkout retries keep only the latest error behind an expiry notice', async t => {
  const {state, view, close} = await openExpiredCheckout({});
  const fadeToast = watchToastTimer(t);
  close();
  const checkout = view.getByRole('button', {name: /Checkout/});
  const offline = t.mock.getter(navigator, 'onLine', () => false);
  for (let i = 0; i < 2; i++) await act(async () => { fireEvent.click(checkout); });
  assert.ok(offline.mock.callCount() >= 2);
  offline.mock.restore();
  state.config.stripeCheckout = {enabled: true, unitAmountCents: 150};
  fireEvent.click(checkout);
  await waitFor(() => {
    assert.match(checkout.textContent!, /1\.50/);
    assert.ok(!checkout.hasAttribute('disabled'));
  });
  assert.equal(visibleToast(), 'This checkout expired before payment.');
  fadeToast();
  assert.equal(visibleToast(), DMX_STRIPE_PRICE_CHANGED);
});

test('a background Solana warning waits for guest vending dismissal and preserves the checkout error', async t => {
  let visible = true;
  t.mock.getter(document, 'visibilityState', () => visible ? 'visible' : 'hidden');
  const switchTab = (active: boolean) => act(() => {
    visible = active;
    document.dispatchEvent(new window.Event('visibilitychange'));
  });
  const {warn, close} = await openExpiredCheckout({solanaWallet: 'solana-buyer'});
  const fadeToast = watchToastTimer(t);
  switchTab(false);
  act(() => warn('Check your wallet activity.'));
  switchTab(true);
  assert.equal(visibleToast(), undefined);
  close();
  assert.equal(visibleToast(), 'Check your wallet activity.');
  fadeToast();
  assert.equal(visibleToast(), 'This checkout expired before payment.');
  fadeToast();
  assert.equal(visibleToast(), undefined);
});

test('a wallet purchase failure waits for the Stripe vending reveal and its checkout notice to finish', async t => {
  t.mock.method(document, 'hasFocus', () => true);
  const buyer = '0x' + '33'.repeat(20);
  const {close} = await openExpiredCheckout({buyer});
  const scope = `${dmxControllerScope(config)}:${buyer}`;
  const purchase = {hash: '0x' + '44'.repeat(32), quantity: 1, submittedAt: Date.now(), cardIds: [], settled: false};
  const fadeToast = watchToastTimer(t);
  act(() => saveDmxPurchase(scope, purchase.hash, purchase));
  act(() => saveDmxPurchase(scope, purchase.hash, {...purchase, failed: true, settled: true}));
  assert.equal(visibleToast(), undefined);
  close();
  assert.equal(visibleToast(), 'This checkout expired before payment.');
  fadeToast();
  assert.equal(visibleToast(), 'The purchase did not deliver any cards.');
  fadeToast();
  act(() => { window.dispatchEvent(new window.Event('focus')); });
  assert.equal(visibleToast(), undefined);
});

test('a guest authentication failure keeps the reveal open and recovers automatically', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const baseFetch = globalThis.fetch;
  const unavailable = mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input), dom.window.location.origin).pathname === '/api/auth/dmx/session') {
      return Response.json({error: {message: 'Guest session temporarily unavailable'}}, {status: 503});
    }
    return baseFetch(input, init);
  });
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const {view} = f.mount();
  await view.findByText('Order status is unavailable. Please try again.');
  fireEvent.click(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.ok(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.equal(view.queryByRole('button', {name: 'Return to shop'}), null);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0]?.status, 'started');
  unavailable.mock.restore();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [63, 27]}];
  await view.findByText('Processing', undefined, {timeout: 2_500});
  assert.ok(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0]?.status, 'completed');
});

for (const chainId of [11155111, 1] as const) test(`${chainId} shipments appear only with card IDs and follow reassignment until final delivery`, async () => {
  const f = fixture();
  const dropId = chainId === 1 ? DMX_MAINNET_STRIPE_DROP_ID : DMX_STRIPE_DROP_ID;
  const sessionId = chainId === 1 ? 'cs_live_assignments' : SESSION;
  seedSession();
  seedMarker(sessionId, SUBJECT, {dropId});
  f.state.orders = [{sessionId, quantity: 2, state: 'allocating'}];
  const {view, client} = f.mount(chainId);
  await waitForOrderState(client, 'allocating', sessionId);
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(view.queryByText('You can close this page. Your order will keep processing.'), null);
  assert.equal(view.queryByText('Processing'), null);
  assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0);
  assert.equal(orderPollDelay(client), 10_000);

  for (const ids of [[17, 23], [], [29, 31]]) {
    f.state.orders = [{sessionId, quantity: 2, state: 'allocating',
      ...(ids.length ? {provisionalCardIds: ids} : {})}];
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
    await waitFor(() => assert.deepEqual(view.queryAllByRole('img', {name: /^Card #/})
      .map(element => element.getAttribute('alt')), ids.map(id => `Card #${id}`)));
    assert.deepEqual(Array.from(view.container.querySelectorAll('img.dmx-card--listed'), image => image.getAttribute('src')),
      ids.map(id => `https://cdn.lil.org/nft/dmx/cards/${id}.webp`));
    assert.equal(Boolean(view.queryByText('Processing')), ids.length > 0);
    assert.equal(view.container.querySelectorAll('.shipments-section').length, ids.length ? 1 : 0);
    assert.doesNotMatch(view.container.textContent || '', /Card orders|Card #|Confirming assignment|You can close this page/);
    assert.equal(view.queryByText('Preparing'), null);
    assert.equal(view.queryByText('Use the link on each physical card to claim it when it arrives.'), null);
    assert.equal(view.container.querySelector('a[href*="/nfc"], a[href*="/claim"]'), null);
    assert.equal(orderPollDelay(client), 10_000);
  }

  const ready = delivery({dropId, stripeCheckoutSessionId: sessionId, items: [{kind: 'dude', refId: 29}, {kind: 'dude', refId: 31}]});
  f.state.orders = [{sessionId, quantity: 2, state: 'ready_to_ship', delivery: ready}];
  f.state.history = [ready];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('Preparing');
  assert.equal(view.queryByText('Processing'), null);
  assert.equal(view.queryByText('Payment confirmed · Order received'), null);
  assert.ok(view.getByText('Preparing'));
  assert.equal(view.getAllByText('Shipments').length, 1);
  assert.doesNotMatch(view.getByRole('region', {name: 'Shipments'}).textContent || '', /Card orders|Card #|Use the link|You can close this page/);
  assert.equal(view.container.querySelectorAll('.delivery-row').length, 1);
  assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 2);
  assert.equal(orderPollDelay(client), false);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('pending and confirmed card orders share shipments and can load older deliveries', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]}];
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), window.location.origin).pathname !== HISTORY_PATH) return fetch(input, init);
    const {shipmentsPage} = JSON.parse(String(init?.body));
    return Response.json(shipmentsPage.cursor
      ? {orders: [delivery({deliveryId: 41, stripeCheckoutSessionId: 'cs_test_older',
        items: [{kind: 'dude', refId: 31}]})], nextCursor: null}
      : {orders: [delivery({stripeCheckoutSessionId: 'cs_test_previous'})], nextCursor: {
        version: 1, owner: `anonymous:${SUBJECT}`, sortAtMs: 42,
        documentPath: `drops/${DMX_STRIPE_DROP_ID}/deliveryOrders/42`,
      }});
  });
  const {view} = f.mount();
  const shipments = await view.findByRole('region', {name: 'Shipments'});
  await within(shipments).findByRole('img', {name: 'Card #17'});
  await within(shipments).findByRole('img', {name: 'Card #777'});
  assert.equal(shipments.querySelectorAll('.delivery-row').length, 2);
  fireEvent.click(within(shipments).getByRole('button', {name: 'Load older shipments'}));
  await within(shipments).findByRole('img', {name: 'Card #31'});
  assert.equal(shipments.querySelectorAll('.delivery-row').length, 3);
  assert.equal(view.getAllByText('Shipments').length, 1);
  assert.equal(within(shipments).queryByRole('button', {name: 'Load older shipments'}), null);
  assert.doesNotMatch(shipments.textContent || '', /Card orders|Card #|No shipments yet|Confirming assignment|You can close this page|Use the link/);
});

test('unavailable order status hides provisional shipments while continuing payment polling', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]}];
  const {view, client} = f.mount();
  await view.findByRole('img', {name: 'Card #17'});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'unavailable'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0));
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(view.queryByText('Processing'), null);
  assert.equal(orderPollDelay(client), 10_000);
});

test('failed order refresh hides an unverified preview and fresh success restores only current cards', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]}];
  const {view, client} = f.mount();
  await view.findByRole('img', {name: 'Card #17'});
  const baseFetch = globalThis.fetch;
  let unavailable = true;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (unavailable && new URL(String(input), dom.window.location.origin).pathname === ORDER_PATH) {
      throw new TypeError('Order endpoint temporarily unavailable');
    }
    return baseFetch(input, init);
  });
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0));
  const shipments = view.getByRole('region', {name: 'Shipments'});
  assert.equal(shipments.querySelectorAll('.delivery-row').length, 0);
  const retry = within(shipments).getByRole('button', {name: 'Check order status again'});
  assert.equal(retry.closest('.mint-panel'), null);
  assert.equal(view.queryByText('Processing'), null);
  assert.equal(orderPollDelay(client), 10_000);
  unavailable = false;
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [29, 31]}];
  fireEvent.click(retry);
  await view.findByRole('img', {name: 'Card #29'});
  assert.equal(view.queryByRole('img', {name: 'Card #17'}), null);
  assert.ok(view.getByText('Processing'));
});

test('cached testnet orders stay hidden on mainnet and return when navigating back', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const {view, client, changeChain} = f.mount();
  await view.findByRole('img', {name: 'Card #777'});
  const requestsBeforeMainnet = f.requests.filter(request => request.path === ORDER_PATH).length;
  changeChain(1);
  await waitFor(() => assert.equal(client.getQueryData<DmxSaleConfig>(['dmx-sale', 'config', 1])?.chainId, 1));
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(view.queryByRole('button', {name: /Checkout/}), null);
  assert.equal(f.requests.filter(request => request.path === ORDER_PATH).length, requestsBeforeMainnet);
  changeChain(11155111);
  await view.findByRole('img', {name: 'Card #777'});
  assert.ok(view.getByRole('region', {name: 'Shipments'}));
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('a fresh Sepolia return recovers paid orders when the Ethereum config is unavailable', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  dom.window.localStorage.removeItem(dmxGuestSessionTestHooks.storageKey);
  dmxGuestSessionTestHooks.resetValidation();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) =>
    new URL(String(input), window.location.origin).pathname === CONFIG_PATH
      ? Response.json({}, {status: 503}) : fetch(input, init));
  const {view} = f.mount();
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(new URL(window.location.href).searchParams.has('stripe_checkout'), false);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].status, 'completed');
  await view.findByText('Unavailable', {}, {timeout: 3500});
  assert.equal(view.getByRole('button', {name: /Checkout/}).hasAttribute('disabled'), false);
});

test('checkout can retry an unavailable first config load without creating an unverified order', async () => {
  const f = fixture();
  let offline = true;
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) =>
    offline && new URL(String(input), window.location.origin).pathname === CONFIG_PATH
      ? Response.json({}, {status: 503}) : fetch(input, init));
  f.state.config.stripeCheckout = {enabled: true, unitAmountCents: 100};
  const {view} = f.mount();
  await view.findByText('Unavailable', {}, {timeout: 3500});
  const checkout = view.getByRole('button', {name: /Checkout/});
  fireEvent.click(checkout);
  await waitFor(() => assert.ok(f.toasts.some(message => message.includes('DMX card sale'))));
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  offline = false;
  fireEvent.click(checkout);
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
});

test('guest bootstrap failure stays visible and can be retried before identity resolves', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  dom.window.localStorage.removeItem(dmxGuestSessionTestHooks.storageKey);
  dmxGuestSessionTestHooks.resetValidation();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  const fetch = globalThis.fetch;
  let unavailable = true;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) =>
    unavailable && new URL(String(input), window.location.origin).pathname === '/api/auth/dmx/session'
      ? Response.json({}, {status: 503}) : fetch(input, init));
  const {view, client} = f.mount();
  const shipments = await view.findByRole('region', {name: 'Shipments'});
  await within(shipments).findByText('Order status is unavailable.');
  assert.equal(shipments.querySelectorAll('.delivery-row').length, 0);
  assert.equal(view.container.querySelector('.mint-panel')!.textContent?.includes('Order status is unavailable.'), false);
  unavailable = false;
  fireEvent.click(within(shipments).getByRole('button', {name: 'Check order status again'}));
  await waitForOrderState(client, 'allocating');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
});

test('independent anonymous and guest bootstraps cannot change the checkout owner', async () => {
  const f = fixture();
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) =>
    new URL(String(input), window.location.origin).pathname === '/api/auth/dmx/session'
      ? Response.json({subject: OTHER_SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000})
      : fetch(input, init));
  const {view} = f.mount();
  await act(async () => { await Promise.all([ensureAnonymousSession(), ensureDmxGuestSession()]); });
  assert.equal(currentAnonymousSubject(), SUBJECT);
  assert.equal(currentDmxGuestSubject(), OTHER_SUBJECT);
  fireEvent.click(await view.findByRole('button', {name: /Checkout/}));
  await waitFor(() => assert.equal(redirects.length, 1));
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].authSubject, OTHER_SUBJECT);
  assert.deepEqual(f.toasts, []);
});

test('Solana logout preserves the guest identity and card order tracking', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input), window.location.origin).pathname === '/api/auth/anonymous/logout') {
      f.state.subject = OTHER_SUBJECT;
      return Response.json({ok: true});
    }
    return fetch(input, init);
  });
  const {view} = f.mount();
  await view.findByRole('img', {name: 'Card #777'});
  await act(async () => { await logoutSolanaSessions(); await ensureAnonymousSession(); });
  assert.equal(currentAnonymousSubject(), OTHER_SUBJECT);
  assert.equal(currentDmxGuestSubject(), SUBJECT);
  assert.ok(view.getByRole('img', {name: 'Card #777'}));
});

test('an unavailable unpaid lookup retains other orders and does not erase verified payment state', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  seedMarker('cs_test_unavailable');
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'},
    {sessionId: 'cs_test_unavailable', quantity: 2, state: 'unavailable'}];
  const {result, client} = mountCheckout();
  await waitForOrderState(client, 'unavailable', 'cs_test_unavailable');
  assert.equal(result.current.orders.find(order => order.sessionId === SESSION)?.state, 'allocating');
  assert.equal(orderPollDelay(client), 10_000);
  f.state.orders[0] = {sessionId: SESSION, quantity: 2, state: 'unavailable'};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  assert.equal(result.current.orders.find(order => order.sessionId === SESSION)?.state, 'allocating');
  assert.equal(orderPollDelay(client), 10_000);
  f.state.orders[0] = {sessionId: SESSION, quantity: 2, state: 'manual_review', retrying: true};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.equal(result.current.orders.find(order => order.sessionId === SESSION)?.retrying, true));
  assert.equal(orderPollDelay(client), 10_000);
});

test('shipment history updates replace the checkout snapshot and preserve early checkout deliveries', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision: {checkout: 4, delivery: 2}, delivery: delivery()}];
  const {view, client} = f.mount();
  await view.findByRole('img', {name: 'Card #777'});
  assert.ok(view.getByText('Preparing'));
  f.state.history = [delivery({orderRevision: {checkout: 4, delivery: 3}, fulfillmentStatus: 'Shipped', fulfillmentUpdatedAt: 0,
    fulfillmentTrackingCode: 'https://carrier.example/42'})];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-shipments']}); });
  await view.findByText('Shipped');
  assert.equal(view.queryByText('Preparing'), null);
  assert.equal(view.getByRole('link', {name: 'Tracking'}).getAttribute('href'), 'https://carrier.example/42');
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 1);
});

test('a newer checkout shipment cannot be replaced by older history', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision: {checkout: 4, delivery: 2}, delivery: delivery({
    fulfillmentStatus: 'Shipped', fulfillmentUpdatedAt: 200, fulfillmentTrackingCode: 'https://carrier.example/42'})}];
  f.state.history = [delivery({orderRevision: {checkout: 4, delivery: 1}, fulfillmentUpdatedAt: 300})];
  const {view, client} = f.mount();
  await view.findByText('Shipped');
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-shipments']}); });
  assert.equal(view.queryByText('Preparing'), null);
  assert.ok(view.getByRole('link', {name: 'Tracking'}));
});

test('the twenty-session limit keeps the newest attempts and prioritizes the returned session', async () => {
  const f = fixture();
  seedSession();
  for (let index = 1; index <= 21; index += 1) {
    const sessionId = `cs_test_${index}`;
    seedMarker(sessionId, SUBJECT, {createdAt: Date.now() - 1000 + index});
    f.state.orders.push({sessionId, quantity: 2, state: 'awaiting_payment'});
  }
  const first = f.mount();
  await waitFor(() => assert.ok(f.requests.some(request => request.path === ORDER_PATH)));
  assert.deepEqual(f.requests.find(request => request.path === ORDER_PATH)!.body.sessionIds,
    Array.from({length: 20}, (_, index) => `cs_test_${21 - index}`).sort());
  first.view.unmount();
  first.client.clear();
  f.requests.length = 0;
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=cs_test_1`});
  f.mount();
  await waitFor(() => assert.ok(f.requests.some(request => request.path === ORDER_PATH &&
    (request.body.sessionIds as string[])[0] === 'cs_test_1')));
  const returned = f.requests.find(request => request.path === ORDER_PATH &&
    (request.body.sessionIds as string[])[0] === 'cs_test_1')!.body.sessionIds as string[];
  assert.equal(returned.length, 20);
  assert.ok(returned.includes('cs_test_21'));
  assert.ok(!returned.includes('cs_test_2'));
});

test('payment state changes keep one query for the same selected sessions', async () => {
  const f = fixture();
  seedSession();
  seedMarker('cs_test_a', SUBJECT, {createdAt: Date.now() - 1_000});
  seedMarker('cs_test_b');
  f.state.orders = [{sessionId: 'cs_test_a', quantity: 2, state: 'allocating'},
    {sessionId: 'cs_test_b', quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await waitForOrderState(client, 'allocating', 'cs_test_a');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(client.getQueryCache().findAll({queryKey: ['dmx-stripe-orders'], predicate: query =>
    query.queryKey[2] === SUBJECT}).length, 1);
  f.state.orders[0] = {sessionId: 'cs_test_a', quantity: 2, state: 'ready_to_ship',
    delivery: delivery({stripeCheckoutSessionId: 'cs_test_a'})};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(view.queryByText('Payment confirmed · Order received'), null);
  const requests = f.requests.filter(request => request.path === ORDER_PATH);
  assert.equal(requests.length, 2);
  assert.ok(requests.every(request => JSON.stringify(request.body.sessionIds) === JSON.stringify(['cs_test_a', 'cs_test_b'])));
});

for (const sameTimestamp of [false, true]) test(`changing the selected session set cannot replay older cached payment states${sameTimestamp ? ' with the same timestamp' : ''}`, async () => {
  if (sameTimestamp) {
    const now = Date.now();
    mock.method(Date, 'now', () => now);
  }
  const f = fixture();
  seedSession();
  for (let index = 1; index <= 21; index += 1) {
    const sessionId = `cs_test_${String(index).padStart(2, '0')}`;
    seedMarker(sessionId, SUBJECT, {createdAt: Date.now() - 1_000 + index});
    f.state.orders.push({sessionId, quantity: index === 2 ? 3 : 2, state: 'awaiting_payment'});
  }
  const {result, client} = mountCheckout();
  await waitFor(() => assert.equal(result.current.orders.find(order => order.sessionId === 'cs_test_02')?.quantity, 3));
  const nextSessions = (f.state.orders as Array<{sessionId: string}>).map(order => order.sessionId)
    .filter(sessionId => sessionId !== 'cs_test_20').sort();
  client.setQueryData(['dmx-stripe-orders', 11155111, SUBJECT, nextSessions],
    f.state.orders.filter(order => (order as {sessionId: string}).sessionId !== 'cs_test_20'), {updatedAt: sameTimestamp ? Date.now() : 1});
  const baseFetch = globalThis.fetch;
  let release!: () => void;
  const responseReady = new Promise<void>(resolve => { release = resolve; });
  let waiting = false;
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    if (new URL(String(input), dom.window.location.origin).pathname === ORDER_PATH &&
      (JSON.parse(String(init?.body)) as {sessionIds: string[]}).sessionIds.includes('cs_test_01')) {
      waiting = true;
      await responseReady;
    }
    return baseFetch(input, init);
  });
  f.state.orders[1] = {sessionId: 'cs_test_02', quantity: 3, state: 'allocating'};
  f.state.orders[19] = {sessionId: 'cs_test_20', quantity: 2, state: 'ready_to_ship',
    delivery: delivery({stripeCheckoutSessionId: 'cs_test_20'})};
  try {
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders'], type: 'active'}); });
    await waitFor(() => assert.equal(waiting, true));
    assert.equal(result.current.orders.find(order => order.sessionId === 'cs_test_02')?.state, 'allocating');
    assert.equal(result.current.deliveries[0]?.deliveryId, 42);
  } finally {
    await act(async () => { release(); await responseReady; });
  }
  await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders', 11155111, SUBJECT, nextSessions]})?.state.fetchStatus, 'idle'));
  assert.equal(result.current.orders.find(order => order.sessionId === 'cs_test_02')?.state, 'allocating');
});

for (const sameTimestamp of [false, true]) for (const latestState of ['allocating', 'manual_review'] as const) {
  test(`failed selection refresh preserves ${latestState} polling${sameTimestamp ? ' with tied timestamps' : ''}`, async () => {
    if (sameTimestamp) {
      const now = Date.now();
      mock.method(Date, 'now', () => now);
    }
    const f = fixture();
    seedSession();
    for (let index = 1; index <= 21; index += 1) {
      const sessionId = `cs_test_${String(index).padStart(2, '0')}`;
      seedMarker(sessionId, SUBJECT, {createdAt: Date.now() - 130_000 + index});
      f.state.orders.push({sessionId, quantity: index === 2 ? 3 : 2, state: 'awaiting_payment'});
    }
    const {result, client} = mountCheckout();
    await waitFor(() => assert.equal(result.current.orders.find(order => order.sessionId === 'cs_test_02')?.quantity, 3));
    const nextSessions = (f.state.orders as Array<{sessionId: string}>).map(order => order.sessionId)
      .filter(sessionId => sessionId !== 'cs_test_20').sort();
    const cachedOrders = f.state.orders.filter(order => (order as {sessionId: string}).sessionId !== 'cs_test_20');
    cachedOrders[1] = {sessionId: 'cs_test_02', quantity: 3,
      state: latestState === 'allocating' ? 'awaiting_payment' : 'allocating'};
    client.setQueryData(['dmx-stripe-orders', 11155111, SUBJECT, nextSessions], cachedOrders,
      {updatedAt: sameTimestamp ? Date.now() : 1});
    const baseFetch = globalThis.fetch;
    let unavailable = true;
    let failures = 0;
    mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
      if (unavailable && new URL(String(input), dom.window.location.origin).pathname === ORDER_PATH &&
        (JSON.parse(String(init?.body)) as {sessionIds: string[]}).sessionIds.includes('cs_test_01')) {
        failures += 1;
        throw new TypeError('Transient order lookup failure');
      }
      return baseFetch(input, init);
    });
    f.state.orders[1] = {sessionId: 'cs_test_02', quantity: 3, state: latestState};
    f.state.orders[19] = {sessionId: 'cs_test_20', quantity: 2, state: 'ready_to_ship',
      delivery: delivery({stripeCheckoutSessionId: 'cs_test_20'})};
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders'], type: 'active'}); });
    await waitFor(() => {
      const query = client.getQueryCache().find({queryKey: ['dmx-stripe-orders', 11155111, SUBJECT, nextSessions], exact: true});
      assert.equal(query?.state.fetchStatus, 'idle');
      assert.equal(query?.state.status, 'error');
      assert.equal(failures, 2);
    }, {timeout: 5_000});
    assert.equal(result.current.orders.find(order => order.sessionId === 'cs_test_02')?.state, latestState);
    assert.equal(orderPollDelay(client), latestState === 'allocating' ? 10_000 : 60_000);
    unavailable = false;
    const recoveredState = latestState === 'allocating' ? 'manual_review' : 'allocating';
    f.state.orders[1] = {sessionId: 'cs_test_02', quantity: 3, state: recoveredState};
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders'], type: 'active'}); });
    await waitFor(() => assert.equal(result.current.orders.find(order => order.sessionId === 'cs_test_02')?.state, recoveredState));
    await waitFor(() => assert.equal(orderPollDelay(client), recoveredState === 'allocating' ? 10_000 : 60_000));
  });
}

test('unresolved payments enter the session window ahead of observed completed orders', async () => {
  const f = fixture();
  seedSession();
  for (let index = 1; index <= 21; index += 1) {
    const sessionId = `cs_test_${index}`;
    seedMarker(sessionId, SUBJECT, {createdAt: Date.now() - 1000 + index});
    f.state.orders.push(index === 1 ? {sessionId, quantity: 2, state: 'allocating'} : {
      sessionId, quantity: 2, state: 'ready_to_ship', delivery: delivery({deliveryId: index, stripeCheckoutSessionId: sessionId}),
    });
  }
  const {view, client} = f.mount();
  await waitForOrderState(client, 'allocating', 'cs_test_1');
  assert.ok(f.requests.some(request => request.path === ORDER_PATH &&
    (request.body.sessionIds as string[])[0] === 'cs_test_1'));
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 20);
});

test('cancel return matches its operation and only hides the unpaid attempt', async () => {
  const f = fixture();
  seedSession();
  const cancelledOperation = '123e4567-e89b-42d3-a456-426614174010';
  const otherSession = 'cs_test_other_tab';
  seedMarker(SESSION, SUBJECT, {operationId: cancelledOperation});
  seedMarker(otherSession, SUBJECT, {operationId: '123e4567-e89b-42d3-a456-426614174011'});
  seedMarker('cs_test_foreign_buyer', OTHER_SUBJECT, {operationId: cancelledOperation});
  dom.reconfigure({url: `https://mons.shop${ROUTE}?keep=1&stripe_checkout=cancel&dmx_checkout=${cancelledOperation}#cards`});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'},
    {sessionId: otherSession, quantity: 2, state: 'manual_review'}];
  const {view, client} = f.mount();
  await waitForOrderState(client, 'manual_review', otherSession);
  assert.equal(view.queryByText('Awaiting payment confirmation'), null);
  assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1#cards`);
  const markers = loadStripeCheckoutMarkers(markerStorage);
  assert.ok(markers.find(marker => marker.sessionId === SESSION)?.cancelledAt);
  assert.equal(markers.find(marker => marker.sessionId === otherSession)?.cancelledAt, undefined);
  assert.equal(markers.find(marker => marker.authSubject === OTHER_SUBJECT)?.cancelledAt, undefined);
  assert.equal(orderPollDelay(client), 60_000);
  f.state.orders[0] = {sessionId: SESSION, quantity: 2, state: 'allocating'};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitForOrderState(client, 'allocating');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(orderPollDelay(client), 10_000);
});

test('an unrelated cancellation cannot hide another checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {operationId: '123e4567-e89b-42d3-a456-426614174010'});
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=cancel&dmx_checkout=123e4567-e89b-42d3-a456-426614174011`});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt, undefined);
});

test('a mounted Sepolia checkout leaves ordinary and mainnet history returns for their own handlers', async () => {
  const f = fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {client, result} = mountCheckout();
  await waitForOrderState(client, 'awaiting_payment');
  for (const path of [`/clear_cards?stripe_checkout=success&session_id=${SESSION}`,
    `/${DMX_MAINNET_STRIPE_DROP_ID}?stripe_checkout=cancel&dmx_checkout=${operationId}`]) {
    await act(async () => {
      window.history.pushState(null, '', path);
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    });
    assert.equal(window.location.pathname + window.location.search, path);
    const [marker] = loadStripeCheckoutMarkers(markerStorage);
    assert.equal(marker.status, 'started');
    assert.equal(marker.cancelledAt, undefined);
    assert.equal(result.current.reveal, null);
  }
});

async function visitCheckoutReturn(search: string) {
  await act(async () => {
    window.history.pushState(null, '', `${ROUTE}?${search}`);
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  assert.equal(window.location.search, '');
}

for (const [first, same] of [['success', false], ['cancel', false], ['cancel', true]] as const) {
  test(`delayed guest recovery applies ${first} then success for ${same ? 'one operation' : 'separate operations'}`, async t => {
    const f = fixture();
    const gate = Promise.withResolvers<void>();
    f.state.guestWait = gate.promise;
    const last = same ? SESSION : 'cs_test_later';
    const operationId = '123e4567-e89b-42d3-a456-426614174010';
    seedMarker(SESSION, SUBJECT, {operationId});
    if (!same) seedMarker(last, SUBJECT, {operationId: '123e4567-e89b-42d3-a456-426614174011'});
    seedMarker('cs_test_foreign', OTHER_SUBJECT, {operationId});
    seedMarker('cs_live_mainnet', SUBJECT, {operationId, dropId: DMX_MAINNET_STRIPE_DROP_ID});
    f.state.orders = [...new Set([SESSION, last])].map(sessionId => ({sessionId, quantity: 2, state: 'awaiting_payment'}));
    const writes = t.mock.method(dom.window.Storage.prototype, 'setItem');
    const markerWrites = () => writes.mock.calls.filter(call => call.arguments[0].startsWith('dmx:')).length;
    const {client, result} = mountCheckout();
    try {
      await visitCheckoutReturn(first === 'success' ? `stripe_checkout=success&session_id=${SESSION}`
        : `stripe_checkout=cancel&dmx_checkout=${operationId}`);
      await visitCheckoutReturn(`stripe_checkout=success&session_id=${last}`);
      assert.ok(loadStripeCheckoutMarkers(markerStorage).every(row => row.status === 'started' && !row.cancelledAt));
    } finally { await act(async () => gate.resolve()); }
    await waitForOrderState(client, 'awaiting_payment', last);
    const saved = loadStripeCheckoutMarkers(markerStorage);
    const marker = (id: string) => saved.find(row => row.sessionId === id)!;
    const cancelled = first === 'cancel' && !same;
    assert.equal(marker(SESSION).status, cancelled ? 'started' : 'completed');
    assert.equal(Boolean(marker(SESSION).cancelledAt), cancelled);
    assert.equal(marker(last).status, 'completed');
    for (const id of ['cs_test_foreign', 'cs_live_mainnet']) {
      assert.equal(marker(id).status, 'started');
      assert.equal(marker(id).cancelledAt, undefined);
    }
    assert.equal(result.current.reveal?.key, last);
    const count = markerWrites();
    assert.equal(count, 1);
    await act(async () => {
      window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
      window.dispatchEvent(new dom.window.Event('focus'));
    });
    assert.equal(markerWrites(), count);
    assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), saved);
    assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  });
}

test('a cancellation after success still hides an unpaid checkout when guest validation is delayed', async () => {
  const f = fixture();
  const guest = Promise.withResolvers<void>();
  f.state.guestWait = guest.promise;
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {client, result} = mountCheckout();
  try {
    await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
    await visitCheckoutReturn(`stripe_checkout=cancel&dmx_checkout=${operationId}`);
  } finally { await act(async () => guest.resolve()); }
  await waitForOrderState(client, 'awaiting_payment');
  const [marker] = loadStripeCheckoutMarkers(markerStorage);
  assert.ok(marker.completedAt && marker.cancelledAt);
  assert.deepEqual(result.current.orders, []);
  assert.equal(result.current.reveal, null);
  assert.equal(orderPollDelay(client), false);
});

test('Back and Forward recover cancellation then success for one mounted DMX checkout', async () => {
  const f = fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {client, result} = mountCheckout();
  await waitForOrderState(client, 'awaiting_payment');
  window.history.pushState({step: 1}, '', `${ROUTE}?keep=1&stripe_checkout=cancel&dmx_checkout=${operationId}#cards`);
  window.history.pushState({step: 2}, '', `${ROUTE}?keep=2&stripe_checkout=success&session_id=${SESSION}&dmx_checkout=${operationId}#cards`);
  const traverse = (direction: 'back' | 'forward') => act(async () => {
    const navigated = new Promise<void>(resolve => window.addEventListener('popstate', () => resolve(), {once: true}));
    window.history[direction]();
    await navigated;
  });
  await traverse('back');
  assert.equal(window.location.href, `https://mons.shop${ROUTE}?keep=1#cards`);
  assert.deepEqual(window.history.state, {step: 1});
  assert.ok(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt);
  assert.equal(orderPollDelay(client), false);
  await traverse('forward');
  assert.equal(window.location.href, `https://mons.shop${ROUTE}?keep=2#cards`);
  assert.deepEqual(window.history.state, {step: 2});
  assert.equal(result.current.reveal?.key, SESSION);
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  const [marker] = loadStripeCheckoutMarkers(markerStorage);
  assert.equal(marker.status, 'completed');
  assert.equal(marker.cancelledAt, undefined);
  assert.equal(orderPollDelay(client), 10_000);
  await traverse('back');
  await traverse('forward');
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), [marker]);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

for (const success of [true, false]) test(`a remount during guest validation picks up a delayed ${success ? 'payment' : 'cancellation'} without focus`, async () => {
  const f = fixture();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  const cancel = `stripe_checkout=cancel&dmx_checkout=${operationId}`;
  seedMarker(SESSION, SUBJECT, {operationId});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  if (success) {
    const previous = mountCheckout();
    await visitCheckoutReturn(cancel);
    await waitFor(() => assert.ok(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt));
    previous.unmount();
  }
  seedSession();
  const gate = Promise.withResolvers<void>();
  f.state.guestWait = gate.promise;
  const first = mountCheckout();
  await visitCheckoutReturn(success ? `stripe_checkout=success&session_id=${SESSION}` : cancel);
  first.unmount();
  const {client, result} = mountCheckout(first.client);
  await act(async () => gate.resolve());
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(Boolean(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt), !success);
  await waitFor(() => assert.equal(result.current.hasSavedOrders, success));
  assert.equal(orderPollDelay(client), success ? 10_000 : false);
});

test('a late checkout response cannot replay a cancellation over a payment awaiting guest validation', async t => {
  const f = fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  const later = 'cs_test_later';
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}, {sessionId: later, quantity: 1, state: 'expired'}];
  const blocked = t.mock.method(markerStorage, 'getItem', () => { throw new Error('Storage unavailable'); });
  const first = mountCheckout();
  await visitCheckoutReturn(`stripe_checkout=cancel&dmx_checkout=${operationId}`);
  await waitFor(() => assert.equal(first.client.isFetching(), 0));
  f.state.checkout = {id: later, url: `https://checkout.stripe.com/c/pay/${later}`, livemode: false};
  const finish = await unmountDuringCheckout(f, first);

  dmxGuestSessionTestHooks.resetValidation();
  const guest = Promise.withResolvers<void>();
  f.state.guestWait = guest.promise;
  const {client, result} = mountReturningCheckout();
  blocked.mock.restore();
  await finish();
  await act(async () => guest.resolve());
  await waitForOrderState(client, 'awaiting_payment');
  assert.deepEqual(result.current.orders.map(order => order.sessionId), [SESSION]);
  assert.equal(orderPollDelay(client), 10_000);
  const saved = loadStripeCheckoutMarkers(markerStorage);
  assert.ok(saved.some(marker => marker.sessionId === later));
  const paid = saved.find(marker => marker.sessionId === SESSION);
  assert.equal(paid?.status, 'completed');
  assert.equal(paid?.cancelledAt, undefined);
});

test('a markerless cancellation cannot affect an order that appears after remount', async () => {
  fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  const first = mountCheckout();
  await visitCheckoutReturn(`stripe_checkout=cancel&dmx_checkout=${operationId}`);
  await waitFor(() => assert.equal(first.client.isFetching(), 0));
  first.unmount();
  seedMarker(SESSION, SUBJECT, {operationId});
  const next = mountCheckout();
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  assert.equal(next.result.current.hasSavedOrders, true);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt, undefined);
});

test('a delayed cancellation preserves a checkout discovered on remount while storage is unreadable', async t => {
  const f = fixture();
  seedSession();
  const gate = Promise.withResolvers<void>();
  f.state.guestWait = gate.promise;
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  const first = mountCheckout();
  await visitCheckoutReturn(`stripe_checkout=cancel&dmx_checkout=${operationId}`);
  first.unmount();
  const later = 'cs_test_other_tab';
  seedMarker(later);
  f.state.orders = [SESSION, later].map(sessionId => ({sessionId, quantity: 2, state: 'awaiting_payment'}));
  const {result, client} = mountCheckout(first.client);
  const blocked = t.mock.method(markerStorage, 'getItem', () => { throw new Error('Storage unavailable'); });
  await act(async () => gate.resolve());
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.deepEqual(result.current.orders.map(order => order.sessionId), [later]);
  assert.equal(orderPollDelay(client), 10_000);
  blocked.mock.restore();
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  const saved = loadStripeCheckoutMarkers(markerStorage);
  assert.ok(saved.find(marker => marker.sessionId === SESSION)?.cancelledAt);
  assert.equal(saved.find(marker => marker.sessionId === later)?.cancelledAt, undefined);
});

async function cancelWithFullStorage(t: TestContext) {
  const f = fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const checkout = mountCheckout();
  await waitForOrderState(checkout.client, 'awaiting_payment');
  const writes = t.mock.method(markerStorage, 'setItem', () => { throw new Error('Storage full'); });
  await visitCheckoutReturn(`stripe_checkout=cancel&dmx_checkout=${operationId}`);
  assert.equal(orderPollDelay(checkout.client), false);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt, undefined);
  writes.mock.restore();
  return {f, ...checkout};
}

for (const focus of [false, true]) test(`payment supersedes a tab cancellation recovered during guest validation ${focus ? 'with' : 'without'} focus`, async t => {
  const {f, unmount} = await cancelWithFullStorage(t);
  unmount();
  captureNavigation(redirects);
  dmxGuestSessionTestHooks.resetValidation();
  const gate = Promise.withResolvers<void>();
  f.state.guestWait = gate.promise;
  const read = blockTabReads(t);
  const {client, result} = mountReturningCheckout();
  read.mock.restore();
  if (focus) await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  await act(async () => gate.resolve());
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(orderPollDelay(client), 10_000);
  assert.equal(result.current.hasSavedOrders, true);
  const [marker] = loadStripeCheckoutMarkers(markerStorage);
  assert.equal(marker.status, 'completed');
  assert.equal(marker.cancelledAt, undefined);
  assert.equal(dom.window.sessionStorage.length, 0);
});

test('DMX replays a failed cancellation write and a later payment in order after a read outage', async t => {
  const {client} = await cancelWithFullStorage(t);
  const reads = t.mock.method(markerStorage, 'getItem', () => { throw new Error('Storage unavailable'); });
  await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(orderPollDelay(client), 10_000);
  reads.mock.restore();
  await act(async () => window.dispatchEvent(new dom.window.Event('focus')));
  const [marker] = loadStripeCheckoutMarkers(markerStorage);
  assert.equal(marker.status, 'completed');
  assert.equal(marker.cancelledAt, undefined);
  assert.equal(orderPollDelay(client), 10_000);
});

test('a valid payment after a clock correction supersedes an earlier cancellation', async t => {
  const f = fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {client} = mountCheckout();
  await waitForOrderState(client, 'awaiting_payment');
  await visitCheckoutReturn(`stripe_checkout=cancel&dmx_checkout=${operationId}`);
  assert.equal(orderPollDelay(client), false);
  const corrected = Date.now() - 60_000;
  t.mock.method(Date, 'now', () => corrected);
  await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
  await waitForOrderState(client, 'awaiting_payment');
  const [marker] = loadStripeCheckoutMarkers(markerStorage);
  assert.equal(marker.status, 'completed');
  assert.equal(marker.cancelledAt, undefined);
  assert.equal(orderPollDelay(client), 10_000);
});

test('a successful return clears cancellation and resumes payment polling for an already completed marker', async () => {
  const f = fixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId, createdAt: Date.now() - 130_000});
  completeStripeCheckoutMarker({sessionId: SESSION, authSubject: SUBJECT, completedAt: Date.now() - 130_000}, markerStorage);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=cancel&dmx_checkout=${operationId}`});
  const cancelled = f.mount();
  await waitFor(() => assert.ok(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt));
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].status, 'completed');
  cancelled.view.unmount();
  cancelled.client.clear();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?keep=1&stripe_checkout=success&session_id=${SESSION}&dmx_checkout=${operationId}`});
  const {view, client} = f.mount();
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt, undefined);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].status, 'completed');
  assert.equal(orderPollDelay(client), 10_000);
  assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1`);
});

for (const chainId of [11155111, 1] as const) for (const state of ['awaiting_payment', 'unavailable', 'manual_review']) {
  test(`${chainId} silently recovers an old ${state} checkout through automatic polling`, async t => {
    const f = fixture();
    seedSession();
    const dropId = chainId === 1 ? DMX_MAINNET_STRIPE_DROP_ID : DMX_STRIPE_DROP_ID;
    const sessionId = chainId === 1 ? 'cs_live_background_recovery' : SESSION;
    seedMarker(sessionId, SUBJECT, {dropId, createdAt: Date.now() - 24 * 60 * 60_000});
    f.state.orders = [{sessionId, quantity: 2, state}];
    accelerateRecoveryPolling(t);
    const {view, client} = f.mount(chainId);
    await waitForOrderState(client, state, sessionId);
    assert.equal(orderPollDelay(client), 60_000);
    assert.equal(view.queryByRole('dialog'), null);
    assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
    assert.equal(view.queryByRole('button', {name: 'Check order status again'}), null);
    assert.doesNotMatch(view.container.textContent || '', /payment received|contact support|status is unavailable/i);
    const requests = f.requests.filter(request => request.path === ORDER_PATH).length;
    f.state.orders = [{sessionId, quantity: 2, state: 'ready_to_ship', delivery: delivery({dropId, stripeCheckoutSessionId: sessionId})}];
    await view.findByRole('img', {name: 'Card #777'});
    assert.ok(f.requests.filter(request => request.path === ORDER_PATH).length > requests);
    assert.equal(orderPollDelay(client), false);
    assert.equal(view.queryByRole('dialog'), null);
    assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
    assert.equal(f.connections.mock.callCount(), 0);
  });
}

for (const state of ['awaiting_payment', 'unavailable', 'manual_review', 'missing']) {
  test(`${state} checkout recovery backs off and has a fixed deadline`, async () => {
    const f = fixture();
    seedSession();
    let now = Date.now();
    mock.method(Date, 'now', () => now);
    seedMarker();
    f.state.orders = state === 'missing' ? [] : [{sessionId: SESSION, quantity: 2, state}];
    const {client, refresh} = mountCheckout();
    await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false, type: 'active'})?.state.status, 'success'));
    assert.equal(orderPollDelay(client), state === 'manual_review' ? 60_000 : 10_000);
    now += 2 * 60_000;
    assert.equal(orderPollDelay(client), 60_000);
    now += 20 * 60_000;
    await refresh('dmx-stripe-orders');
    assert.equal(orderPollDelay(client), 60_000);
    now += 8 * 60_000;
    assert.equal(orderPollDelay(client), false);
  });
}

test('an omitted saved checkout automatically recovers after the fast polling window', async t => {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {createdAt: Date.now() - 130_000});
  accelerateRecoveryPolling(t);
  const {result, client} = mountCheckout();
  await waitFor(() => assert.ok(result.current.missingOrder && !result.current.loading));
  assert.equal(orderPollDelay(client), 60_000);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  await waitFor(() => assert.equal(result.current.orders[0]?.state, 'allocating'));
  assert.equal(orderPollDelay(client), 10_000);
});

for (const state of ['awaiting_payment', 'unavailable', 'missing']) {
  test(`a cancelled ${state} checkout does not start background recovery`, async () => {
    const f = fixture();
    seedSession();
    const operationId = '123e4567-e89b-42d3-a456-426614174010';
    seedMarker(SESSION, SUBJECT, {operationId});
    dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=cancel&dmx_checkout=${operationId}`});
    f.state.orders = state === 'missing' ? [] : [{sessionId: SESSION, quantity: 2, state}];
    const {client} = mountCheckout();
    await waitFor(() => assert.ok(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt));
    await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false, type: 'active'})?.state.status, 'success'));
    assert.equal(orderPollDelay(client), false);
  });
}

test('verified expired attempts are hidden and stop polling', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'expired'}];
  const {view, client} = f.mount();
  await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false})?.state.status, 'success'));
  await waitFor(() => assert.equal(view.queryByRole('region', {name: 'Shipments'}), null));
  assert.equal(orderPollDelay(client), false);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1);
});

test('history recovers a later fulfilled order after unverified payment polling has stopped', async () => {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {createdAt: Date.now() - 130_000});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await waitForOrderState(client, 'awaiting_payment');
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
  const later = Date.now() + 31 * 60_000;
  mock.method(Date, 'now', () => later);
  assert.equal(orderPollDelay(client), false);
  f.state.history = [delivery({orderRevision: {checkout: 3, delivery: 1}})];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-shipments']}); });
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(view.queryByText('Awaiting payment confirmation'), null);
});

test('saved markers stay scoped to the anonymous buyer and completed shipments recover without markers', async () => {
  const f = fixture();
  seedSession();
  seedMarker('cs_test_other_buyer', OTHER_SUBJECT);
  f.state.history = [delivery(), delivery({dropId: 'card_nft_2', deliveryId: 100, stripeCheckoutSessionId: 'cs_test_other_drop'})];
  const {view} = f.mount();
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 1);
  assert.equal(f.requests.some(request => request.path === ORDER_PATH), false);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  assert.equal(view.queryByText('cs_test_other_buyer'), null);
});

for (const marker of ['stripe_checkout=cancel&session_id=cs_test_cancelled', 'stripe_checkout=success']) {
  test(`${marker.startsWith('stripe_checkout=cancel') ? 'cancellation' : 'unverified success'} does not create a private order request`, async () => {
    const f = fixture();
    seedSession();
    dom.reconfigure({url: `https://mons.shop${ROUTE}?keep=1&${marker}#cards`});
    const {view} = f.mount();
    await view.findByRole('button', {name: /Checkout/});
    await waitFor(() => assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1#cards`));
    assert.equal(f.requests.some(request => request.path === ORDER_PATH || request.path === '/api/checkout/session'), false);
    assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  });
}

test('a live-mode checkout response is rejected without navigation or a saved testnet order', async () => {
  const f = fixture();
  f.state.checkout = {id: 'cs_live_unexpected', url: 'https://checkout.stripe.com/c/pay/cs_live_unexpected', livemode: true};
  const {view} = f.mount();
  fireEvent.click(await view.findByRole('button', {name: /Checkout.*\$1\.25/}));
  await waitFor(() => assert.ok(f.toasts.some(message => message.includes('unexpected payment mode'))));
  assert.deepEqual(redirects, []);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  assert.equal(f.connections.mock.callCount(), 0);
});

function mainnetFixture() {
  const f = fixture();
  dom.reconfigure({url: `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}`});
  f.state.mainnetConfig = {...f.state.mainnetConfig, saleOpen: true, stripeCheckout: {enabled: true, unitAmountCents: 19900}};
  f.state.checkout = {id: 'cs_live_dmx_mainnet', url: 'https://checkout.stripe.com/c/pay/cs_live_dmx_mainnet', livemode: true};
  return f;
}

for (const outcome of ['open', 'price changed', 'low stock', 'sold out', 'paused', 'hidden', 'checkout disabled'] as const) {
  test(`a first-paint mainnet checkout validates the ${outcome} sale before creating a session`, async () => {
    const f = mainnetFixture();
    const gate = Promise.withResolvers<void>();
    f.state.mainnetConfigWait = gate.promise;
    f.state.mainnetConfig = {...f.state.mainnetConfig,
      remaining: outcome === 'low stock' ? 1 : outcome === 'sold out' ? 0 : 499,
      saleOpen: outcome !== 'paused', storefrontVisible: outcome !== 'hidden',
      stripeCheckout: {enabled: outcome !== 'checkout disabled', unitAmountCents: outcome === 'price changed' ? 20000 : 19900}};
    const {view} = f.mount(1);
    const slider = view.getByRole('slider');
    const checkout = view.getByRole('button', {name: /Checkout.*\$199\.00/});
    assert.equal(slider.hasAttribute('disabled'), false);
    assert.equal(checkout.hasAttribute('disabled'), false);
    assert.equal(view.getByRole('button', {name: /Mint.*0\.13 ETH/}).hasAttribute('disabled'), false);
    fireEvent.change(slider, {target: {value: '3'}});
    assert.match(checkout.textContent || '', /\$597\.00/);
    fireEvent.click(checkout);
    assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
    await act(async () => gate.resolve());
    if (outcome === 'open') {
      await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
      assert.equal(f.requests.find(request => request.path === '/api/checkout/session')?.body.quantity, 3);
    } else {
      await waitFor(() => assert.ok(f.toasts.some(message => /price changed|quantity is no longer|unavailable/.test(message))));
      assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
      assert.deepEqual(redirects, []);
    }
    assert.equal(f.connections.mock.callCount(), 0);
  });
}

test('mainnet checkout uses the live guest flow and its configured USD 199 unit price', async () => {
  const f = mainnetFixture();
  const {view} = f.mount(1);
  fireEvent.change(await view.findByRole('slider'), {target: {value: '3'}});
  const checkout = await view.findByRole('button', {name: /Checkout/});
  assert.match(checkout.textContent || '', /\$597/);
  assert.ok(view.getByText('0.39 ETH', {exact: true}));
  fireEvent.click(checkout);
  await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
  const calls = f.requests.filter(request => request.path === '/api/checkout/session');
  assert.equal(calls.length, 1);
  const operationId = calls[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER)!;
  assert.deepEqual(calls[0].body, {dropId: DMX_MAINNET_STRIPE_DROP_ID, quantity: 3,
    returnUrl: `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}?dmx_checkout=${operationId}`});
  assert.equal(calls[0].headers.get(DMX_STRIPE_QUOTE_HEADER), '19900');
  assert.equal(calls[0].headers.get(DMX_CHECKOUT_GUEST_HEADER), SUBJECT);
  assert.equal(calls[0].headers.get('authorization'), null);
  assert.equal(calls[0].credentials, 'same-origin');
  assert.equal(f.connections.mock.callCount(), 0);
  assert.ok(f.requests.some(request => request.path === '/api/auth/dmx/session'));
  assert.equal(f.requests.some(request => request.path === '/api/auth/anonymous/session'), false);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(marker => ({dropId: marker.dropId, sessionId: marker.sessionId})),
    [{dropId: DMX_MAINNET_STRIPE_DROP_ID, sessionId: 'cs_live_dmx_mainnet'}]);
});

test('a DMX checkout without a return URL uses the requesting origin and rejects another port', async () => {
  const f = mainnetFixture();
  const origin = 'http://localhost:5173';
  dom.reconfigure({url: `${origin}/${DMX_MAINNET_STRIPE_DROP_ID}?keep=1#cards`});
  const request = {dropId: DMX_MAINNET_STRIPE_DROP_ID, quantity: 1};
  const operationId = crypto.randomUUID();
  const url = `${origin}/?stripe_checkout=success&session_id=${f.state.checkout.id}`;
  f.state.checkout.url = url;
  const session = await createStripeCheckoutSession(request, operationId);
  assert.equal(session.url, url);
  assert.equal(f.requests.find(call => call.path === '/api/checkout/session')?.body.returnUrl, origin);
  f.state.checkout.url = url.replace('5173', '5174');
  await assert.rejects(createStripeCheckoutSession(request, operationId), /Invalid Stripe checkout session response/);
});

for (const matches of [true, false]) {
  test(`a completed localhost checkout ${matches ? 'returns to the original DMX page' : 'rejects another session'}`, async () => {
    const f = mainnetFixture();
    dom.reconfigure({url: `http://localhost:5173/${DMX_MAINNET_STRIPE_DROP_ID}`});
    const pending = Promise.withResolvers<void>();
    f.state.checkoutWait = pending.promise;
    const {view} = f.mount(1);
    fireEvent.click(await view.findByRole('button', {name: /Checkout/}));
    const call = await waitFor(() => {
      const checkout = f.requests.find(request => request.path === '/api/checkout/session');
      assert.ok(checkout);
      return checkout;
    });
    const sessionId = matches ? f.state.checkout.id : 'cs_live_other';
    f.state.checkout.url = `${call.body.returnUrl}&stripe_checkout=success&session_id=${sessionId}`;
    await act(async () => pending.resolve());
    if (matches) {
      await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
      assert.equal(loadStripeCheckoutMarkers(markerStorage)[0]?.sessionId, sessionId);
    } else {
      await waitFor(() => assert.ok(f.toasts.includes('Invalid Stripe checkout session response')));
      assert.deepEqual(redirects, []);
      assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
    }
  });
}

test('a stale mainnet Checkout button checks visibility before creating a live session', async () => {
  const f = mainnetFixture();
  const {view} = f.mount(1);
  await view.findByText(mintAvailabilityText('499 left'));
  const button = view.getByRole('button', {name: /Checkout/});
  f.state.mainnetConfig.storefrontVisible = false;
  fireEvent.click(button);
  await view.findByText('Mint unavailable');
  assert.equal(view.queryByRole('button', {name: /Checkout/}), null);
  await waitFor(() => assert.ok(f.toasts.includes('Card checkout is unavailable.')));
  assert.ok(!f.requests.some(request => request.path === '/api/checkout/session'));
  assert.deepEqual(redirects, []);
});

for (const pending of ['guest credentials', 'session response'] as const) {
  test(`hiding the mainnet storefront cancels checkout while awaiting ${pending}`, async () => {
    const f = mainnetFixture();
    const open = f.state.mainnetConfig;
    const gate = Promise.withResolvers<void>();
    if (pending === 'guest credentials') f.state.guestWait = gate.promise;
    else f.state.checkoutWait = gate.promise;
    const {view, client} = f.mount(1);
    const queryKey = ['dmx-sale', 'config', 1];
    const checkoutRequests = () => f.requests.filter(request => request.path === '/api/checkout/session');
    await view.findByText(mintAvailabilityText('499 left'));
    fireEvent.click(view.getByRole('button', {name: /Checkout/}));
    if (pending === 'guest credentials') {
      await waitFor(() => assert.equal(client.getQueryState(queryKey)?.dataUpdateCount, 2));
      assert.equal(checkoutRequests().length, 0);
    } else {
      await waitFor(() => assert.equal(checkoutRequests().length, 1));
    }
    f.state.mainnetConfig = {...open, storefrontVisible: false, controllerAddress: null, saleOpen: false, priceWei: '0', remaining: 0, stripeCheckout: undefined};
    await act(async () => {await client.refetchQueries({queryKey});});
    await view.findByText('Mint unavailable');
    f.state.mainnetConfig = open;
    await act(async () => {await client.refetchQueries({queryKey});});
    await view.findByText(mintAvailabilityText('499 left'));
    await act(async () => gate.resolve());
    assert.deepEqual(redirects, []);
    if (pending === 'guest credentials') {
      assert.equal(checkoutRequests().length, 0);
      fireEvent.click(view.getByRole('button', {name: /Checkout/}));
      await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
      assert.equal(checkoutRequests().length, 1);
    } else {
      const id = f.state.checkout.id;
      assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(marker => [marker.sessionId, marker.authSubject]), [[id, SUBJECT]]);
      view.unmount();
      f.state.orders = [{sessionId: id, quantity: 1, state: 'awaiting_payment'}];
      await waitForOrderState(f.mount(1).client, 'awaiting_payment', id);
      assert.equal(checkoutRequests().length, 1);
    }
  });
}

for (const chainId of [11155111, 1] as const) {
  test(`DMX ${chainId} cancels a waiting redirect if the sale pauses while an earlier checkout settles`, async t => {
    const f = chainId === 1 ? mainnetFixture() : fixture();
    const first = Promise.withResolvers<void>();
    t.after(() => first.resolve());
    f.state.checkoutWait = first.promise;
    const earlier = f.mount(chainId);
    await earlier.view.findByText(mintAvailabilityText('499 left'));
    fireEvent.click(earlier.view.getByRole('button', { name: /Checkout/ }));
    await waitFor(() => assert.ok(f.requests.some(request => request.path === '/api/checkout/session')));
    earlier.view.unmount();

    f.state.checkoutWait = null;
    const { view, client } = f.mount(chainId);
    await view.findByText(mintAvailabilityText('499 left'));
    fireEvent.click(view.getByRole('button', { name: /Checkout/ }));
    await waitFor(() => assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1));
    assert.deepEqual(redirects, []);

    const sale = chainId === 1 ? f.state.mainnetConfig : f.state.config;
    sale.saleOpen = false;
    await act(async () => { await client.refetchQueries({ queryKey: ['dmx-sale', 'config', chainId] }); });
    await view.findByText('Minting is paused');
    f.state.checkout = { ...f.state.checkout, id: f.state.checkout.id + '_earlier', url: f.state.checkout.url + '_earlier' };
    await act(async () => first.resolve());
    await waitFor(() => assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 2));
    assert.deepEqual(redirects, []);
    assert.ok(f.toasts.includes('Card checkout is unavailable.'));
  });
}

test('a mainnet pause before redirect preserves the created checkout on retry', async () => {
  const f = mainnetFixture();
  const gate = Promise.withResolvers<void>();
  f.state.checkoutWait = gate.promise;
  const {view, client} = f.mount(1);
  const calls = () => f.requests.filter(request => request.path === '/api/checkout/session');
  const refresh = () => act(async () => {await client.refetchQueries({queryKey: ['dmx-sale', 'config', 1]});});
  await view.findByText(mintAvailabilityText('499 left'));
  fireEvent.click(view.getByRole('button', {name: /Checkout/}));
  await waitFor(() => assert.equal(calls().length, 1));
  f.state.mainnetConfig.stripeCheckout!.enabled = false;
  await refresh();
  await act(async () => gate.resolve());
  assert.deepEqual(redirects, []);
  f.state.mainnetConfig.stripeCheckout!.enabled = true;
  await refresh();
  fireEvent.click(await view.findByRole('button', {name: /Checkout/}));
  await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
  assert.equal(calls().length, 2);
  assert.equal(calls()[1].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), calls()[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
  assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1);
});

for (const closedBy of ['controller', 'stripe'] as const) test(`mainnet checkout cannot start when ${closedBy} admission is closed`, async () => {
  const f = mainnetFixture();
  if (closedBy === 'controller') f.state.mainnetConfig.saleOpen = false;
  else f.state.mainnetConfig.stripeCheckout!.enabled = false;
  const {view, client} = f.mount(1);
  await waitFor(() => assert.equal(client.getQueryData<DmxSaleConfig>(['dmx-sale', 'config', 1])?.chainId, 1));
  assert.equal(view.queryByRole('button', {name: /Checkout/}), null);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
  assert.deepEqual(redirects, []);
});

test('mainnet rejects a test-mode checkout response without redirecting or saving an order', async () => {
  const f = mainnetFixture();
  f.state.checkout = {id: SESSION, url: CHECKOUT_URL, livemode: false};
  const {view} = f.mount(1);
  fireEvent.click(await view.findByRole('button', {name: /Checkout/}));
  await waitFor(() => assert.ok(f.toasts.some(message => message.includes('unexpected payment mode'))));
  assert.deepEqual(redirects, []);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
});

test('mainnet return and shipment recovery stay separate from cached Sepolia orders', async () => {
  const f = mainnetFixture();
  seedSession();
  seedMarker();
  const mainnetSession = 'cs_live_dmx_mainnet';
  seedMarker(mainnetSession, SUBJECT, {dropId: DMX_MAINNET_STRIPE_DROP_ID});
  const mainnetDelivery = delivery({dropId: DMX_MAINNET_STRIPE_DROP_ID, deliveryId: 84,
    stripeCheckoutSessionId: mainnetSession, items: [{kind: 'dude', refId: 17}, {kind: 'dude', refId: 23}]});
  f.state.orders = [{sessionId: mainnetSession, quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]},
    {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  f.state.history = [delivery()];
  dom.reconfigure({url: `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}?keep=1&stripe_checkout=success&session_id=${mainnetSession}`});
  const {view, client, changeChain} = f.mount(1);
  assert.ok(await view.findByRole('dialog', {name: 'Divination Machina X vending machine'}));
  await view.findByRole('img', {name: 'Card #17'});
  assert.equal(view.queryByRole('img', {name: 'Card #777'}), null);
  assert.equal(dom.window.location.href, `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}?keep=1`);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).find(marker => marker.sessionId === mainnetSession)?.status, 'completed');
  assert.deepEqual(f.requests.find(request => request.path === ORDER_PATH)!.body, {sessionIds: [mainnetSession], chainId: 1});
  assert.equal(f.requests.find(request => request.path === HISTORY_PATH)!.body.chainId, 1);
  f.state.orders[0] = {sessionId: mainnetSession, quantity: 2, state: 'ready_to_ship', delivery: mainnetDelivery};
  f.state.history = [mainnetDelivery, delivery()];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders', 1]}); });
  await view.findByRole('img', {name: 'Card #17'});
  await view.findByText('Preparing');
  changeChain(11155111);
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(view.queryByRole('img', {name: 'Card #17'}), null);
  changeChain(1);
  await view.findByRole('img', {name: 'Card #17'});
  await view.findByText('Preparing');
  assert.equal(view.queryByRole('img', {name: 'Card #777'}), null);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('a testnet return on the mainnet route cannot complete or query a testnet order', async () => {
  const f = mainnetFixture();
  seedSession();
  seedMarker();
  dom.reconfigure({url: `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}?stripe_checkout=success&session_id=${SESSION}`});
  const {view} = f.mount(1);
  await view.findByRole('button', {name: /Checkout/});
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].status, 'started');
  assert.equal(f.requests.some(request => request.path === ORDER_PATH), false);
  assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
});

test('mainnet cancellation does not hide a Sepolia attempt with the same operation id', async () => {
  const f = mainnetFixture();
  seedSession();
  const operationId = '123e4567-e89b-42d3-a456-426614174010';
  seedMarker(SESSION, SUBJECT, {operationId});
  seedMarker('cs_live_dmx_mainnet', SUBJECT, {operationId, dropId: DMX_MAINNET_STRIPE_DROP_ID});
  dom.reconfigure({url: `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}?stripe_checkout=cancel&dmx_checkout=${operationId}`});
  const {view} = f.mount(1);
  await view.findByRole('button', {name: /Checkout/});
  await waitFor(() => assert.ok(loadStripeCheckoutMarkers(markerStorage).find(marker => marker.sessionId === 'cs_live_dmx_mainnet')?.cancelledAt));
  assert.equal(loadStripeCheckoutMarkers(markerStorage).find(marker => marker.sessionId === SESSION)?.cancelledAt, undefined);
});

test('a fragment change during DMX checkout keeps the pending session and redirects once', async () => {
  const f = fixture();
  const response = Promise.withResolvers<void>();
  f.state.checkoutWait = response.promise;
  const {view} = f.mount();
  const button = await view.findByRole('button', {name: /Checkout.*\$1\.25/});
  fireEvent.click(button);
  await waitFor(() => assert.equal(f.requests.filter(request => request.path === '/api/checkout/session').length, 1));
  act(() => {
    window.history.pushState(null, '', '#inventory');
    window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  const busy = button.hasAttribute('disabled');
  await act(async () => response.resolve());
  assert.equal(busy, true);
  await waitFor(() => assert.deepEqual(redirects, [CHECKOUT_URL]));
});

test('leaving mainnet while checkout is pending saves its result without a late live-payment redirect', async () => {
  const f = mainnetFixture();
  let release!: () => void;
  f.state.checkoutWait = new Promise<void>(resolve => { release = resolve; });
  const {view, changeChain} = f.mount(1);
  fireEvent.click(await view.findByRole('button', {name: /Checkout/}));
  await waitFor(() => assert.equal(f.requests.filter(request => request.path === '/api/checkout/session').length, 1));
  changeChain(11155111);
  await act(async () => { release(); await f.state.checkoutWait; });
  await waitFor(() => assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1));
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].dropId, DMX_MAINNET_STRIPE_DROP_ID);
  assert.deepEqual(redirects, []);
});

let checkoutRecoveryTime = 1_800_000_000_000;
for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} blocks a second checkout and automatic reload during slow Stripe navigation`, async t => {
    const f = chainId === 1 ? mainnetFixture() : fixture();
    const {view} = f.mount(chainId);
    const button = await view.findByRole('button', {name: chainId === 1 ? /Checkout.*\$199/ : /Checkout.*\$1\.25/});
    fireEvent.click(button);
    await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
    act(() => window.dispatchEvent(new dom.window.PageTransitionEvent('pageshow', {persisted: false})));
    assert.ok(button.hasAttribute('disabled'));
    await act(async () => { fireEvent.click(button); });
    assert.equal(f.requests.filter(request => request.path === '/api/checkout/session').length, 1);
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: checkoutRecoveryTime += 120_000});
    let reloads = 0;
    const cancelRecovery = scheduleRouteReload(() => { reloads++; });
    try {
      t.mock.timers.tick(30_000);
      assert.equal(reloads, 0);
      act(() => window.dispatchEvent(chainId === 1
        ? new dom.window.PageTransitionEvent('pageshow', {persisted: true})
        : new dom.window.Event('popstate')));
      assert.equal(button.hasAttribute('disabled'), false);
      t.mock.timers.tick(1_000);
      assert.equal(reloads, 1);
    } finally {
      cancelRecovery();
    }
  });
}

test('DMX retries a failed Stripe navigation with the original checkout operation', async () => {
  const f = mainnetFixture();
  const redirect = mock.method(window.location, 'assign', () => { throw new Error('Navigation blocked'); });
  const {view} = f.mount(1);
  const button = await view.findByRole('button', {name: /Checkout.*\$199/});
  fireEvent.click(button);
  await waitFor(() => assert.deepEqual(f.toasts, ['Navigation blocked']));
  assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1);
  assert.equal(button.hasAttribute('disabled'), false);
  redirect.mock.restore();
  fireEvent.click(button);
  await waitFor(() => assert.deepEqual(redirects, [f.state.checkout.url]));
  const calls = f.requests.filter(request => request.path === '/api/checkout/session');
  assert.equal(calls.length, 2);
  assert.equal(calls[1].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER), calls[0].headers.get(STRIPE_CHECKOUT_OPERATION_HEADER));
});

for (const outcome of ['saved', 'invalid'] as const) {
  test(`root recovery waits for an unmounted DMX checkout result to be ${outcome}`, async t => {
    const f = mainnetFixture();
    seedSession();
    const response = Promise.withResolvers<void>();
    f.state.checkoutWait = response.promise;
    if (outcome === 'invalid') f.state.checkout.livemode = false;
    const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
    clients.add(client);
    const {result, unmount} = renderHook(() => useDmxStripeCheckout(1, f.state.mainnetConfig, () => {}), {
      wrapper: ({children}: {children: ReactNode}) => createElement(QueryClientProvider, {client}, children),
    });
    let checkout!: Promise<void>;
    await act(async () => { checkout = result.current.start(1); });
    await waitFor(() => assert.equal(f.requests.filter(request => request.path === '/api/checkout/session').length, 1));
    unmount();
    t.mock.timers.enable({apis: ['setTimeout', 'Date'], now: checkoutRecoveryTime += 120_000});
    let reloads = 0;
    const cancelRecovery = scheduleRouteReload(() => { reloads++; });
    try {
      t.mock.timers.tick(1_000);
      assert.equal(reloads, 0);
      assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
      await act(async () => { response.resolve(); await checkout; });
      assert.deepEqual(loadStripeCheckoutMarkers(markerStorage).map(marker => marker.sessionId),
        outcome === 'saved' ? [f.state.checkout.id] : []);
      assert.deepEqual(redirects, []);
      t.mock.timers.tick(1_000);
      assert.equal(reloads, 1);
    } finally {
      cancelRecovery();
      await act(async () => { response.resolve(); await checkout; });
    }
  });
}

function mountReturningCheckout(client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})) {
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  return mountCheckout(client);
}

function holdOrderReads() {
  const gate = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), dom.window.location.origin).pathname === ORDER_PATH) await gate.promise;
    return fetch(input, init);
  });
  return () => act(async () => gate.resolve());
}

test('a same-network order outside the lookup invalidates the batch and a partial retry recovers', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  seedMarker('cs_test_pending');
  const other = 'cs_test_other_buyer';
  seedMarker(other, OTHER_SUBJECT);
  f.state.history = [delivery({deliveryId: 41, stripeCheckoutSessionId: 'cs_test_previous'})];
  f.state.orders = [
    {sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [15, 23]},
    {sessionId: other, quantity: 2, state: 'ready_to_ship', delivery: delivery({stripeCheckoutSessionId: other})},
  ];
  const fetch = globalThis.fetch;
  const mixed = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    return String(input).endsWith(ORDER_PATH) ? Response.json({orders: f.state.orders}) : response;
  });
  const client = new QueryClient({defaultOptions: {queries: {retryDelay: 0, gcTime: Infinity}}});
  const {result} = mountReturningCheckout(client);
  await waitFor(() => assert.ok(result.current.reveal?.retryOrder));
  const reads = f.requests.filter(request => request.path === ORDER_PATH);
  assert.equal(reads.length, 2);
  for (const read of reads) assert.deepEqual(read.body, {sessionIds: [SESSION, 'cs_test_pending']});
  assert.equal(result.current.orders.length, 0);
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [41]);

  mixed.mock.restore();
  act(() => result.current.reveal?.retryOrder?.());
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23]));
  assert.deepEqual(result.current.orders.map(order => order.sessionId), [SESSION]);
  assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [41]);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('a missing preview pauses dispensing and an omitted checkout revokes its cards even with cached shipment history', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const other = 'cs_test_neighbor';
  seedMarker(other);
  const neighbor = {sessionId: other, quantity: 2, state: 'manual_review'};
  f.state.orders = [neighbor, {sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [15, 23]}];
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23]));

  f.state.orders = [neighbor, {sessionId: SESSION, quantity: 2, state: 'allocating'}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.reveal?.assignmentUncertain, true));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  f.state.history = [delivery({orderRevision: {checkout: 3, delivery: 1}})];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));

  f.state.orders = [neighbor];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.ok(result.current.reveal?.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.equal(result.current.reveal?.assignmentUncertain, false);
  assert.deepEqual(result.current.orders.map(order => order.sessionId), [other]);

  f.state.orders.push({sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()});
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
  assert.equal(result.current.reveal?.error, undefined);
});

test('verified history can recover a pending lookup but cannot shorten a known checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const short = delivery({items: [{kind: 'dude', refId: 12}]});
  f.state.history = [short];
  const release = holdOrderReads();
  const {result, refresh} = mountReturningCheckout();
  try {
    await waitFor(() => assert.equal(result.current.history.orders.length, 1));
    assert.equal(result.current.deliveries.length, 0);
    assert.equal(result.current.reveal?.quantity, 2);
    assert.deepEqual(result.current.reveal?.cardIds, []);
    f.state.history = [delivery({orderRevision: {checkout: 2, delivery: 1}})];
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
    f.state.orders = [{sessionId: SESSION, quantity: 3, state: 'allocating', revision: {checkout: 1, delivery: 0}, assignment: 'none'}];
  } finally {
    await release();
  }
  await waitFor(() => assert.equal(result.current.reveal?.quantity, 3));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  const confirmed = delivery({items: [15, 23, 50].map(refId => ({kind: 'dude', refId}))});
  f.state.orders = [{sessionId: SESSION, quantity: 3, state: 'ready_to_ship', revision: {checkout: 3, delivery: 1}, assignment: 'confirmed', delivery: confirmed}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23, 50]));
});

test('the machine and shipments agree when shipment history conflicts with the checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const stale = delivery({items: [{kind: 'dude', refId: 21}, {kind: 'dude', refId: 22}],
    fulfillmentStatus: 'Shipped', fulfillmentUpdatedAt: 123, fulfillmentTrackingCode: 'tracking-42'});
  f.state.history = [stale, {...stale, deliveryId: 41}];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => assert.equal(result.current.deliveries.length, 1));
  assert.equal(result.current.deliveries[0].fulfillmentTrackingCode, undefined);
  assert.deepEqual(result.current.deliveries.map(order => [order.deliveryId, order.items]), [[42, delivery().items]]);
  assert.deepEqual(result.current.reveal?.cardIds, [777, 2]);

  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.orders[0].state, 'awaiting_payment'));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries, []);

  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [15, 23]}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23]));
  assert.deepEqual(result.current.deliveries, []);
  assert.deepEqual(result.current.orders[0].provisionalCardIds, [15, 23]);
  for (const state of ['expired', 'manual_review']) {
    f.state.orders = [{sessionId: SESSION, quantity: 2, state}];
    await refresh('dmx-stripe-orders');
    await waitFor(() => assert.ok(result.current.reveal?.error));
    assert.deepEqual(result.current.reveal?.cardIds, []);
    assert.deepEqual(result.current.deliveries, []);
  }
});

for (const prior of ['completed', 'pending', 'future-dated'] as const) test(`a same-page return requires a new assignment lookup with a prior ${prior} read`, async t => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 18]}];
  const {client, result} = mountCheckout();
  await waitFor(() => assert.deepEqual(result.current.orders[0]?.provisionalCardIds, [17, 18]));
  const inFlight = prior === 'pending';
  if (prior === 'future-dated') {
    const corrected = Date.now() - 60_000;
    t.mock.method(Date, 'now', () => corrected);
  }
  const oldRead = Promise.withResolvers<void>();
  const newRead = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let reads = 0;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (new URL(String(input), window.location.origin).pathname !== ORDER_PATH) return fetch(input, init);
    const gate = ++reads === 1 && inFlight ? oldRead : newRead;
    const response = await fetch(input, init);
    await gate.promise;
    return response;
  });
  try {
    const priorLookup = inFlight ? client.invalidateQueries({queryKey: ['dmx-stripe-orders']}) : undefined;
    if (inFlight) await waitFor(() => assert.equal(reads, 1));
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [19, 20]}];
    await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
    assert.deepEqual(result.current.reveal?.cardIds, []);
    await waitFor(() => assert.equal(reads, inFlight ? 2 : 1));
    await act(async () => { oldRead.resolve(); await priorLookup; });
    assert.equal(result.current.resolvingReturn, true);
    assert.equal(result.current.orders[0]?.provisionalCardIds, undefined);
    assert.deepEqual(result.current.reveal?.cardIds, []);
  } finally {
    await act(async () => { oldRead.resolve(); newRead.resolve(); });
  }
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [19, 20]));
  assert.deepEqual(result.current.orders[0].provisionalCardIds, [19, 20]);
  const previousReads = reads;
  await act(async () => window.dispatchEvent(new dom.window.PopStateEvent('popstate')));
  assert.equal(reads, previousReads);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'expired'}];
  await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
  await waitFor(() => assert.ok(result.current.reveal?.error));
  assert.equal(reads, previousReads + 1);
  assert.deepEqual(result.current.reveal?.cardIds, []);
});

test('a same-page return keeps an omitted order out of the reveal while its lookup is pending', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.history = [delivery()];
  const {result} = mountCheckout();
  await waitFor(() => {
    assert.equal(result.current.loading, false);
    assert.equal(result.current.history.orders.length, 1);
    assert.equal(result.current.missingOrder, true);
    assert.deepEqual(result.current.deliveries, []);
  });
  const release = holdOrderReads();
  try {
    await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
    assert.equal(result.current.resolvingReturn, true);
    assert.deepEqual(result.current.reveal?.cardIds, []);
    assert.equal(result.current.reveal?.error, undefined);
    assert.deepEqual(result.current.deliveries, []);
  } finally { await release(); }
  await waitFor(() => assert.ok(result.current.reveal?.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries, []);
});

test('a clean remount cannot reuse an outstanding order read from before the payment return', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const oldRead = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let reads = 0;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (new URL(String(input), window.location.origin).pathname === ORDER_PATH && ++reads === 1) await oldRead.promise;
    return response;
  });
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 18]}];
  const first = mountCheckout();
  try {
    await waitFor(() => assert.equal(reads, 1));
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [19, 20]}];
    await visitCheckoutReturn(`stripe_checkout=success&session_id=${SESSION}`);
    await waitFor(() => assert.deepEqual(first.result.current.reveal?.cardIds, [19, 20]));
    first.unmount();
    const {result} = mountCheckout(first.client);
    await act(async () => oldRead.resolve());
    await waitFor(() => assert.equal(result.current.loading, false));
    assert.deepEqual(result.current.orders[0]?.provisionalCardIds, [19, 20]);
  } finally { oldRead.resolve(); }
});

test('a clean offline remount retains a confirmed delivery before history catches up', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const shipment = delivery();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: shipment}];
  const first = mountReturningCheckout();
  await waitFor(() => assert.deepEqual(first.result.current.deliveries, [shipment]));
  first.unmount();
  onlineManager.setOnline(false);
  try {
    const {result} = mountCheckout(first.client);
    assert.deepEqual(result.current.deliveries, [shipment]);
    assert.equal(result.current.missingOrder, false);
  } finally { await act(async () => onlineManager.setOnline(true)); }
});

test('a remounted return waits for a fresh provisional assignment before showing the cards', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 18]}];
  const previous = mountCheckout(client);
  await waitFor(() => assert.deepEqual(previous.result.current.orders[0]?.provisionalCardIds, [17, 18]));
  previous.unmount();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [19, 20]}];
  const release = holdOrderReads();
  const {result} = mountReturningCheckout(client);
  try {
    await waitFor(() => assert.equal(result.current.orders[0]?.state, 'allocating'));
    assert.equal(result.current.orders[0].provisionalCardIds, undefined);
    assert.deepEqual(result.current.reveal?.cardIds, []);
  } finally { await release(); }
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [19, 20]));
  assert.deepEqual(result.current.orders[0].provisionalCardIds, [19, 20]);
});

for (const [omitted, marker] of [[false, false], [true, false], [true, true]]) {
  const scenario = omitted ? `retry after omission ${marker ? 'with' : 'without'} marker` : 'first lookup without marker';
  test(`newer confirmed history wins when an older preview supplies the quantity (${scenario})`, async () => {
    const {state, requests} = fixture();
    seedSession();
    if (marker) seedMarker();
    const previous = omitted ? mountReturningCheckout() : null;
    if (previous) await waitFor(() => assert.ok(previous.result.current.missingOrder && previous.client.isFetching() === 0));
    const shipment = delivery({orderRevision: {checkout: 3, delivery: 1}});
    state.history = [shipment];
    state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'provisional',
      revision: {checkout: 2, delivery: 0}, provisionalCardIds: [15, 23]}];
    const release = holdOrderReads();
    const {result, client} = previous ?? mountReturningCheckout();
    try {
      if (previous) act(() => result.current.refresh());
      await waitFor(() => assert.equal(result.current.history.orders.length, 1));
      assert.equal(client.isFetching({queryKey: ['dmx-stripe-orders']}), 1);
      if (!marker) assert.equal(result.current.reveal, null);
      assert.deepEqual(result.current.reveal?.cardIds ?? [], []);
      assert.deepEqual(result.current.deliveries, []);
    } finally { await release(); }
    await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
    assert.deepEqual(result.current.deliveries, [shipment]);
    assert.equal(result.current.orders[0].provisionalCardIds, undefined);
    assert.equal(orderPollDelay(client), false);
    assert.equal(requests.filter(request => request.path === ORDER_PATH).length, previous ? 2 : 1);
  });
}

for (const [broken, revision] of [
  [{checkout: 3, delivery: 0}, {checkout: 4, delivery: 1}],
  [{checkout: 3, delivery: 1}, {checkout: 3, delivery: 2}],
]) test(`a markerless omitted return verifies quantity after a repaired ${broken.delivery ? 'delivery' : 'checkout'}`, async () => {
  const {state, requests} = fixture();
  seedSession();
  const {result, client, refresh} = mountReturningCheckout();
  const reads = () => requests.filter(request => request.path === ORDER_PATH).length;
  await waitFor(() => assert.ok(reads() === 1 && result.current.missingOrder && client.isFetching() === 0));
  state.disputes = [{sessionId: SESSION, revision: broken}];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.deepEqual(result.current.history.disputes, state.disputes));

  const shipment = delivery();
  state.disputes = [];
  state.history = [{...shipment, orderRevision: revision}];
  state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment}];
  const release = holdOrderReads();
  try {
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.equal(result.current.history.orders.length, 1));
    assert.equal(result.current.reveal, null);
    assert.equal(result.current.deliveries.length, 0);
    await waitFor(() => assert.equal(client.isFetching({queryKey: ['dmx-stripe-orders']}), 1));
  } finally { await release(); }
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
  assert.deepEqual(result.current.deliveries[0]?.items, shipment.items);
  assert.equal(reads(), 2);
  assert.equal(orderPollDelay(client), false);
});

test('a markerless return waits for the purchased quantity before accepting its shipment history', async () => {
  const f = fixture();
  seedSession();
  f.state.history = [delivery({items: [{kind: 'dude', refId: 20}]})];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  const release = holdOrderReads();
  const {result, refresh} = mountReturningCheckout();
  try {
    await waitFor(() => assert.equal(result.current.history.orders.length, 1));
    assert.equal(Boolean(result.current.reveal), false);
    assert.deepEqual(result.current.deliveries, []);
  } finally { await release(); }
  await waitFor(() => assert.equal(result.current.reveal?.quantity, 2));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  f.state.history = [delivery({orderRevision: {checkout: 3, delivery: 1}})];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
});

test('a single omitted return keeps a working retry after its offline lookup resumes', async () => {
  const f = fixture();
  seedSession();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  onlineManager.setOnline(false);
  const {view, client} = f.mount();
  const mint = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
  const checkout = view.getByRole('button', {name: /Checkout/}) as HTMLButtonElement;
  try {
    await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], type: 'active', exact: false})?.state.fetchStatus, 'paused'));
    assert.ok(mint.disabled && checkout.disabled);
  } finally { await act(async () => onlineManager.setOnline(true)); }
  await waitFor(() => assert.ok(!mint.disabled && !checkout.disabled));
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  const shipments = await view.findByRole('region', {name: 'Shipments'});
  const retry = within(shipments).getByRole('button', {name: 'Check order status again'});
  assert.equal(shipments.querySelectorAll('.delivery-row').length, 0);
  assert.equal(retry.closest('.mint-panel'), null);
  fireEvent.click(retry);
  await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('an omitted checkout can be retried alongside an older shipment after polling stops', async () => {
  const f = fixture();
  seedSession();
  f.state.history = [delivery({stripeCheckoutSessionId: 'cs_test_previous_purchase'})];
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const {view, client} = f.mount();
  await view.findByRole('img', {name: 'Card #777'});
  await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false, type: 'active'})?.state.status, 'success'));
  assert.equal(view.queryByRole('dialog'), null);
  const later = Date.now() + 31 * 60_000;
  mock.method(Date, 'now', () => later);
  assert.equal(orderPollDelay(client), false);
  const retry = await view.findByRole('button', {name: 'Check order status again'});
  assert.equal(retry.closest('.shipments-section'), view.getByRole('region', {name: 'Shipments'}));
  assert.equal(retry.closest('.mint-panel'), null);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]}];
  fireEvent.click(retry);
  await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  await view.findByRole('img', {name: 'Card #17'});
  assert.ok(view.getByRole('img', {name: 'Card #777'}));
  assert.equal(view.queryByRole('button', {name: 'Check order status again'}), null);
  assert.equal(view.container.querySelectorAll('.shipments-section .delivery-row').length, 2);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('a failed guest bootstrap releases purchases and a deliberate retry waits for the returning owner', async () => {
  const f = fixture();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const gate = Promise.withResolvers<void>();
  let offline = true;
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/auth/dmx/session')) {
      if (offline) throw new TypeError('Offline');
      await gate.promise;
    }
    return fetch(input, init);
  });
  const {view} = f.mount();
  const checkout = view.getByRole('button', {name: /Checkout/}) as HTMLButtonElement;
  const retry = await view.findByRole('button', {name: 'Check order status again'});
  assert.equal(checkout.disabled, false);
  offline = false;
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  fireEvent.click(retry);
  try { assert.equal(checkout.disabled, true); }
  finally { await act(async () => gate.resolve()); }
  await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
});

async function openRecoveryAfterStripeReturn() {
  const buyer = '0x' + '33'.repeat(20);
  const f = fixture({address: buyer, status: 'connected', providerAvailability: 'available', provider: {
    request: async ({method}) => {
      if (method === 'eth_accounts') return [buyer];
      if (method === 'eth_chainId') return '0xaa36a7';
      assert.fail(method);
    },
  }});
  seedSession();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const key = `ethereum111k:dmx-sale:11155111:${config.collectionAddress}:${config.controllerAddress}:${buyer}:purchase:wallet-intent`;
  const intent = JSON.stringify({id: 'pending', firstBlock: 20, nonceFloor: '0x1', quantity: 1, submittedAt: Date.now()});
  window.localStorage.setItem(key, intent);
  const {view, client} = f.mount();
  await view.findByRole('button', {name: 'Check order status again'});
  fireEvent.click(await view.findByRole('button', {name: /Check previous mint/i}));
  const recovery = await view.findByRole('dialog', {name: 'Check previous mint'});
  return {f, view, client, recovery, key, intent};
}

test('an offline Stripe retry leaves wallet recovery dismissible while purchases stay blocked', async () => {
  const {view, client, recovery, key, intent} = await openRecoveryAfterStripeReturn();
  try {
    await act(async () => {
      onlineManager.setOnline(false);
      seedMarker('cs_test_second');
      window.dispatchEvent(new window.Event('focus'));
    });
    await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], type: 'active', exact: false})?.state.fetchStatus, 'paused'));
    assert.equal(recovery.hasAttribute('inert'), false);
    fireEvent.keyDown(within(recovery).getByRole('combobox'), {key: 'Escape'});
    assert.equal(recovery.isConnected, false);
    assert.equal(window.localStorage.getItem(key), intent);
    assert.ok(view.getByRole('button', {name: /Checkout/}).hasAttribute('disabled'));
    assert.ok(view.getByRole('button', {name: /Check previous mint/i}).hasAttribute('disabled'));
  } finally { await act(async () => onlineManager.setOnline(true)); }
});

test('a late Stripe reveal waits for wallet recovery to close before taking focus', async () => {
  const {f, view, client, recovery, key, intent} = await openRecoveryAfterStripeReturn();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.ok(view.container.querySelector('.dmx-machine-preview[data-reveal]')));
  assert.equal(view.getByRole('dialog'), recovery);
  const choice = within(recovery).getByRole('combobox');
  choice.focus();
  assert.equal(document.activeElement, choice);
  fireEvent.keyDown(choice, {key: 'Escape'});
  const reveal = await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
  assert.ok(reveal.contains(document.activeElement));
  assert.equal(window.localStorage.getItem(key), intent);
});

for (const payment of ['wallet', 'checkout']) test(`late recovery cannot interrupt a new ${payment} purchase`, async () => {
  const f = fixture();
  seedSession();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const release = holdOrderReads();
  const {view, client} = f.mount();
  const mint = view.container.querySelector<HTMLButtonElement>('button[form="dmx-sale-mint"]')!;
  const checkout = view.getByRole('button', {name: /Checkout/}) as HTMLButtonElement;
  try { assert.ok(mint.disabled && checkout.disabled); }
  finally { await release(); }
  await waitFor(() => assert.ok(!mint.disabled && !checkout.disabled));
  const gate = Promise.withResolvers<void>();
  f.state.checkoutWait = gate.promise;
  try {
    fireEvent.click(payment === 'wallet' ? mint : checkout);
    if (payment === 'wallet') {
      await waitFor(() => assert.equal(f.connections.mock.callCount(), 1));
      f.state.subject = OTHER_SUBJECT;
      seedSession(OTHER_SUBJECT);
    } else {
      await waitFor(() => assert.ok(f.requests.some(request => request.path === '/api/checkout/session')));
    }
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
    await act(async () => {
      if (payment === 'wallet') {
        const key = dmxGuestSessionTestHooks.storageKey;
        window.dispatchEvent(new dom.window.StorageEvent('storage', {key, newValue: window.localStorage.getItem(key)}));
      }
      await client.invalidateQueries({queryKey: ['dmx-stripe-orders']});
    });
    await waitForOrderState(client, 'allocating');
    assert.equal(view.queryByRole('region', {name: 'Shipments'}), null);
    assert.equal(view.queryByRole('dialog', {name: 'Divination Machina X vending machine'}), null);
  } finally { await act(async () => gate.resolve()); }
});

for (const legacy of [true, false]) test(`contradictory same-session shipments are withheld until checkout identifies the delivery (${legacy ? 'legacy preview' : 'server dispute'})`, async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const conflict = delivery({deliveryId: 43, items: [{kind: 'dude', refId: 21}, {kind: 'dude', refId: 22}]});
  f.state.history = [delivery(), conflict];
  const order = {sessionId: SESSION, quantity: 2, state: 'allocating'};
  f.state.orders = [legacy ? {...order, provisionalCardIds: [21, 22]}
    : {...order, assignment: 'disputed', revision: {checkout: 4, delivery: 0}}];
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => assert.ok(result.current.reveal?.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.equal(result.current.deliveries.length, 0);
  assert.equal(result.current.orders[0].provisionalCardIds, undefined);
  assert.equal(result.current.missingOrder, true);
  f.state.orders = [{...order, state: 'ready_to_ship', delivery: conflict,
    ...(!legacy ? {assignment: 'confirmed', revision: {checkout: 4, delivery: 2}} : {})}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [21, 22]));
  assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [43]);
  assert.equal(result.current.missingOrder, false);
});

test('an unavailable allocation never revives a shipment that conflicted with this checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const other = 'cs_test_independent_checkout';
  const allocating = {sessionId: SESSION, quantity: 2, state: 'allocating'};
  f.state.history = [delivery(), delivery({deliveryId: 43, stripeCheckoutSessionId: other})];
  f.state.orders = [{...allocating, provisionalCardIds: [15, 23]}];
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => {
    assert.deepEqual(result.current.reveal?.cardIds, [15, 23]);
    assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [43]);
  });

  const baseFetch = globalThis.fetch;
  const offline = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) =>
    String(input).endsWith(ORDER_PATH) ? Response.json({}, {status: 503}) : baseFetch(input, init));
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.ok(result.current.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.equal(result.current.reveal?.assignmentUncertain, true);
  offline.mock.restore();

  f.state.orders = [allocating];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.ok(!result.current.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [43]);

  f.state.orders = [{...allocating, provisionalCardIds: [777, 2]}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
  assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [43]);
  f.state.orders = [allocating];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.orders[0].provisionalCardIds, undefined));
  assert.deepEqual(result.current.reveal?.cardIds, []);

  const confirmed = delivery({items: [{kind: 'dude', refId: 15}, {kind: 'dude', refId: 23}]});
  f.state.orders = [{...allocating, state: 'ready_to_ship', delivery: confirmed}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23]));
  f.state.orders = [allocating];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.reveal?.assignmentUncertain, true));
  assert.deepEqual(result.current.reveal?.cardIds, []);
});

for (const marker of [true, false]) test(`disputed cards stay hidden across reloads without tab storage ${marker ? 'with' : 'without'} a marker`, async () => {
  const f = fixture();
  seedSession();
  if (marker) seedMarker();
  const client = new QueryClient();
  const disputed = {sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'disputed', revision: {checkout: 4, delivery: 0}};
  f.state.history = [delivery({orderRevision: {checkout: 4, delivery: 9}})];
  f.state.orders = [disputed];
  for (const cache of [client, client, new QueryClient()]) {
    cleanup();
    const returned = mountReturningCheckout(cache);
    await waitFor(() => {
      assert.equal(returned.result.current.history.orders.length, 1);
      assert.ok(returned.result.current.reveal?.retryOrder);
    });
    assert.deepEqual(returned.result.current.reveal?.cardIds, []);
    assert.deepEqual(returned.result.current.deliveries, []);
    assert.equal(dom.window.sessionStorage.length, 0);
  }
  cleanup();
  seedSession(OTHER_SUBJECT);
  f.state.subject = OTHER_SUBJECT;
  f.state.history = [];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 1, delivery: 1}, delivery: delivery()}];
  const otherGuest = mountReturningCheckout(client);
  await waitFor(() => assert.deepEqual(otherGuest.result.current.reveal?.cardIds, [777, 2]));
  cleanup();
  seedSession();
  f.state.subject = SUBJECT;
  f.state.orders = [disputed];
  const returned = mountReturningCheckout(client);
  await waitFor(() => assert.ok(returned.result.current.reveal?.retryOrder));
  assert.deepEqual(returned.result.current.deliveries, []);
  f.state.orders = [{...disputed, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 5, delivery: 1}, delivery: delivery()}];
  await returned.refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(returned.result.current.reveal?.cardIds, [777, 2]));
  assert.equal(returned.result.current.deliveries.length, 1);
  assert.equal(dom.window.sessionStorage.length, 0);
});

test('an omitted checkout backs off and a later matching shipment recovers it without a click', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const client = new QueryClient();
  const {result, refresh} = mountReturningCheckout(client);
  await waitFor(() => assert.ok(result.current.missingOrder && result.current.reveal?.error));
  assert.equal(orderPollDelay(client), 10_000);
  let later = Date.now() + 3 * 60_000;
  mock.method(Date, 'now', () => later);
  assert.equal(orderPollDelay(client), 60_000);
  later += 30 * 60_000;
  assert.equal(orderPollDelay(client), false);
  const orderCalls = () => f.requests.filter(request => request.path === ORDER_PATH).length;
  const before = orderCalls();
  f.state.history = [delivery({stripeCheckoutSessionId: 'cs_test_unrelated'})];
  await refresh('dmx-stripe-shipments');
  assert.equal(orderCalls(), before);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  f.state.history = [delivery()];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
  assert.equal(orderCalls(), before + 1);
  assert.equal(orderPollDelay(client), false);
});

for (const prior of ['pending', 'omitted']) test(`a late omission cannot cancel the first shipment check (${prior} checkout)`, async () => {
  const {state, requests} = fixture();
  seedSession();
  seedMarker();
  if (prior === 'pending') state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {client, result, refresh} = mountCheckout();
  const reads = () => requests.filter(request => request.path === ORDER_PATH).length;
  await waitFor(() => assert.ok(reads() === 1 && client.isFetching() === 0));
  const later = Date.now() + 31 * 60_000;
  mock.method(Date, 'now', () => later);
  assert.equal(orderPollDelay(client), false);

  const gate = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input).endsWith(ORDER_PATH)) await gate.promise;
    return response;
  });
  state.orders = [];
  const lookup = client.refetchQueries({queryKey: ['dmx-stripe-orders']});
  const shipment = delivery();
  const revision = {checkout: 3, delivery: 1};
  try {
    await waitFor(() => assert.equal(reads(), 2));
    state.history = [{...shipment, orderRevision: revision}];
    state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment}];
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.equal(result.current.history.orders.length, 1));
    assert.equal(reads(), 2);
  } finally { await act(async () => { gate.resolve(); await lookup; }); }
  await waitFor(() => {
    assert.equal(reads(), 3);
    assert.equal(client.isFetching(), 0);
    assert.deepEqual(result.current.deliveries, [shipment]);
  });
  await refresh('dmx-stripe-shipments');
  assert.equal(reads(), 3);
});

test('the same matching shipment cannot repeatedly retry or verify an omitted checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => assert.ok(result.current.missingOrder && result.current.reveal?.error));
  const orderCalls = () => f.requests.filter(request => request.path === ORDER_PATH).length;
  const before = orderCalls();
  f.state.history = [delivery()];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(orderCalls(), before + 1));
  await refresh('dmx-stripe-shipments');
  assert.ok(result.current.reveal?.error);
  assert.deepEqual(result.current.deliveries, []);
  assert.equal(orderCalls(), before + 1);
});

test('blocked tab storage still suppresses disputed shipments across route changes', async () => {
  const f = fixture();
  seedSession();
  const allocating = {sessionId: SESSION, quantity: 2, state: 'allocating'};
  f.state.history = [delivery()];
  f.state.orders = [{...allocating, provisionalCardIds: [15, 23]}];
  const storage = dom.window.Storage.prototype;
  const setItem = storage.setItem;
  const blocked = mock.method(storage, 'setItem', function(this: Storage, key: string, value: string) {
    if (this === dom.window.sessionStorage) throw new Error('Tab storage unavailable');
    return setItem.call(this, key, value);
  });
  const first = mountReturningCheckout();
  await waitFor(() => {
    assert.equal(first.result.current.history.orders.length, 1);
    assert.deepEqual(first.result.current.reveal?.cardIds, [15, 23]);
  });
  assert.equal(dom.window.sessionStorage.length, 0);
  cleanup();
  blocked.mock.restore();
  f.state.orders = [allocating];
  const next = mountReturningCheckout();
  await waitFor(() => {
    assert.equal(next.result.current.history.orders.length, 1);
    assert.ok(next.result.current.reveal?.assignmentUncertain);
  });
  assert.deepEqual(next.result.current.deliveries, []);
  f.state.orders = [{...allocating, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: delivery()}];
  await next.refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(next.result.current.deliveries.length, 1));
});

test('a newer shipment survives an offline lookup, then a server dispute withdraws it from both views', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const first = {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: delivery()};
  f.state.orders = [first];
  const { result, refresh } = mountReturningCheckout(new QueryClient({defaultOptions: {queries: {retryDelay: 0}}}));
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));

  const fetch = globalThis.fetch;
  const intercepted = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith(ORDER_PATH)) throw new TypeError('Offline');
    return fetch(input, init);
  });
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.ok(result.current.error));
  f.state.history = [delivery({fulfillmentTrackingCode: 'current', orderRevision: {checkout: 3, delivery: 2}})];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'current'));
  f.state.history = [];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(result.current.history.orders.length, 0));
  assert.equal(result.current.deliveries[0].fulfillmentTrackingCode, 'current');
  f.state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 3}}];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.ok(result.current.reveal?.retryOrder));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries, []);
  intercepted.mock.restore();
  await refresh('dmx-stripe-orders');
  assert.deepEqual(result.current.deliveries, []);
  f.state.orders = [{...first, revision: {checkout: 4, delivery: 1}}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
  assert.deepEqual(result.current.deliveries, [first.delivery]);
});

for (const checkout of [3, 4]) test(`a broken delivery link in history withdraws the confirmed cards at checkout revision ${checkout}`, async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const original = {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 8}, delivery: delivery({fulfillmentTrackingCode: 'old'})};
  f.state.orders = [original];
  const {result, refresh, client} = mountReturningCheckout();
  await waitFor(() => {
    assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'old');
    assert.equal(orderPollDelay(client), false);
  });
  f.state.disputes = [{sessionId: SESSION, revision: {checkout, delivery: 0}}];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.ok(result.current.reveal?.retryOrder));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries, []);
  assert.equal(result.current.orders[0]?.assignment, 'disputed');
  assert.equal(result.current.error, null);

  const replacement = delivery({deliveryId: 43, items: [{kind: 'dude', refId: 12}, {kind: 'dude', refId: 34}]});
  f.state.orders = [{...original, revision: {checkout: checkout + 1, delivery: 1}, delivery: replacement}];
  f.state.disputes = [];
  act(() => result.current.reveal?.retryOrder?.());
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [12, 34]));
  assert.deepEqual(result.current.deliveries, [replacement]);
  assert.equal(result.current.missingOrder, false);
});

async function mountHighVersionDelivery() {
  const f = fixture();
  seedSession();
  seedMarker();
  const original = {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 8}, delivery: delivery({fulfillmentTrackingCode: 'old'})};
  f.state.orders = [original];
  const mounted = mountReturningCheckout();
  const {result, client, refresh} = mounted;
  await waitFor(() => {
    assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'old');
    assert.equal(client.isFetching(), 0);
  });
  const unlink = async () => {
    f.state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 0}}];
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.ok(result.current.reveal?.retryOrder));
    assert.deepEqual(result.current.deliveries, []);
    assert.deepEqual(result.current.reveal?.cardIds, []);
  };
  const replacement = delivery({fulfillmentTrackingCode: 'replacement', items: [{kind: 'dude', refId: 31}, {kind: 'dude', refId: 32}]});
  return {...mounted, state: f.state, original, replacement, unlink};
}

test('a broken link survives a second dispute and newer history until checkout confirms the replacement', async () => {
  const {state, original, replacement, result, refresh, unlink} = await mountHighVersionDelivery();
  await unlink();
  state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 1}}];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(result.current.history.disputes[0]?.revision.delivery, 1));
  assert.equal(result.current.deliveries.length, 0);
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.ok(result.current.reveal?.retryOrder);

  const revision = {checkout: 3, delivery: 3};
  state.disputes = [];
  state.history = [{...replacement, orderRevision: revision}];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(result.current.history.orders.length, 1));
  assert.equal(result.current.deliveries.length, 0);
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.ok(result.current.reveal?.retryOrder);
  state.orders = [{...original, revision, delivery: replacement}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [31, 32]));
  assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'replacement');
});

test('a broken link allows checkout to replace version eight with a recreated version one across remounts', async () => {
  const {state, original, replacement, result, refresh, unlink, client, unmount} = await mountHighVersionDelivery();
  await unlink();
  state.disputes = [];
  state.orders = [{...original, revision: {checkout: 3, delivery: 1}, delivery: replacement}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'replacement'));
  assert.deepEqual(result.current.reveal?.cardIds, [31, 32]);
  unmount();
  onlineManager.setOnline(false);
  try {
    const restored = mountCheckout(client);
    assert.deepEqual(restored.result.current.deliveries.map(row => row.fulfillmentTrackingCode), ['replacement']);
    assert.deepEqual(restored.result.current.deliveries[0].items, replacement.items);
    restored.unmount();
  } finally { await act(async () => onlineManager.setOnline(true)); }
});

for (const omitted of [false, true]) test(`a pre-break ${omitted ? 'omission' : 'version eight lookup'} cannot undo a repair from another session list`, async () => {
  const {state, original, replacement, result, unlink, client} = await mountHighVersionDelivery();
  const started = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input).endsWith(ORDER_PATH) && JSON.parse(String(init?.body)).sessionIds.length === 1) {
      started.resolve();
      await stale.promise;
    }
    return response;
  });
  let pending!: Promise<void>;
  try {
    await act(async () => {
      if (omitted) state.orders = [];
      pending = client.refetchQueries({queryKey: ['dmx-stripe-orders']});
      await started.promise;
    });
    await unlink();
    seedMarker('cs_test_neighbor');
    state.disputes = [];
    state.orders = [{...original, revision: {checkout: omitted ? 4 : 3, delivery: 1}, delivery: replacement}];
    const other = mountCheckout(client);
    await waitFor(() => assert.equal(other.result.current.deliveries[0]?.fulfillmentTrackingCode, 'replacement'));
    await act(async () => { stale.resolve(); await pending; });
    await waitFor(() => assert.equal(client.isFetching(), 0));
    assert.deepEqual(result.current.reveal?.cardIds, [31, 32]);
    assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'replacement');
    assert.equal(other.result.current.deliveries[0]?.fulfillmentTrackingCode, 'replacement');
  } finally { await act(async () => { stale.resolve(); await pending; }); }
});

test('only a lookup started after a broken link can restore the same checkout while history is pending', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const original = {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: delivery()};
  f.state.orders = [original];
  const {result, refresh, client} = mountReturningCheckout();
  await waitFor(() => {
    assert.deepEqual(result.current.deliveries, [original.delivery]);
    assert.equal(client.isFetching(), 0);
  });
  const beforeDispute = Promise.withResolvers<void>();
  const staleOrder = Promise.withResolvers<void>();
  const nextHistory = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  let holdHistory = false;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input).endsWith(ORDER_PATH)) {
      beforeDispute.resolve();
      await staleOrder.promise;
    }
    if (holdHistory && String(input).endsWith(HISTORY_PATH)) await nextHistory.promise;
    return response;
  });
  try {
    let lookup!: Promise<void>;
    await act(async () => {
      lookup = client.refetchQueries({queryKey: ['dmx-stripe-orders']});
      await beforeDispute.promise;
    });
    f.state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 0}}];
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.ok(result.current.reveal?.retryOrder));
    await act(async () => { staleOrder.resolve(); await lookup; });
    assert.equal(result.current.deliveries.length, 0);
    assert.deepEqual(result.current.reveal?.cardIds, []);
    assert.ok(result.current.reveal?.retryOrder);

    holdHistory = true;
    f.state.disputes = [];
    const corrected = delivery({fulfillmentTrackingCode: 'restored'});
    f.state.orders = [{...original, revision: {checkout: 3, delivery: 2}, delivery: corrected}];
    act(() => result.current.reveal?.retryOrder?.());
    await waitFor(() => {
      assert.ok(result.current.history.fetching);
      assert.deepEqual(result.current.deliveries, [corrected]);
    });
    assert.deepEqual(result.current.reveal?.cardIds, [777, 2]);
    assert.equal(result.current.missingOrder, false);
  } finally {
    await act(async () => { staleOrder.resolve(); nextHistory.resolve(); });
  }
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'restored');
});

for (const changeSelection of [false, true]) test(`an offline remount keeps a dispute after it leaves history (${changeSelection ? 'different' : 'same'} session list)`, async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const original = {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: delivery()};
  f.state.orders = [original];
  const first = mountCheckout();
  await waitFor(() => assert.deepEqual(first.result.current.deliveries, [original.delivery]));
  const other = 'cs_test_neighbor';
  if (changeSelection) first.client.setQueryData(['dmx-stripe-orders', 11155111, SUBJECT, [SESSION, other]], [original]);
  f.state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 3}}];
  await first.refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(first.result.current.orders[0]?.assignment, 'disputed'));
  f.state.disputes = [];
  await first.refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(first.result.current.history.disputes.length, 0));
  assert.deepEqual(first.result.current.deliveries, []);
  first.unmount();
  if (changeSelection) seedMarker(other);

  onlineManager.setOnline(false);
  try {
    const remounted = mountCheckout(first.client);
    assert.deepEqual(remounted.result.current.deliveries, []);
    assert.equal(remounted.result.current.orders.find(order => order.sessionId === SESSION)?.assignment, 'disputed');
    assert.equal(remounted.result.current.missingOrder, true);
    remounted.unmount();
  } finally { await act(async () => onlineManager.setOnline(true)); }

  const retry = mountCheckout(first.client);
  await waitFor(() => assert.equal(retry.result.current.loading, false));
  assert.deepEqual(retry.result.current.deliveries, []);
  f.state.orders = [{...original, revision: {checkout: 3, delivery: 4}}];
  await retry.refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(retry.result.current.deliveries, [original.delivery]));
});

for (const chainId of [1, 11155111] as const) test(`a markerless DMX ${chainId} dispute offers a history-only retry`, async () => {
  const f = chainId === 1 ? mainnetFixture() : fixture();
  seedSession();
  const sessionId = f.state.checkout.id;
  const dropId = chainId === 1 ? DMX_MAINNET_STRIPE_DROP_ID : DMX_STRIPE_DROP_ID;
  f.state.disputes = [{sessionId, revision: {checkout: 5, delivery: 2}}];
  const {view} = f.mount(chainId);
  const retry = await view.findByRole('button', {name: 'Check order status again'});
  assert.ok(retry.closest('.shipments-section'));
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0);
  const reads = () => f.requests.filter(request => request.path === HISTORY_PATH);
  assert.equal(reads().length, 1);
  f.state.disputes = [];
  f.state.history = [delivery({dropId, stripeCheckoutSessionId: sessionId, orderRevision: {checkout: 5, delivery: 3}})];
  fireEvent.click(retry);
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(view.queryByRole('button', {name: 'Check order status again'}), null);
  assert.equal(reads().length, 2);
  assert.ok(reads().every(request => request.headers.get(DMX_CHECKOUT_GUEST_HEADER) === SUBJECT));
  assert.equal(f.requests.some(request => request.path === ORDER_PATH || request.path === '/api/checkout/session'), false);
});

test('a markerless guest can retry a new history dispute after an omitted checkout and navigation', async () => {
  const {state, requests, mount} = fixture();
  seedSession();
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  const {view, client, changeChain} = mount();
  const retry = () => view.findByRole('button', {name: 'Check order status again'});
  await retry();
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  changeChain(1);
  await waitFor(() => assert.equal(client.isFetching(), 0));
  state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 0}}];
  changeChain(11155111);
  const button = await retry();
  assert.equal(view.queryByRole('dialog'), null);
  assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0);
  assert.equal(requests.filter(request => request.path === ORDER_PATH).length, 1);

  const revision = {checkout: 3, delivery: 1};
  const shipment = delivery();
  state.disputes = [];
  state.history = [{...shipment, orderRevision: revision}];
  state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment}];
  fireEvent.click(button);
  await view.findByRole('img', {name: 'Card #777'});
  assert.equal(requests.filter(request => request.path === ORDER_PATH).length, 2);
  assert.equal(view.queryByRole('button', {name: 'Check order status again'}), null);
});

test('an offline remount restores a confirmed shipment when the new session list has no cached lookup', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const shipment = delivery({fulfillmentTrackingCode: 'confirmed'});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: shipment}];
  const first = mountCheckout();
  await waitFor(() => assert.deepEqual(first.result.current.deliveries, [shipment]));
  first.unmount();
  const other = 'cs_test_neighbor';
  seedMarker(other);
  assert.equal(first.client.getQueryData(['dmx-stripe-orders', 11155111, SUBJECT, [SESSION, other]]), undefined);
  onlineManager.setOnline(false);
  try {
    const remounted = mountCheckout(first.client);
    assert.deepEqual(remounted.result.current.history.orders, []);
    assert.deepEqual(remounted.result.current.deliveries.map(row => [row.stripeCheckoutSessionId, row.fulfillmentTrackingCode, row.items]),
      [[SESSION, 'confirmed', shipment.items]]);
    assert.equal(remounted.result.current.reveal, null);
    remounted.unmount();
  } finally { await act(async () => onlineManager.setOnline(true)); }
});

test('a fresh checkout omission still suppresses an older confirmed session list on an offline remount', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const shipment = delivery();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: shipment}];
  const first = mountCheckout();
  await waitFor(() => assert.deepEqual(first.result.current.deliveries, [shipment]));
  first.unmount();
  const markers = loadStripeCheckoutMarkers(markerStorage);
  seedMarker('cs_test_neighbor');
  f.state.orders = [];
  const second = mountCheckout(first.client);
  await waitFor(() => {
    assert.ok(f.requests.some(request => request.path === ORDER_PATH && (request.body.sessionIds as string[]).length === 2));
    assert.equal(second.client.isFetching(), 0);
    assert.deepEqual(second.result.current.deliveries, []);
  });
  second.unmount();
  saveStripeCheckoutMarkers(markers, markerStorage);
  onlineManager.setOnline(false);
  try {
    const remounted = mountCheckout(first.client);
    assert.deepEqual(remounted.result.current.deliveries, []);
    assert.equal(remounted.result.current.missingOrder, true);
    remounted.unmount();
  } finally { await act(async () => onlineManager.setOnline(true)); }
});

for (const remaining of [0, 1]) test(`a legacy conflict with ${remaining} rows left blocks previews across remount until checkout confirms`, async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const conflicting = delivery({deliveryId: 43, items: [{kind: 'dude', refId: 21}, {kind: 'dude', refId: 22}]});
  f.state.history = [delivery(), conflicting];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [21, 22]}];
  const first = mountReturningCheckout();
  await waitFor(() => assert.ok(first.result.current.reveal?.retryOrder));
  f.state.history = f.state.history.slice(0, remaining);
  await first.refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(first.result.current.history.orders.length, remaining));
  const checkHidden = ({result}: ReturnType<typeof mountCheckout>) => {
    assert.deepEqual(result.current.deliveries, []);
    assert.deepEqual(result.current.reveal?.cardIds, []);
    assert.equal(result.current.orders[0]?.provisionalCardIds, undefined);
    assert.ok(result.current.reveal?.retryOrder);
  };
  checkHidden(first);
  first.unmount();
  const next = mountReturningCheckout(first.client);
  await waitFor(() => {
    assert.equal(next.client.isFetching(), 0);
    assert.equal(next.result.current.loading, false);
    assert.ok(next.result.current.reveal);
  });
  checkHidden(next);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: conflicting}];
  await next.refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(next.result.current.reveal?.cardIds, [21, 22]));
  assert.deepEqual(next.result.current.deliveries, [conflicting]);
  assert.equal(next.result.current.missingOrder, false);
});

async function mountConfirmedCheckouts(count: number) {
  const f = fixture();
  seedSession();
  const createdAt = Date.now() - 1000;
  const ids = Array.from({length: count}, (_, index) => {
    const sessionId = 'cs_test_confirmed_' + index;
    seedMarker(sessionId, SUBJECT, {createdAt: createdAt + index});
    const revision = {checkout: 3, delivery: 1};
    const shipment = delivery({deliveryId: index + 1, stripeCheckoutSessionId: sessionId});
    f.state.history.push({...shipment, orderRevision: revision});
    f.state.orders.push({sessionId, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment});
    return sessionId;
  });
  const mounted = mountCheckout();
  const batches = () => f.requests.filter(request => request.path === ORDER_PATH).map(request => request.body.sessionIds as string[]);
  await waitFor(() => {
    assert.equal(mounted.result.current.orders.length, count);
    assert.equal(mounted.result.current.history.orders.length, count);
    assert.equal(mounted.client.isFetching(), 0);
    assert.deepEqual(batches().at(-1), ids.slice(-20).sort());
  });
  f.requests.length = 0;
  return {...mounted, state: f.state, ids, batches};
}

test('a withdrawn shipment outside the active 20 checkouts stays hidden on remount', async () => {
  const {result, refresh, client, unmount, state, ids, batches} = await mountConfirmedCheckouts(21);
  const sessionId = ids[0];
  state.history = state.history.slice(1);
  state.orders[0] = {sessionId, quantity: 2, state: 'allocating', assignment: 'disputed', revision: {checkout: 3, delivery: 0}};
  await refresh('dmx-stripe-shipments');
  await waitFor(() => {
    assert.equal(result.current.orders.find(order => order.sessionId === sessionId)?.assignment, 'disputed');
    assert.equal(client.isFetching(), 0);
  });
  assert.ok(batches().some(batch => batch.includes(sessionId)));
  assert.ok(batches().every(batch => batch.length <= 20));
  assert.equal(result.current.deliveries.length, 20);
  assert.ok(result.current.deliveries.every(row => row.stripeCheckoutSessionId !== sessionId));
  unmount();
  onlineManager.setOnline(false);
  try {
    const remounted = mountCheckout(client);
    assert.equal(remounted.result.current.deliveries.length, 20);
    assert.ok(remounted.result.current.deliveries.every(row => row.stripeCheckoutSessionId !== sessionId));
    assert.equal(remounted.result.current.missingOrder, true);
    remounted.unmount();
  } finally { await act(async () => onlineManager.setOnline(true)); }
});

test('withdrawal checks cover more than 20 missing confirmations in bounded batches and stop after verification', async () => {
  const {result, refresh, client, state, ids, batches} = await mountConfirmedCheckouts(41);
  const missing = ids.slice(0, 21);
  state.history = state.history.slice(missing.length);
  await refresh('dmx-stripe-shipments');
  await waitFor(() => {
    const checked = new Set(batches().flat());
    assert.ok(missing.every(id => checked.has(id)));
    assert.equal(client.isFetching(), 0);
  });
  assert.ok(batches().every(batch => batch.length > 0 && batch.length <= 20));
  assert.equal(result.current.deliveries.length, 41);
  const reads = batches().length;
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.equal(batches().length, reads);
});

test('a second withdrawal outside the active 20 requires a lookup started after the second disappearance', async () => {
  const {state, ids, client, refresh, result, batches} = await mountConfirmedCheckouts(21);
  const sessionId = ids[0];
  const [original, ...remaining] = state.history;
  const stale = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  const reads = () => batches().filter(batch => batch.includes(sessionId)).length;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input).endsWith(ORDER_PATH) && JSON.parse(String(init?.body)).sessionIds.includes(sessionId) && reads() === 1) {
      await stale.promise;
    }
    return response;
  });
  try {
    state.history = remaining;
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.equal(reads(), 1));
    state.history = [original, ...remaining];
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.equal(result.current.history.orders.length, 21));
    state.history = remaining;
    state.orders[0] = {sessionId, quantity: 2, state: 'allocating', assignment: 'disputed', revision: {checkout: 3, delivery: 0}};
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.equal(result.current.history.orders.length, 20));
  } finally { await act(async () => stale.resolve()); }
  await waitFor(() => {
    assert.equal(client.isFetching(), 0);
    assert.equal(result.current.orders.find(order => order.sessionId === sessionId)?.assignment, 'disputed');
  });
  assert.ok(reads() >= 2);
  assert.equal(result.current.deliveries.length, 20);
});

test('a failed withdrawal outside the active 20 retries after remount with the same buyer cache', async () => {
  const {state, ids, client, refresh, unmount, batches} = await mountConfirmedCheckouts(21);
  const sessionId = ids[0];
  const fetch = globalThis.fetch;
  let failures = 0;
  const offline = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith(ORDER_PATH) && JSON.parse(String(init?.body)).sessionIds.includes(sessionId)) {
      failures++;
      throw new TypeError('Checkout unavailable');
    }
    return fetch(input, init);
  });
  state.history = state.history.slice(1);
  state.orders[0] = {sessionId, quantity: 2, state: 'allocating', assignment: 'disputed', revision: {checkout: 3, delivery: 0}};
  await refresh('dmx-stripe-shipments');
  await waitFor(() => {
    assert.equal(failures, 2);
    assert.equal(client.isFetching(), 0);
  }, {timeout: 5_000});
  unmount();
  offline.mock.restore();

  const next = mountCheckout(client);
  await waitFor(() => {
    assert.equal(next.result.current.history.orders.length, 20);
    assert.equal(client.isFetching(), 0);
  });
  await next.refresh('dmx-stripe-shipments');
  await waitFor(() => {
    assert.equal(next.result.current.orders.find(order => order.sessionId === sessionId)?.assignment, 'disputed');
    assert.equal(client.isFetching(), 0);
  });
  assert.ok(batches().some(batch => batch.includes(sessionId)));
  assert.equal(next.result.current.deliveries.length, 20);
});

test('losing the last history row triggers a checkout check before withdrawing a confirmed shipment', async () => {
  const {state, shipment, result, reads, previousReads, refreshHistory, withdraw} = await mountListedCheckout();
  state.history = [];
  await refreshHistory();
  await waitFor(() => assert.equal(reads(), previousReads + 1));
  assert.equal(result.current.deliveries.length, 1);
  await refreshHistory();
  assert.equal(reads(), previousReads + 1);

  state.history = [shipment];
  await refreshHistory();
  await waitFor(() => assert.equal(result.current.history.orders.length, 1));
  withdraw();
  await refreshHistory();
  await waitFor(() => assert.equal(result.current.orders[0]?.assignment, 'disputed'));
  assert.equal(reads(), previousReads + 2);
  assert.deepEqual(result.current.deliveries, []);
});

for (const pending of [false, true]) test(`a replacement gets its own check when the original check ${pending ? 'returns a late omission' : 'already succeeded'}`, async () => {
  const {state, result, client, reads, previousReads, refreshHistory} = await mountListedCheckout();
  const gate = Promise.withResolvers<void>();
  if (pending) {
    state.orders = [];
    const fetch = globalThis.fetch;
    mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
      const response = await fetch(input, init);
      if (String(input).endsWith(ORDER_PATH) && reads() === previousReads + 1) await gate.promise;
      return response;
    });
  }
  const replacement = delivery({deliveryId: 43});
  try {
    state.history = [];
    await refreshHistory();
    await waitFor(() => {
      assert.equal(reads(), previousReads + 1);
      assert.equal(client.isFetching(), pending ? 1 : 0);
    });
    state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
      revision: {checkout: 4, delivery: 1}, delivery: replacement}];
    await act(async () => {
      await client.refetchQueries({queryKey: ['dmx-stripe-orders', 11155111, SUBJECT, [SESSION]], exact: true});
    });
    await waitFor(() => assert.deepEqual(result.current.deliveries, [replacement]));
  } finally { await act(async () => gate.resolve()); }
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.deepEqual(result.current.deliveries, [replacement]);

  state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'disputed', revision: {checkout: 4, delivery: 0}}];
  const before = reads();
  await refreshHistory();
  await waitFor(() => assert.equal(result.current.orders[0]?.assignment, 'disputed'));
  assert.deepEqual(result.current.deliveries, []);
  await refreshHistory();
  assert.equal(reads(), before + 1);
});

for (const withdrawn of [false, true]) test(`the first complete history after an outage checks a shipment once (${withdrawn ? 'withdrawn' : 'confirmed'})`, async () => {
  const {state, result, client, reads, previousReads, withdraw, refreshHistory} = await mountListedCheckout({historyOffline: true});
  if (withdrawn) withdraw();
  await refreshHistory();
  await waitFor(() => {
    assert.equal(reads(), previousReads + 1);
    assert.equal(client.isFetching(), 0);
    assert.equal(result.current.orders[0]?.assignment, withdrawn ? 'disputed' : 'confirmed');
    assert.equal(result.current.deliveries.length, withdrawn ? 0 : 1);
  });
  assert.equal(orderPollDelay(client), withdrawn ? 10_000 : false);

  state.history = [delivery({deliveryId: 41, stripeCheckoutSessionId: 'cs_test_other'})];
  await refreshHistory();
  await waitFor(() => assert.equal(result.current.history.orders.length, 1));
  assert.equal(reads(), previousReads + 1);
});

async function mountListedCheckout({historyOffline = false} = {}) {
  const f = fixture();
  seedSession();
  seedMarker();
  const revision = {checkout: 3, delivery: 1};
  const original = {sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: delivery()};
  const shipment = {...original.delivery, orderRevision: revision};
  f.state.history = historyOffline ? [] : [shipment];
  f.state.orders = [original];
  const offline = historyOffline ? mockHistoryPages(() => { throw new TypeError('History unavailable'); }) : null;
  const {result, refresh, client} = mountCheckout(new QueryClient({defaultOptions: {queries: {retryDelay: 0, gcTime: Infinity}}}));
  const reads = () => f.requests.filter(request => request.path === ORDER_PATH).length;
  await waitFor(() => {
    assert.equal(result.current.deliveries.length, 1);
    if (historyOffline) assert.ok(result.current.error);
    else assert.equal(result.current.history.orders.length, 1);
    assert.equal(client.isFetching(), 0);
  });
  offline?.mock.restore();
  const withdraw = () => {
    f.state.history = [];
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'disputed',
      revision: {checkout: 3, delivery: 0}}];
  };
  return {state: f.state, shipment, result, client, reads, previousReads: reads(), withdraw,
    refreshHistory: () => refresh('dmx-stripe-shipments')};
}

function mockHistoryPages(page: (older: boolean) => {orders: DmxShipment[]; disputes?: DmxOrderDispute[]}) {
  const fetch = globalThis.fetch;
  const cursor = {version: 1, owner: `anonymous:${SUBJECT}`, sortAtMs: 54,
    documentPath: `drops/${DMX_STRIPE_DROP_ID}/deliveryOrders/54`};
  return mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith(HISTORY_PATH)) return fetch(input, init);
    const {shipmentsPage} = JSON.parse(String(init?.body));
    if (!shipmentsPage.cursor) return Response.json({...page(false), nextCursor: cursor});
    assert.deepEqual(shipmentsPage.cursor, cursor);
    return Response.json({...page(true), nextCursor: null});
  });
}

test('a first-page dispute withdraws the shipment even if refreshing older history fails', async () => {
  const {shipment, result, client, refreshHistory} = await mountListedCheckout();
  let disputed = false;
  mockHistoryPages(older => {
    if (older && disputed) throw new TypeError('Older shipments unavailable');
    if (disputed) return {orders: [], disputes: [{sessionId: SESSION, revision: {checkout: 3, delivery: 0}}]};
    return {orders: older ? [] : [shipment]};
  });
  await refreshHistory();
  await waitFor(() => assert.ok(result.current.history.hasMore));
  await act(async () => { await result.current.history.fetchMore(); });
  await waitFor(() => assert.equal(result.current.history.hasMore, false));
  assert.equal(orderPollDelay(client), false);

  disputed = true;
  await refreshHistory();
  await waitFor(() => {
    assert.ok(result.current.history.error);
    assert.deepEqual(result.current.deliveries, []);
  });
  assert.equal(result.current.orders[0]?.assignment, 'disputed');
  assert.equal(orderPollDelay(client), 10_000);
});

test('a second-page dispute can withdraw a checkout repaired after the first page', async () => {
  const {state, original, replacement, result, client, unlink} = await mountHighVersionDelivery();
  mockHistoryPages(() => ({orders: [], disputes: state.disputes}));
  await unlink();
  state.orders = [{...original, revision: {checkout: 3, delivery: 1}, delivery: replacement}];
  await act(async () => { await client.refetchQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.deepEqual(result.current.deliveries, [replacement]));
  assert.ok(result.current.history.hasMore);

  await act(async () => { await result.current.history.fetchMore(); });
  await waitFor(() => {
    assert.equal(result.current.history.hasMore, false);
    assert.deepEqual(result.current.deliveries, []);
  });
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.equal(orderPollDelay(client), 10_000);
});

for (const present of [true, false]) test(`checkout recheck waits for the final history page when the shipment is ${present ? 'there' : 'missing'}`, async () => {
  const {shipment, result, client, reads, previousReads, refreshHistory, withdraw} = await mountListedCheckout();
  mockHistoryPages(older => ({orders: older && present ? [shipment] : []}));
  if (!present) withdraw();
  await refreshHistory();
  await waitFor(() => assert.equal(result.current.history.hasMore, true));
  assert.equal(reads(), previousReads);
  assert.equal(result.current.deliveries.length, 1);
  await act(async () => { await result.current.history.fetchMore(); });
  await waitFor(() => {
    assert.equal(result.current.history.hasMore, false);
    assert.equal(result.current.orders[0]?.assignment, present ? 'confirmed' : 'disputed');
    assert.equal(client.isFetching(), 0);
  });
  assert.equal(result.current.deliveries.length, present ? 1 : 0);
  await refreshHistory();
  assert.equal(reads(), previousReads + (present ? 0 : 1));
});

test('a tracking update cannot mask a checkout dispute received during the same lookup', async () => {
  const {state, shipment, result, client, refreshHistory, withdraw} = await mountListedCheckout();
  const release = holdOrderReads();
  const lookup = client.refetchQueries({queryKey: ['dmx-stripe-orders']});
  try {
    await waitFor(() => assert.equal(result.current.loading, true));
    state.history = [{...shipment, orderRevision: {checkout: 3, delivery: 2}, fulfillmentTrackingCode: 'updated'}];
    await refreshHistory();
    await waitFor(() => assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'updated'));
    withdraw();
  } finally {
    await release();
    await act(async () => { await lookup; });
  }
  await waitFor(() => assert.equal(result.current.orders[0]?.assignment, 'disputed'));
  assert.deepEqual(result.current.deliveries, []);
  assert.equal(orderPollDelay(client), 10_000);
});

test('a checkout lookup started before a shipment disappeared cannot satisfy its recheck', async () => {
  const {result, client, reads, previousReads, refreshHistory, withdraw} = await mountListedCheckout();
  const started = Promise.withResolvers<void>();
  const stale = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input).endsWith(ORDER_PATH) && reads() === previousReads + 1) {
      started.resolve();
      await stale.promise;
    }
    return response;
  });
  let lookup!: Promise<void>;
  try {
    await act(async () => {
      lookup = client.refetchQueries({queryKey: ['dmx-stripe-orders']});
      await started.promise;
    });
    withdraw();
    await refreshHistory();
    await waitFor(() => assert.equal(result.current.history.orders.length, 0));
  } finally {
    await act(async () => { stale.resolve(); await lookup; });
  }
  await waitFor(() => assert.equal(result.current.orders[0]?.assignment, 'disputed'));
  assert.deepEqual(result.current.deliveries, []);
  await refreshHistory();
  assert.equal(reads(), previousReads + 2);
});

test('a failed withdrawal recheck retries on the next complete history refresh even with unchanged rows', async () => {
  const {result, client, reads, previousReads, refreshHistory, withdraw} = await mountListedCheckout();
  const fetch = globalThis.fetch;
  let failures = 0;
  const offline = mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith(ORDER_PATH)) return fetch(input, init);
    failures++;
    throw new TypeError('Checkout unavailable');
  });
  withdraw();
  await refreshHistory();
  await waitFor(() => {
    assert.ok(failures);
    assert.equal(client.isFetching(), 0);
  });
  assert.equal(result.current.deliveries.length, 1);
  offline.mock.restore();
  await refreshHistory();
  await waitFor(() => assert.equal(result.current.orders[0]?.assignment, 'disputed'));
  assert.deepEqual(result.current.deliveries, []);
  await refreshHistory();
  assert.equal(reads(), previousReads + 1);
});

test('a legacy response cannot show a previously linked shipment under a missing session ID', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const revision = {checkout: 3, delivery: 1};
  const original = delivery({fulfillmentTrackingCode: 'withdrawn'});
  const legacy = delivery({deliveryId: 41, items: [{kind: 'dude', refId: 11}]});
  delete legacy.stripeCheckoutSessionId;
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision, delivery: original}];
  f.state.history = [{...original, orderRevision: revision}, legacy];
  const {result, client, refresh} = mountReturningCheckout();
  await waitFor(() => {
    assert.equal(client.isFetching(), 0);
    assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [42, 41]);
  });
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'disputed',
    revision: {checkout: 3, delivery: 0}}];
  f.state.history = [{...original, stripeCheckoutSessionId: undefined}, legacy];
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.ok(result.current.reveal?.retryOrder));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.deepEqual(result.current.deliveries, [legacy]);
});

test('a checkout omission cannot fall back to a stale versioned shipment on a normal visit', async () => {
  const {state, result, refreshHistory, client} = await mountListedCheckout();
  state.orders = [];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.equal(result.current.orders.length, 0));
  assert.deepEqual(result.current.deliveries, []);
  await refreshHistory();
  assert.deepEqual(result.current.deliveries, []);
});

test('a legacy shipment rejected by a provisional checkout stays hidden after an explicit omission', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.history = [delivery()];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [5, 10]}];
  const {result, client, refresh} = mountCheckout();
  await waitFor(() => {
    assert.deepEqual(result.current.orders[0]?.provisionalCardIds, [5, 10]);
    assert.equal(result.current.history.orders.length, 1);
    assert.equal(client.isFetching(), 0);
  });
  assert.deepEqual(result.current.deliveries, []);
  f.state.orders = [];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.orders, []));
  assert.deepEqual(result.current.deliveries, []);
  await refresh('dmx-stripe-shipments');
  assert.deepEqual(result.current.deliveries, []);
  assert.ok(result.current.missingOrder);
});

test('a markerless omitted return recovers late fulfillment after navigation without a saved checkout', async () => {
  const f = fixture();
  seedSession();
  const first = mountReturningCheckout();
  await waitFor(() => {
    assert.ok(first.result.current.missingOrder);
    assert.equal(first.client.isFetching(), 0);
  });
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  first.unmount();
  const shipment = delivery({fulfillmentTrackingCode: 'late'});
  const revision = {checkout: 4, delivery: 1};
  f.state.history = [{...shipment, orderRevision: revision}];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment}];
  const next = mountCheckout(first.client);
  await waitFor(() => {
    assert.equal(next.result.current.history.orders.length, 1);
    assert.equal(next.result.current.deliveries[0]?.fulfillmentTrackingCode, 'late');
    assert.equal(next.client.isFetching(), 0);
  });
  assert.deepEqual(next.result.current.deliveries.map(row => row.items), [shipment.items]);
  assert.equal(next.result.current.missingOrder, false);
  assert.equal(next.result.current.reveal, null);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('a markerless dispute keeps recovery available when a later history page disagrees', async () => {
  const f = fixture();
  seedSession();
  const dispute = {sessionId: SESSION, revision: {checkout: 3, delivery: 0}};
  const stale = delivery({orderRevision: {checkout: 3, delivery: 8}, fulfillmentTrackingCode: 'stale'});
  const repaired = delivery({orderRevision: {checkout: 4, delivery: 1}, fulfillmentTrackingCode: 'repaired'});
  const cursor = {version: 1, owner: `anonymous:${SUBJECT}`, sortAtMs: 54,
    documentPath: `drops/${DMX_STRIPE_DROP_ID}/deliveryOrders/54`};
  const fetch = globalThis.fetch;
  let resolved = false;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (!String(input).endsWith(HISTORY_PATH)) return fetch(input, init);
    const {shipmentsPage} = JSON.parse(String(init?.body));
    if (resolved) return Response.json({orders: [repaired], nextCursor: null});
    if (!shipmentsPage.cursor) return Response.json({orders: [], disputes: [dispute], nextCursor: cursor});
    assert.deepEqual(shipmentsPage.cursor, cursor);
    return Response.json({orders: [stale], nextCursor: null});
  });
  const {result, client} = mountCheckout();
  await waitFor(() => assert.ok(result.current.history.hasMore && result.current.missingOrder));
  await act(async () => { await result.current.history.fetchMore(); });
  await waitFor(() => {
    assert.equal(result.current.history.hasMore, false);
    assert.equal(client.isFetching(), 0);
  });
  assert.deepEqual(result.current.history.disputes, [dispute]);
  assert.deepEqual(result.current.deliveries, []);
  assert.equal(result.current.missingOrder, true);
  resolved = true;
  act(() => result.current.refresh());
  await waitFor(() => assert.deepEqual(result.current.deliveries, [repaired]));
  assert.equal(result.current.missingOrder, false);
  assert.equal(result.current.reveal, null);
  assert.equal(f.requests.some(request => request.path === ORDER_PATH || request.path === '/api/checkout/session'), false);
});

for (const state of ['allocating', 'expired', 'manual_review']) test(`markerless ${state} checkout keeps rejected legacy cards hidden after navigation`, async () => {
  const f = fixture();
  seedSession();
  f.state.history = [delivery()];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state,
    ...(state === 'allocating' ? {provisionalCardIds: [5, 10]} : {})}];
  const first = mountReturningCheckout();
  await waitForOrderState(first.client, state);
  await waitFor(() => assert.equal(first.result.current.history.orders.length, 1));
  assert.deepEqual(first.result.current.deliveries, []);
  assert.deepEqual(loadStripeCheckoutMarkers(markerStorage), []);
  first.unmount();

  const next = mountCheckout(first.client);
  await waitFor(() => assert.equal(next.client.isFetching(), 0));
  assert.deepEqual(next.result.current.deliveries, []);
  await next.refresh('dmx-stripe-shipments');
  assert.deepEqual(next.result.current.deliveries, []);
  assert.equal(next.result.current.reveal, null);
});

for (const versioned of [false, true]) test(`saved quantity blocks a short ${versioned ? 'versioned' : 'legacy'} shipment while checkout loads on a normal visit`, async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.history = [delivery({items: [{kind: 'dude', refId: 12}],
    ...(versioned ? {orderRevision: {checkout: 2, delivery: 1}} : {})})];
  const complete = delivery();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
    revision: {checkout: 3, delivery: 1}, delivery: complete}];
  const release = holdOrderReads();
  const {result} = mountCheckout();
  try {
    await waitFor(() => assert.equal(result.current.history.orders.length, 1));
    assert.equal(result.current.loading, true);
    assert.deepEqual(result.current.deliveries, []);
  } finally { await release(); }
  await waitFor(() => assert.deepEqual(result.current.deliveries, [complete]));
});

function checkoutOutsidePoll() {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {createdAt: Date.now() - 60_000});
  for (let i = 0; i < 20; i++) {
    const sessionId = 'cs_test_recent_' + i;
    seedMarker(sessionId);
    f.state.orders.push({sessionId, quantity: 2, state: 'allocating'});
  }
  return f;
}

test('saved quantity also protects shipments outside the active 20 checkouts', async () => {
  const f = checkoutOutsidePoll();
  const unrelated = delivery({deliveryId: 41, stripeCheckoutSessionId: 'cs_test_other'});
  f.state.history = [delivery({items: [{kind: 'dude', refId: 12}]}), unrelated];
  const {result, client} = mountCheckout();
  await waitFor(() => {
    assert.equal(result.current.orders.length, 20);
    assert.equal(result.current.history.orders.length, 2);
    assert.equal(client.isFetching(), 0);
  });
  assert.ok(result.current.orders.every(order => order.sessionId !== SESSION));
  assert.deepEqual(result.current.deliveries, [unrelated]);
});

test('manual retry verifies a quantity mismatch outside the active 20 checkouts', async () => {
  const {state, requests, mount} = checkoutOutsidePoll();
  const shipment = delivery({items: [{kind: 'dude', refId: 21}]});
  const revision = {checkout: 3, delivery: 1};
  state.history = [{...shipment, orderRevision: revision}];
  state.orders.unshift({sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'none', revision: {checkout: 2, delivery: 0}});
  const batches = () => requests.filter(req => req.path === ORDER_PATH).map(req => req.body.sessionIds as string[]);
  const checks = () => batches().filter(ids => ids.includes(SESSION)).length;
  const {view, client} = mount();
  const retry = await view.findByRole('button', {name: 'Check order status again'});
  await waitFor(() => assert.equal(client.isFetching(), 0));
  assert.equal(view.queryByRole('img', {name: 'Card #21'}), null);
  assert.equal(checks(), 1);
  state.orders[0] = {sessionId: SESSION, quantity: 1, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment};
  fireEvent.click(retry);
  await view.findByRole('img', {name: 'Card #21'});
  assert.equal(view.queryByRole('button', {name: 'Check order status again'}), null);
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-shipments']}); });
  assert.equal(checks(), 2);
  assert.ok(batches().every(ids => ids.length > 0 && ids.length <= 20));
});

test('manual retry rechecks an unchanged shipment after a markerless return was omitted twice', async () => {
  const {state, requests} = fixture();
  seedSession();
  const reads = () => requests.filter(request => request.path === ORDER_PATH).length;
  const first = mountReturningCheckout();
  await waitFor(() => assert.ok(first.result.current.missingOrder && first.client.isFetching() === 0));
  assert.equal(reads(), 1);
  first.unmount();

  const shipment = delivery();
  const revision = {checkout: 3, delivery: 1};
  state.history = [{...shipment, orderRevision: revision}];
  const {client, result, refresh} = mountCheckout(first.client);
  await waitFor(() => assert.ok(reads() === 2 && result.current.missingOrder && client.isFetching() === 0));
  state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment}];
  await refresh('dmx-stripe-shipments');
  assert.equal(reads(), 2);
  assert.deepEqual(result.current.deliveries, []);

  act(() => result.current.refresh());
  await waitFor(() => assert.deepEqual(result.current.deliveries, [shipment]));
  assert.equal(reads(), 3);
  assert.equal(result.current.missingOrder, false);
});

test('a dispute first seen in history can recover behind 20 newer allocating checkouts', async () => {
  const {state, requests} = checkoutOutsidePoll();
  state.disputes = [{sessionId: SESSION, revision: {checkout: 3, delivery: 0}}];
  const batches = () => requests.filter(request => request.path === ORDER_PATH).map(request => request.body.sessionIds as string[]);
  const {result, client, refresh} = mountCheckout();
  await waitFor(() => {
    assert.equal(result.current.orders.find(order => order.sessionId === SESSION)?.assignment, 'disputed');
    assert.equal(client.isFetching(), 0);
  });
  assert.equal(batches().flat().includes(SESSION), false);

  const shipment = delivery();
  const revision = {checkout: 3, delivery: 1};
  state.disputes = [];
  state.history = [{...shipment, orderRevision: revision}];
  state.orders.push({sessionId: SESSION, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed', revision, delivery: shipment});
  await refresh('dmx-stripe-shipments');
  await waitFor(() => assert.deepEqual(result.current.deliveries, [shipment]));
  assert.ok(batches().flat().includes(SESSION));
  assert.ok(batches().every(ids => ids.length > 0 && ids.length <= 20));
  assert.equal(result.current.missingOrder, false);
});

test('polling 20 active checkouts leaves an older shipment verification in flight', async () => {
  const {state, requests} = checkoutOutsidePoll();
  state.history = [delivery({orderRevision: {checkout: 3, delivery: 1}})];
  const {client, result, refresh} = mountCheckout();
  await waitFor(() => assert.ok(result.current.deliveries.length === 1 && client.isFetching() === 0));
  const primary = client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], type: 'active', exact: false})!;
  const checks = () => requests.filter(req => req.path === ORDER_PATH && (req.body.sessionIds as string[]).includes(SESSION));
  const gate = Promise.withResolvers<void>();
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetch(input, init);
    if (String(input).endsWith(ORDER_PATH)) await gate.promise;
    return response;
  });
  state.history = [];
  state.orders.push({sessionId: SESSION, quantity: 2, state: 'allocating', assignment: 'disputed', revision: {checkout: 3, delivery: 0}});
  let poll: Promise<void> | undefined;
  try {
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.equal(checks().length, 1));
    act(() => { poll = client.refetchQueries({queryKey: primary.queryKey, exact: true}); });
    await waitFor(() => assert.equal(result.current.loading, true));
  } finally {
    await act(async () => { gate.resolve(); await poll; });
  }
  await waitFor(() => assert.deepEqual(result.current.deliveries, []));
  assert.equal(checks().length, 1);
  assert.equal(result.current.orders.find(order => order.sessionId === SESSION)?.assignment, 'disputed');
});
