import assert from 'node:assert/strict';
import test, { after, afterEach, mock } from 'node:test';
import { createElement, type ReactNode } from 'react';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { DMX_MAINNET_COLLECTION, DMX_SALE_PRICE_WEI, type DmxSaleConfig } from '../shared/ethereum/dmxSale.ts';
import { DMX_CHECKOUT_GUEST_HEADER, DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID, DMX_STRIPE_PRICE_CHANGED, DMX_STRIPE_QUOTE_HEADER } from '../shared/ethereum/dmxStripe.ts';
import { STRIPE_CHECKOUT_OPERATION_HEADER } from '../shared/contracts.ts';
import type { DeliveryOrderSummary } from '../shared/contracts.ts';
import type { EthereumWallet } from '../src/ethereum/useEthereum111k.ts';
import { anonymousSessionTestHooks, currentAnonymousSubject, ensureAnonymousSession } from '../src/lib/anonymousSession.ts';
import { dmxGuestSessionTestHooks, currentDmxGuestSubject, ensureDmxGuestSession } from '../src/lib/dmxGuestSession.ts';
import { logoutSolanaSessions } from '../src/lib/logoutSolanaSessions.ts';
import { clearStaffWalletSession, saveStaffWalletSession } from '../src/lib/staffWalletSession.ts';
import { completeStripeCheckoutMarker, loadStripeCheckoutMarkers, rememberStripeCheckoutStarted, type StripeCheckoutMarkerStorage } from '../src/lib/stripeCheckoutMarkers.ts';
import { createBrowserLockManager } from './helpers/browserLocks.ts';
import { setupFrontendDom } from './helpers/frontendDom.ts';

const { dom } = setupFrontendDom();
Object.defineProperty(navigator, 'locks', {configurable: true, value: createBrowserLockManager()});
const { act, cleanup, fireEvent, render, renderHook, waitFor, within } = await import('@testing-library/react');
const { default: DmxSalePage } = await import('./helpers/dmxSalePage.tsx');
const { useDmxStripeCheckout } = await import('../src/ethereum/useDmxStripeCheckout.ts');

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
const markerStorage: StripeCheckoutMarkerStorage = {
  getItem: key => dom.window.localStorage.getItem(`dmx:${key}`),
  setItem: (key, value) => dom.window.localStorage.setItem(`dmx:${key}`, value),
  removeItem: key => dom.window.localStorage.removeItem(`dmx:${key}`),
};

function installNavigationCapture() {
  const location = {
    get href() { return dom.window.location.href; },
    get origin() { return dom.window.location.origin; },
    get pathname() { return dom.window.location.pathname; },
    get search() { return dom.window.location.search; },
    get hash() { return dom.window.location.hash; },
    assign: (url: string | URL) => redirects.push(String(url)),
  };
  Object.defineProperty(globalThis, 'window', {configurable: true, value: new Proxy(dom.window, {
    get(target, property) { return property === 'location' ? location : Reflect.get(target, property, target); },
  })});
}

afterEach(async () => {
  cleanup();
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

function orderPollDelay(client: QueryClient) {
  const query = client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false, type: 'active'})!;
  return (query.options as {refetchInterval: (query: unknown) => number | false}).refetchInterval(query);
}

function delivery(overrides: Partial<DeliveryOrderSummary> = {}): DeliveryOrderSummary {
  return {dropId: DMX_STRIPE_DROP_ID, deliveryId: 42, stripeCheckoutSessionId: SESSION,
    status: 'ready_to_ship', fulfillmentStatus: 'Preparing', createdAt: Date.now(),
    items: [{kind: 'dude', refId: 777}, {kind: 'dude', refId: 2}], ...overrides};
}

function fixture() {
  dom.reconfigure({url: `https://mons.shop${ROUTE}`});
  installNavigationCapture();
  const requests: Array<{path: string; body: Record<string, unknown>; headers: Headers; credentials?: RequestCredentials}> = [];
  const state = {config: {...config}, configWait: null as Promise<void> | null, mainnetConfig: {...config, chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION,
    priceWei: '130000000000000000', saleOpen: false, storefrontVisible: true, stripeCheckout: {enabled: false, unitAmountCents: 19900}} as DmxSaleConfig, subject: SUBJECT, orders: [] as unknown[], history: [] as DeliveryOrderSummary[],
    checkout: {id: SESSION, url: CHECKOUT_URL, livemode: false}, checkoutWait: null as Promise<void> | null,
    checkoutError: null as Error | null};
  mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(input), dom.window.location.origin).pathname;
    const body = JSON.parse(String(init?.body || '{}')) as Record<string, unknown>;
    requests.push({path, body, headers: new Headers(init?.headers), credentials: init?.credentials});
    if (path === CONFIG_PATH) {
      if (state.configWait) await state.configWait;
      return Response.json(state.config);
    }
    if (path === '/ethereum/dmx-sale/mainnet/config') return Response.json(state.mainnetConfig);
    if (path === '/api/auth/anonymous/session' || path === '/api/auth/dmx/session') return Response.json({subject: state.subject,
      refreshedAt: Date.now(), expiresAt: Date.now() + 3_600_000});
    if (path === '/api/checkout/session') {
      await state.checkoutWait;
      if (state.checkoutError) throw state.checkoutError;
      return Response.json(state.checkout);
    }
    if (path === ORDER_PATH) return Response.json({orders: state.orders.filter(order =>
      (body.sessionIds as string[]).includes((order as {sessionId: string}).sessionId))});
    if (path === HISTORY_PATH) return Response.json({orders: state.history, nextCursor: null});
    assert.fail(`Unexpected request: ${path}`);
  });
  const connections = mock.fn();
  const wallet: EthereumWallet = {address: null, provider: null, ready: true, status: 'disconnected',
    providerAvailability: 'unavailable', wallets: [], error: null, connect: connections,
    chooseWallet() {}, changeAccount() {}, checkAccount() {}, selectWallet() {}, cancel() {}, disconnect() {}};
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
  return {requests, state, connections, toasts, mount};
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
  const fetch = globalThis.fetch;
  mock.method(globalThis, 'fetch', async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith('/auth/dmx/session')) await gate.promise;
    return fetch(input, init);
  });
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
      return Response.json({orders: [delivery({dropId, deliveryId: id, stripeCheckoutSessionId: sessionId})],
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

test('success return consumes only Stripe parameters and renders private allocation, review and shipping states', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  seedMarker('cs_test_foreign_buyer', OTHER_SUBJECT);
  dom.reconfigure({url: `https://mons.shop${ROUTE}?keep=1&stripe_checkout=success&session_id=${SESSION}#cards`});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await view.findByText('Awaiting payment confirmation');
  assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1#cards`);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).find(marker => marker.sessionId === SESSION)?.status, 'completed');
  const statusRequest = f.requests.find(request => request.path === ORDER_PATH)!;
  assert.deepEqual(statusRequest.body, {sessionIds: [SESSION]});
  assert.equal(statusRequest.headers.get('authorization'), null);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('Payment confirmed · Order received');
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'manual_review'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('Payment received · Order needs attention');
  assert.equal(view.queryByRole('img', {name: 'Card #777'}), null);
  const shipped = delivery({fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://carrier.example/track/42'});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: {...shipped,
    claimCode: 'DO-NOT-EXPOSE', claimUrl: 'https://mons.shop/nfc?code=DO-NOT-EXPOSE'}}];
  f.state.history = [shipped];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('DMX · Order 42');
  assert.equal(view.getAllByText('DMX · Order 42').length, 1);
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
  await first.view.findByText('Payment confirmed · Order received');
  const machineDialog = {name: 'Divination Machina X vending machine'};
  await first.view.findByRole('dialog', machineDialog);
  first.view.unmount();
  first.client.clear();
  anonymousSessionTestHooks.resetValidation();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const second = f.mount();
  await second.view.findByText('DMX · Order 42');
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
  seedMarker(otherSession);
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
    await view.findByText('Order status is unavailable. You can check again in Card orders.');
    const overlay = view.getByRole('dialog');
    fireEvent.click(overlay);
    assert.equal(view.getByRole('dialog'), overlay);
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [63, 27]}];
    await view.findByText('Confirming assignment', undefined, {timeout: 2_500});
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
  await view.findByText('Order status temporarily unavailable');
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
  await view.findByText('Order status is unavailable. You can check again in Card orders.');
  fireEvent.click(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.ok(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
  assert.equal(view.queryByRole('button', {name: 'Return to shop'}), null);
  unavailable.mock.restore();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [63, 27]}];
  await view.findByText('Confirming assignment', undefined, {timeout: 2_500});
  assert.ok(view.getByRole('dialog', {name: 'Divination Machina X vending machine'}));
});

test('payment confirmation precedes the mined preview and previews follow reassignment until final delivery', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  const {view, client} = f.mount();
  await view.findByText('Payment confirmed · Order received');
  assert.ok(view.getByText('You can close this page. Your order will keep processing.'));
  assert.equal(view.queryByText('Confirming assignment'), null);
  assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0);
  assert.equal(orderPollDelay(client), 10_000);

  for (const ids of [[17, 23], [], [29, 31]]) {
    f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating',
      ...(ids.length ? {provisionalCardIds: ids} : {})}];
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
    await waitFor(() => assert.deepEqual(view.queryAllByRole('img', {name: /^Card #/})
      .map(element => element.getAttribute('alt')), ids.map(id => `Card #${id}`)));
    assert.deepEqual(Array.from(view.container.querySelectorAll('img.dmx-card--listed'), image => image.getAttribute('src')),
      ids.map(id => `https://cdn.lil.org/nft/dmx/cards/${id}.webp`));
    assert.equal(Boolean(view.queryByText('Confirming assignment')), ids.length > 0);
    assert.ok(view.getByText('Payment confirmed · Order received'));
    assert.equal(view.queryByText('Preparing'), null);
    assert.equal(view.queryByText('Use the link on each physical card to claim it when it arrives.'), null);
    assert.equal(view.container.querySelector('a[href*="/nfc"], a[href*="/claim"]'), null);
    assert.equal(orderPollDelay(client), 10_000);
  }

  const ready = delivery({items: [{kind: 'dude', refId: 29}, {kind: 'dude', refId: 31}]});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: ready}];
  f.state.history = [ready];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('DMX · Order 42');
  assert.equal(view.queryByText('Confirming assignment'), null);
  assert.equal(view.queryByText('Payment confirmed · Order received'), null);
  assert.ok(view.getByText('Preparing'));
  assert.equal(view.container.querySelectorAll('.delivery-row').length, 1);
  assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 2);
  assert.equal(orderPollDelay(client), false);
  assert.equal(f.requests.some(request => request.path === '/api/checkout/session'), false);
});

test('unavailable order status clears provisional cards without losing payment confirmation', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]}];
  const {view, client} = f.mount();
  await view.findByRole('img', {name: 'Card #17'});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'unavailable'}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await waitFor(() => assert.equal(view.queryAllByRole('img', {name: /^Card #/}).length, 0));
  assert.ok(view.getByText('Payment confirmed · Order received'));
  assert.equal(view.queryByText('Confirming assignment'), null);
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
  assert.ok(view.getByText('Payment confirmed · Order received'));
  assert.equal(view.queryByText('Confirming assignment'), null);
  assert.equal(orderPollDelay(client), 10_000);
  unavailable = false;
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [29, 31]}];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByRole('img', {name: 'Card #29'});
  assert.equal(view.queryByRole('img', {name: 'Card #17'}), null);
  assert.ok(view.getByText('Confirming assignment'));
});

test('cached testnet orders stay hidden on mainnet and return when navigating back', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const {view, client, changeChain} = f.mount();
  await view.findByText('DMX · Order 42');
  const requestsBeforeMainnet = f.requests.filter(request => request.path === ORDER_PATH).length;
  changeChain(1);
  await waitFor(() => assert.equal(client.getQueryData<DmxSaleConfig>(['dmx-sale', 'config', 1])?.chainId, 1));
  assert.equal(view.queryByRole('region', {name: 'DMX card orders'}), null);
  assert.equal(view.queryByRole('button', {name: /Checkout/}), null);
  assert.equal(f.requests.filter(request => request.path === ORDER_PATH).length, requestsBeforeMainnet);
  changeChain(11155111);
  await view.findByText('DMX · Order 42');
  assert.ok(view.getByRole('region', {name: 'DMX card orders'}));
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
  await view.findByText('DMX · Order 42');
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
  const {view} = f.mount();
  await view.findByText('Could not load your card orders. Try again.');
  unavailable = false;
  fireEvent.click(view.getByRole('button', {name: 'Check order status again'}));
  await view.findByText('Payment confirmed · Order received');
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
  await view.findByText('DMX · Order 42');
  await act(async () => { await logoutSolanaSessions(); await ensureAnonymousSession(); });
  assert.equal(currentAnonymousSubject(), OTHER_SUBJECT);
  assert.equal(currentDmxGuestSubject(), SUBJECT);
  assert.ok(view.getByText('DMX · Order 42'));
});

test('an unavailable unpaid lookup retains other orders and does not erase verified payment state', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  seedMarker('cs_test_unavailable');
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'},
    {sessionId: 'cs_test_unavailable', quantity: 2, state: 'unavailable'}];
  const {view, client} = f.mount();
  await view.findByText('Order status temporarily unavailable');
  assert.ok(view.getByText('Payment confirmed · Order received'));
  assert.equal(orderPollDelay(client), 10_000);
  f.state.orders[0] = {sessionId: SESSION, quantity: 2, state: 'unavailable'};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  assert.ok(view.getByText('Payment confirmed · Order received'));
  assert.equal(orderPollDelay(client), 10_000);
  f.state.orders[0] = {sessionId: SESSION, quantity: 2, state: 'manual_review', retrying: true};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('Your payment is recorded. We’re retrying your order.');
  assert.equal(orderPollDelay(client), 10_000);
});

test('shipment history updates replace the checkout snapshot and preserve early checkout deliveries', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const {view, client} = f.mount();
  await view.findByText('DMX · Order 42');
  assert.ok(view.getByText('Preparing'));
  f.state.history = [delivery({fulfillmentStatus: 'Shipped', fulfillmentUpdatedAt: Date.now(),
    fulfillmentTrackingCode: 'https://carrier.example/42'})];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-shipments']}); });
  await view.findByText('Shipped');
  assert.equal(view.queryByText('Preparing'), null);
  assert.equal(view.getByRole('link', {name: 'Tracking'}).getAttribute('href'), 'https://carrier.example/42');
  assert.equal(view.getAllByText('DMX · Order 42').length, 1);
});

test('a newer checkout shipment cannot be replaced by older history', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery({
    fulfillmentStatus: 'Shipped', fulfillmentUpdatedAt: 200, fulfillmentTrackingCode: 'https://carrier.example/42'})}];
  f.state.history = [delivery({fulfillmentUpdatedAt: 100})];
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
  await view.findByText('Payment confirmed · Order received');
  assert.equal(client.getQueryCache().findAll({queryKey: ['dmx-stripe-orders'], predicate: query =>
    query.queryKey[2] === SUBJECT}).length, 1);
  f.state.orders[0] = {sessionId: 'cs_test_a', quantity: 2, state: 'ready_to_ship',
    delivery: delivery({stripeCheckoutSessionId: 'cs_test_a'})};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('DMX · Order 42');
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
  const {view, client} = f.mount();
  await view.findByText('3 cards');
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
    assert.match(view.getByText('3 cards').closest('.delivery-row')!.textContent!, /Payment confirmed · Order received/);
    assert.ok(view.getByText('DMX · Order 42'));
  } finally {
    await act(async () => { release(); await responseReady; });
  }
  await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders', 11155111, SUBJECT, nextSessions]})?.state.fetchStatus, 'idle'));
  assert.match(view.getByText('3 cards').closest('.delivery-row')!.textContent!, /Payment confirmed · Order received/);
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
    const {view, client} = f.mount();
    await view.findByText('3 cards');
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
    const stateLabel = (state: string) => state === 'allocating'
      ? 'Payment confirmed · Order received' : 'Payment received · Order needs attention';
    assert.ok(view.getByText(stateLabel(latestState)));
    assert.equal(orderPollDelay(client), latestState === 'allocating' ? 10_000 : false);
    unavailable = false;
    const recoveredState = latestState === 'allocating' ? 'manual_review' : 'allocating';
    f.state.orders[1] = {sessionId: 'cs_test_02', quantity: 3, state: recoveredState};
    await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders'], type: 'active'}); });
    await view.findByText(stateLabel(recoveredState));
    await waitFor(() => assert.equal(orderPollDelay(client), recoveredState === 'allocating' ? 10_000 : false));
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
  const {view} = f.mount();
  await view.findByText('Payment confirmed · Order received');
  assert.ok(f.requests.some(request => request.path === ORDER_PATH &&
    (request.body.sessionIds as string[])[0] === 'cs_test_1'));
  assert.equal(view.getAllByText(/DMX · Order/).length, 20);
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
  await view.findByText('Payment received · Order needs attention');
  assert.equal(view.queryByText('Awaiting payment confirmation'), null);
  assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1#cards`);
  const markers = loadStripeCheckoutMarkers(markerStorage);
  assert.ok(markers.find(marker => marker.sessionId === SESSION)?.cancelledAt);
  assert.equal(markers.find(marker => marker.sessionId === otherSession)?.cancelledAt, undefined);
  assert.equal(markers.find(marker => marker.authSubject === OTHER_SUBJECT)?.cancelledAt, undefined);
  assert.equal(orderPollDelay(client), false);
  f.state.orders[0] = {sessionId: SESSION, quantity: 2, state: 'allocating'};
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders']}); });
  await view.findByText('Payment confirmed · Order received');
  assert.equal(orderPollDelay(client), 10_000);
});

test('an unrelated cancellation cannot hide another checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {operationId: '123e4567-e89b-42d3-a456-426614174010'});
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=cancel&dmx_checkout=123e4567-e89b-42d3-a456-426614174011`});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view} = f.mount();
  await view.findByText('Awaiting payment confirmation');
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt, undefined);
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
  await view.findByText('Awaiting payment confirmation');
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].cancelledAt, undefined);
  assert.equal(loadStripeCheckoutMarkers(markerStorage)[0].status, 'completed');
  assert.equal(orderPollDelay(client), 10_000);
  assert.equal(dom.window.location.href, `https://mons.shop${ROUTE}?keep=1`);
});

test('old unverified attempts stop automatic polling while manual refresh can recover payment', async () => {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {createdAt: Date.now() - 130_000});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await view.findByText('Awaiting payment confirmation');
  assert.equal(orderPollDelay(client), false);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating'}];
  fireEvent.click(view.getByRole('button', {name: 'Check order status again'}));
  await view.findByText('Payment confirmed · Order received');
  assert.equal(orderPollDelay(client), 10_000);
});

test('verified expired attempts are hidden and stop polling', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'expired'}];
  const {view, client} = f.mount();
  await waitFor(() => assert.equal(client.getQueryCache().find({queryKey: ['dmx-stripe-orders'], exact: false})?.state.status, 'success'));
  await waitFor(() => assert.equal(view.queryByRole('region', {name: 'DMX card orders'}), null));
  assert.equal(orderPollDelay(client), false);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).length, 1);
});

test('history recovers a later fulfilled order after unverified payment polling has stopped', async () => {
  const f = fixture();
  seedSession();
  seedMarker(SESSION, SUBJECT, {createdAt: Date.now() - 130_000});
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'awaiting_payment'}];
  const {view, client} = f.mount();
  await view.findByText('Awaiting payment confirmation');
  assert.equal(orderPollDelay(client), false);
  f.state.history = [delivery()];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-shipments']}); });
  await view.findByText('DMX · Order 42');
  assert.equal(view.queryByText('Awaiting payment confirmation'), null);
});

test('saved markers stay scoped to the anonymous buyer and completed shipments recover without markers', async () => {
  const f = fixture();
  seedSession();
  seedMarker('cs_test_other_buyer', OTHER_SUBJECT);
  f.state.history = [delivery(), delivery({dropId: 'card_nft_2', deliveryId: 100, stripeCheckoutSessionId: 'cs_test_other_drop'})];
  const {view} = f.mount();
  await view.findByText('DMX · Order 42');
  assert.equal(view.queryByText('DMX · Order 100'), null);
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

test('a stale mainnet Checkout button checks visibility before creating a live session', async () => {
  const f = mainnetFixture();
  const {view} = f.mount(1);
  const button = await view.findByRole('button', {name: /Checkout/});
  f.state.mainnetConfig.storefrontVisible = false;
  fireEvent.click(button);
  await waitFor(() => assert.ok(f.toasts.includes('Card checkout is unavailable.')));
  assert.ok(!f.requests.some(request => request.path === '/api/checkout/session'));
  assert.deepEqual(redirects, []);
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
  assert.equal(view.queryByText('DMX · Order 42'), null);
  assert.equal(dom.window.location.href, `https://mons.shop/${DMX_MAINNET_STRIPE_DROP_ID}?keep=1`);
  assert.equal(loadStripeCheckoutMarkers(markerStorage).find(marker => marker.sessionId === mainnetSession)?.status, 'completed');
  assert.deepEqual(f.requests.find(request => request.path === ORDER_PATH)!.body, {sessionIds: [mainnetSession], chainId: 1});
  assert.equal(f.requests.find(request => request.path === HISTORY_PATH)!.body.chainId, 1);
  f.state.orders[0] = {sessionId: mainnetSession, quantity: 2, state: 'ready_to_ship', delivery: mainnetDelivery};
  f.state.history = [mainnetDelivery, delivery()];
  await act(async () => { await client.invalidateQueries({queryKey: ['dmx-stripe-orders', 1]}); });
  await view.findByText('DMX · Order 84');
  changeChain(11155111);
  await view.findByText('DMX · Order 42');
  assert.equal(view.queryByText('DMX · Order 84'), null);
  assert.equal(view.queryByRole('img', {name: 'Card #17'}), null);
  changeChain(1);
  await view.findByText('DMX · Order 84');
  assert.equal(view.queryByText('DMX · Order 42'), null);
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
  assert.equal(view.queryByRole('region', {name: 'DMX card orders'}), null);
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

function mountReturningCheckout(client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}})) {
  dom.reconfigure({url: `https://mons.shop${ROUTE}?stripe_checkout=success&session_id=${SESSION}`});
  clients.add(client);
  const {result} = renderHook(() => useDmxStripeCheckout(11155111, config, () => {}), {
    wrapper: ({children}: {children: ReactNode}) => createElement(QueryClientProvider, {client}, children),
  });
  return {result, refresh: (key: string) => act(async () => { await client.invalidateQueries({queryKey: [key]}); })};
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
  f.state.history = [delivery()];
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

test('shipment history can recover a pending lookup but cannot shorten a known checkout', async () => {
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
    f.state.history = [delivery()];
    await refresh('dmx-stripe-shipments');
    await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [777, 2]));
    f.state.orders = [{sessionId: SESSION, quantity: 3, state: 'allocating'}];
  } finally {
    await release();
  }
  await waitFor(() => assert.equal(result.current.reveal?.quantity, 3));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  const confirmed = delivery({items: [15, 23, 50].map(refId => ({kind: 'dude', refId}))});
  f.state.orders = [{sessionId: SESSION, quantity: 3, state: 'ready_to_ship', delivery: confirmed}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23, 50]));
});

test('the machine and Card orders agree when shipment history conflicts with the checkout', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const stale = delivery({items: [{kind: 'dude', refId: 21}, {kind: 'dude', refId: 22}],
    fulfillmentStatus: 'Shipped', fulfillmentUpdatedAt: 123, fulfillmentTrackingCode: 'tracking-42'});
  f.state.history = [stale, {...stale, deliveryId: 41}];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: delivery()}];
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => assert.equal(result.current.deliveries[0]?.fulfillmentTrackingCode, 'tracking-42'));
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

test('a remounted return waits for a fresh provisional assignment before showing the cards', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const client = new QueryClient({defaultOptions: {queries: {retry: false, gcTime: Infinity}}});
  client.setQueryData(['dmx-stripe-orders', 11155111, SUBJECT, [SESSION]],
    [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [17, 18]}], {updatedAt: Date.now() - 600_000});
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
  f.state.history = [delivery()];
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
  fireEvent.click(await view.findByRole('button', {name: 'Check order status again'}));
  await view.findByRole('dialog', {name: 'Divination Machina X vending machine'});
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
    await view.findByText('Payment confirmed · Order received');
    assert.equal(view.queryByRole('dialog', {name: 'Divination Machina X vending machine'}), null);
  } finally { await act(async () => gate.resolve()); }
});

test('contradictory same-session shipments are withheld until checkout identifies the delivery', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const conflict = delivery({deliveryId: 43, items: [{kind: 'dude', refId: 21}, {kind: 'dude', refId: 22}]});
  f.state.history = [delivery(), conflict];
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'allocating', provisionalCardIds: [21, 22]}];
  const {result, refresh} = mountReturningCheckout();
  await waitFor(() => assert.ok(result.current.reveal?.error));
  assert.deepEqual(result.current.reveal?.cardIds, []);
  assert.equal(result.current.deliveries.length, 0);
  assert.equal(result.current.orders[0].provisionalCardIds, undefined);
  assert.equal(result.current.missingOrder, true);
  f.state.orders = [{sessionId: SESSION, quantity: 2, state: 'ready_to_ship', delivery: conflict}];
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
  await waitFor(() => assert.deepEqual(result.current.deliveries.map(row => row.deliveryId), [42, 43]));
  f.state.orders = [allocating];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.orders[0].provisionalCardIds, undefined));
  assert.deepEqual(result.current.reveal?.cardIds, [777, 2]);

  const confirmed = delivery({items: [{kind: 'dude', refId: 15}, {kind: 'dude', refId: 23}]});
  f.state.orders = [{...allocating, state: 'ready_to_ship', delivery: confirmed}];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.deepEqual(result.current.reveal?.cardIds, [15, 23]));
  f.state.orders = [allocating];
  await refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(result.current.reveal?.assignmentUncertain, true));
  assert.deepEqual(result.current.reveal?.cardIds, []);
});

for (const marker of [true, false]) test(`disputed shipment cards survive navigation and reload ${marker ? 'with' : 'without'} a checkout marker`, async () => {
  const f = fixture();
  seedSession();
  if (marker) seedMarker();
  const client = new QueryClient();
  const allocating = {sessionId: SESSION, quantity: 2, state: 'allocating'};
  f.state.history = [delivery()];
  f.state.orders = [{...allocating, provisionalCardIds: [15, 23]}];
  const first = mountReturningCheckout(client);
  await waitFor(() => {
    assert.equal(first.result.current.history.orders.length, 1);
    assert.deepEqual(first.result.current.reveal?.cardIds, [15, 23]);
    assert.deepEqual(first.result.current.deliveries, []);
  });
  const disputeKey = `dmx:shipment-disputes:11155111:${SUBJECT}`;
  assert.match(dom.window.sessionStorage.getItem(disputeKey) ?? '', /^[0-9a-f]{64}$/);
  assert.equal(dom.window.localStorage.getItem(disputeKey), null);
  f.state.orders = [allocating];
  await first.refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(first.result.current.reveal?.assignmentUncertain, true));
  for (const cache of [client, new QueryClient()]) {
    cleanup();
    const returned = mountReturningCheckout(cache);
    await waitFor(() => {
      assert.equal(returned.result.current.history.orders.length, 1);
      assert.equal(returned.result.current.reveal?.assignmentUncertain, true);
    });
    assert.deepEqual(returned.result.current.deliveries, []);
  }
  cleanup();
  seedSession(OTHER_SUBJECT);
  f.state.subject = OTHER_SUBJECT;
  const otherGuest = mountReturningCheckout();
  await waitFor(() => assert.deepEqual(otherGuest.result.current.reveal?.cardIds, [777, 2]));
  cleanup();
  seedSession();
  f.state.subject = SUBJECT;
  f.state.orders = [{...allocating, provisionalCardIds: [777, 2]}];
  const confirmed = mountReturningCheckout();
  await waitFor(() => assert.equal(confirmed.result.current.deliveries.length, 1));
  assert.equal(dom.window.sessionStorage.getItem(disputeKey), null);
  cleanup();
  f.state.orders = [allocating];
  const last = mountReturningCheckout();
  await waitFor(() => assert.deepEqual(last.result.current.reveal?.cardIds, [777, 2]));
});

test('an omitted checkout polls briefly and a later matching shipment recovers it without a click', async () => {
  const f = fixture();
  seedSession();
  seedMarker();
  const client = new QueryClient();
  const {result, refresh} = mountReturningCheckout(client);
  await waitFor(() => assert.ok(result.current.missingOrder && result.current.reveal?.error));
  assert.equal(orderPollDelay(client), 10_000);
  const later = Date.now() + 3 * 60_000;
  mock.method(Date, 'now', () => later);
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
  f.state.orders = [{...allocating, provisionalCardIds: [777, 2]}];
  await next.refresh('dmx-stripe-orders');
  await waitFor(() => assert.equal(next.result.current.deliveries.length, 1));
});
