import { mockMethod } from '../../helpers/mockMethod.ts';
import assert from 'node:assert/strict';
import test, { afterEach, beforeEach, mock, type TestContext } from 'node:test';
import { JSDOM } from 'jsdom';
import { createElement, type PropsWithChildren } from 'react';
import {
  completeStripeCheckoutMarker,
  loadStripeCheckoutMarkers,
  rememberStripeCheckoutStarted,
} from '../../../src/lib/stripeCheckoutMarkers.ts';
import type { DeliveryOrderSummary, ReconcileProfileStateResponse } from '../../../src/types.ts';

const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://mons.shop/' });
for (const key of ['window', 'document', 'navigator', 'HTMLElement', 'MutationObserver', 'getComputedStyle'] as const) {
  Object.defineProperty(globalThis, key, { configurable: true, value: key === 'window' ? dom.window : dom.window[key] });
}
Object.defineProperty(globalThis, 'IS_REACT_ACT_ENVIRONMENT', { configurable: true, writable: true, value: true });

const { act, cleanup, renderHook, waitFor } = await import('@testing-library/react');
const { QueryClient, QueryClientProvider, focusManager, onlineManager } = await import('@tanstack/react-query');
const { useStripeCheckoutRecovery } = await import('../../../src/hooks/useStripeCheckoutRecovery.ts');
const { useShipmentHistory } = await import('../../../src/hooks/useShipmentHistory.ts');
const { anonymousSessionTestHooks, ensureAnonymousSession } = await import('../../../src/lib/anonymousSession.ts');
const { useSuccessHud } = await import('../../../src/components/SuccessHud.tsx');

type Options = Parameters<typeof useStripeCheckoutRecovery>[0];
const clients: InstanceType<typeof QueryClient>[] = [];
const SUBJECT = 'anon:00000000-0000-4000-8000-000000000001';
const WALLET = 'wallet-a';
const DROP = 'test-drop';
let presentSessionIds: string[] = [];

beforeEach(() => {
  dom.window.localStorage.clear();
  dom.window.history.replaceState(null, '', '/');
  presentSessionIds = [];
  mockMethod({ mock }, globalThis, 'fetch', async (input, init) => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (String(input) === '/api/profile/shipment-presence') {
      const body = JSON.parse(String(init?.body)) as { stripeSessionIds: string[] };
      return Response.json({ stripeSessionIds: presentSessionIds.filter((id) => body.stripeSessionIds.includes(id)), deliveries: [] });
    }
    throw new Error(`Unexpected request: ${String(input)}`);
  });
});

afterEach(() => {
  cleanup();
  clients.splice(0).forEach((client) => client.clear());
  mock.restoreAll();
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

function options(overrides: Partial<Options> = {}): Options {
  return {
    auth: {
      authSubject: SUBJECT,
      sessionWallet: WALLET,
      authenticated: true,
      loading: false,
      sessionResolution: 'settled',
      shipmentsRevision: 0,
      reconcileProfile: async () => null,
      refreshProfileState: async () => true,
    },
    connectedWallet: WALLET,
    dropId: DROP,
    mintStats: { minted: 10, total: 100, remaining: 90, mintSelectionAvailability: { M: 8 } },
    shouldFetchMintStats: true,
    refetchStats: async () => undefined,
    onStatus: () => undefined,
    onCompleted: () => undefined,
    ...overrides,
  };
}

function checkout(sessionId: string, completed = true) {
  rememberStripeCheckoutStarted({ sessionId, authSubject: SUBJECT, dropId: DROP });
  if (completed) completeStripeCheckoutMarker({ sessionId, authSubject: SUBJECT });
}

function shipment(sessionId: string): DeliveryOrderSummary {
  return { dropId: DROP, deliveryId: 1, status: 'processing', items: [], stripeCheckoutSessionId: sessionId };
}

function queryHarness(client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: Infinity } } })) {
  clients.push(client);
  const wrapper = ({ children }: PropsWithChildren) => createElement(
    QueryClientProvider,
    { client },
    children,
  );
  return { client, wrapper };
}

function mount(initialProps: Options, strict = false) {
  const { client, wrapper } = queryHarness();
  return { ...renderHook(useStripeCheckoutRecovery, { initialProps, wrapper, reactStrictMode: strict }), client };
}

for (const [name, query] of [
  ['missing', ''], ['malformed', '&session_id=not-a-session'], ['overlong', '&session_id=cs_' + 'a'.repeat(254)],
  ['ambiguous', '&session_id=cs_one&session_id=cs_two'],
]) test(`checkout with a session ID that is ${name} cannot announce success or start lookups`, async t => {
  const onCompleted = t.mock.fn();
  const onStatus = t.mock.fn();
  const requests = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected lookup'); });
  dom.window.history.replaceState(null, '', '/?keep=1&stripe_checkout=success' + query + '#inventory');
  mount(options({ onCompleted, onStatus }), true);
  await act(async () => undefined);
  assert.equal(dom.window.location.href, 'https://mons.shop/?keep=1#inventory');
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.equal(onStatus.mock.callCount(), 1);
  assert.match(onStatus.mock.calls[0].arguments[0], /unable to verify/i);
});

test('only the returned session can confirm checkout, once, after a delayed wallet lookup', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  checkout('cs_previous');
  checkout('cs_return', false);
  presentSessionIds = ['cs_previous'];
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_return');
  const pending = deferred<ReconcileProfileStateResponse | null>();
  const onCompleted = t.mock.fn();
  const onStatus = t.mock.fn();
  const initial = options({ onCompleted, onStatus });
  initial.auth = { ...initial.auth, reconcileProfile: () => pending.promise };
  const { rerender } = mount(initial, true);
  await act(async () => undefined);
  assert.deepEqual(loadStripeCheckoutMarkers().map(entry => entry.sessionId), ['cs_return']);
  assert.equal(onCompleted.mock.callCount(), 0);

  presentSessionIds = ['cs_return'];
  await act(async () => { pending.resolve({ mergedStripeDeliveryOrders: 1 }); });
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.equal(onCompleted.mock.calls[0].arguments[0], 'Stripe checkout completed.');
  assert.deepEqual(loadStripeCheckoutMarkers(), []);
  rerender({ ...initial, onCompleted: message => onCompleted(message) });
  await act(async () => { t.mock.timers.tick(120_001); });
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.deepEqual(onStatus.mock.calls.map(call => call.arguments[0]), [null]);
});

for (const replaced of [false, true]) test(`a cancellation only dismisses its own success notice (replaced=${replaced})`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const { result } = renderHook(() => useSuccessHud());
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_earlier');
  presentSessionIds = ['cs_earlier'];
  mount(options({ onCompleted: result.current.show }));
  await act(async () => undefined);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(result.current.announcement, 'Stripe checkout completed.');
  if (replaced) act(() => { result.current.show('You’re on the list.'); });
  await act(async () => {
    dom.window.history.replaceState(null, '', '/?stripe_checkout=cancel');
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(result.current.phase, replaced ? 'visible' : null);
  assert.equal(result.current.announcement, replaced ? 'You’re on the list.' : '');
});

for (const cancelled of [true, false]) test(`wallet recovery continues silently after ${cancelled ? 'cancellation' : 'a malformed return'}`, async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  if (cancelled) checkout('cs_earlier', false);
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_earlier');
  const pending = deferred<ReconcileProfileStateResponse | null>();
  const onStatus = t.mock.fn();
  const onCompleted = t.mock.fn();
  const initial = options({ onStatus, onCompleted });
  initial.auth = { ...initial.auth, reconcileProfile: () => pending.promise };
  const { result } = mount(initial);
  await act(async () => undefined);
  await act(async () => {
    const query = cancelled ? 'cancel&session_id=cs_other' : 'success&session_id=bad';
    dom.window.history.replaceState(null, '', '/?stripe_checkout=' + query);
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  const notice = onStatus.mock.calls.at(-1)?.arguments[0];
  if (cancelled) assert.equal(notice, null);
  else assert.match(notice, /unable to verify/i);
  const noticeCount = onStatus.mock.callCount();
  presentSessionIds = ['cs_earlier'];
  await act(async () => { pending.resolve({ mergedStripeDeliveryOrders: 1 }); });
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_earlier` });
  assert.equal(result.current.profileRecoveryPending, false);
  assert.deepEqual(loadStripeCheckoutMarkers(), []);
  await act(async () => { t.mock.timers.tick(120_001); });
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.equal(onStatus.mock.callCount(), noticeCount);
});

function guestReturn(t: TestContext, presence: () => Response | Promise<Response>, history: () => DeliveryOrderSummary[] | Response) {
  const onCompleted = t.mock.fn();
  const initial = options({ connectedWallet: undefined, onCompleted });
  initial.auth = { ...initial.auth, sessionWallet: null, authenticated: false };
  const lookups: unknown[] = [];
  const orders = t.mock.fn(history);
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    const path = String(input);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') {
      lookups.push(JSON.parse(String(init?.body)));
      return presence();
    }
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    const page = orders();
    return page instanceof Response ? page : Response.json({ orders: page, nextCursor: null });
  });
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_guest');
  return { initial, onCompleted, lookups, orders };
}

test('an invalid return leaves a markerless guest order polling without replacing the warning on fulfillment', async t => {
  const { tick, flushQueries } = guestPollingClock(t);
  const onStatus = t.mock.fn();
  let fulfilled = false;
  const { initial, onCompleted, lookups } = guestReturn(t,
    () => Response.json({ stripeSessionIds: fulfilled ? ['cs_guest'] : [], deliveries: [] }),
    () => fulfilled ? [shipment('cs_guest')] : []);
  const { result } = mount({ ...initial, onStatus }, true);
  await flushQueries();
  assert.equal(result.current.anonymousHistory.visible, true);
  await act(async () => {
    dom.window.history.replaceState(null, '', '/?stripe_checkout=success');
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  assert.match(onStatus.mock.calls.at(-1)?.arguments[0], /unable to verify/i);
  const noticeCount = onStatus.mock.callCount();
  assert.equal(result.current.anonymousHistory.visible, true);
  fulfilled = true;
  await tick(3_000);
  await flushQueries();
  assert.equal(lookups.length, 2);
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
  await tick(120_001);
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.equal(onStatus.mock.callCount(), noticeCount);
});

test('a markerless return keeps polling an earlier guest checkout after its completion write fails', async t => {
  const { tick, flushQueries } = guestPollingClock(t);
  checkout('cs_guest', false);
  const earlier = shipment('cs_guest');
  const later = { ...shipment('cs_next'), deliveryId: 2 };
  const ready: DeliveryOrderSummary[] = [];
  const { initial, onCompleted, lookups } = guestReturn(t,
    () => Response.json({ stripeSessionIds: ready.map(order => order.stripeCheckoutSessionId), deliveries: [] }),
    () => ready);
  const write = t.mock.method(dom.window.Storage.prototype, 'setItem', () => {
    throw new dom.window.DOMException('Storage full', 'QuotaExceededError');
  }, { times: 1 });
  const { result } = mount(initial);
  await flushQueries();
  assert.match(write.mock.calls[0].arguments[1] ?? '', /"status":"completed"/);
  assert.equal(onCompleted.mock.callCount(), 0);

  ready.push(later);
  await act(async () => {
    dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_next');
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  await flushQueries();
  assert.deepEqual(result.current.anonymousHistory.orders, [later]);
  assert.equal(onCompleted.mock.callCount(), 1);
  ready.push(earlier);
  await tick(3_000);
  await flushQueries();
  assert.deepEqual(lookups.at(-1), { scope: 'anonymous', stripeSessionIds: ['cs_guest', 'cs_next'], deliveries: [] });
  assert.deepEqual(result.current.anonymousHistory.orders, [later, earlier]);
  assert.equal(onCompleted.mock.callCount(), 1);
});

test('an unsigned connected wallet can verify the active guest return without displaying guest history', async t => {
  checkout('cs_previous');
  checkout('cs_guest', false);
  const { initial, onCompleted, lookups, orders } = guestReturn(t,
    () => Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }), () => [shipment('cs_guest')]);
  const connected = { ...initial, connectedWallet: WALLET };
  const { result, rerender } = mount({ ...connected, auth: { ...connected.auth, loading: true, sessionResolution: 'resolving' } }, true);
  await act(async () => undefined);
  assert.deepEqual(lookups, []);
  rerender(connected);
  await waitFor(() => assert.equal(onCompleted.mock.callCount(), 1));
  assert.deepEqual(lookups, [{ scope: 'anonymous', stripeSessionIds: ['cs_guest'], deliveries: [] }]);
  assert.equal(orders.mock.callCount(), 0);
  assert.equal(result.current.anonymousHistory.visible, false);
  assert.equal(result.current.dataOwner, WALLET);

  rerender(initial);
  await waitFor(() => assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]));
  assert.equal(result.current.anonymousHistory.visible, true);
  assert.equal(onCompleted.mock.callCount(), 1);
});

for (const previous of [false, true]) test(`empty history keeps a guest return unverified with ${previous ? 'only a previous match' : 'no matches'}`, async t => {
  if (previous) checkout('cs_previous');
  const { initial, onCompleted, lookups } = guestReturn(t,
    () => Response.json({ stripeSessionIds: previous ? ['cs_previous'] : [], deliveries: [] }), () => []);
  const { result } = mount(initial);
  await waitFor(() => assert.ok(result.current.anonymousHistory.updatedAt));
  assert.deepEqual(lookups, [{ scope: 'anonymous', stripeSessionIds: previous ? ['cs_guest', 'cs_previous'] : ['cs_guest'], deliveries: [] }]);
  assert.equal(result.current.anonymousHistory.waitingForFulfillment, false);
  assert.equal(onCompleted.mock.callCount(), 0);
});

test('guest history can recover a new order while presence lookups keep failing', async t => {
  const { tick, flushQueries } = guestPollingClock(t);
  t.mock.method(console, 'error', () => undefined);
  let fulfilled = false;
  const { initial, onCompleted, lookups, orders } = guestReturn(t,
    unavailableGuestResponse,
    () => fulfilled ? [shipment('cs_guest')] : []);
  const { result } = mount(initial);
  await flushQueries();
  assert.equal(orders.mock.callCount(), 1);
  assert.deepEqual(result.current.anonymousHistory.orders, []);
  fulfilled = true;
  await tick(3_000);
  await flushQueries();
  assert.equal(lookups.length, 2);
  assert.equal(orders.mock.callCount(), 2);
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
  assert.equal(onCompleted.mock.callCount(), 0);
});

test('a guest return can verify without a local marker and does not announce again after wallet recovery', async t => {
  const onCompleted = t.mock.fn();
  const initial = options({ onCompleted });
  const guest = { ...initial, connectedWallet: undefined, auth: { ...initial.auth, authenticated: false, sessionWallet: null } };
  const scopes: string[] = [];
  const history = deferred<Response>();
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    const path = String(input);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.stripeSessionIds, ['cs_guest']);
      scopes.push(body.scope);
      return Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] });
    }
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    return history.promise;
  });
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_guest');
  const { result, rerender } = mount(guest, true);
  await waitFor(() => assert.equal(onCompleted.mock.callCount(), 1));
  assert.equal(result.current.anonymousHistory.visible, true);
  assert.equal(result.current.anonymousHistory.initialLoading, true);
  await act(async () => { history.resolve(Response.json({ orders: [shipment('cs_unrelated')], nextCursor: null })); });
  rerender({ ...guest, auth: { ...guest.auth, authSubject: 'other-buyer' } });
  assert.equal(result.current.anonymousHistory.visible, false);
  assert.deepEqual(scopes, ['anonymous']);
  rerender(initial);
  await waitFor(() => assert.equal(result.current.recoveredProfile?.owner, WALLET));
  assert.deepEqual(scopes, ['anonymous', 'wallet']);
  assert.equal(onCompleted.mock.callCount(), 1);
});

for (const scope of ['wallet', 'anonymous']) test(`revisiting a ${scope} checkout requires fresh confirmation`, async t => {
  const onCompleted = t.mock.fn();
  const initial = options({ onCompleted });
  if (scope === 'anonymous') {
    initial.connectedWallet = undefined;
    initial.auth = { ...initial.auth, authenticated: false, sessionWallet: null };
  }
  let found = true;
  let lookups = 0;
  mockMethod(t, globalThis, 'fetch', async input => {
    const path = String(input);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') {
      lookups++;
      return Response.json({ stripeSessionIds: found ? ['cs_revisit'] : [], deliveries: [] });
    }
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    return Response.json({ orders: [], nextCursor: null });
  });
  const url = '/?stripe_checkout=success&session_id=cs_revisit';
  dom.window.history.replaceState(null, '', url);
  mount(initial);
  await waitFor(() => assert.equal(onCompleted.mock.callCount(), 1));
  const previous = lookups;
  found = false;
  await act(async () => {
    dom.window.history.replaceState(null, '', url);
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  await waitFor(() => assert.ok(lookups > previous));
  assert.equal(onCompleted.mock.callCount(), 1);
});

test('completing a saved marker keeps the original wallet lookup on history navigation', async t => {
  checkout('cs_return', false);
  presentSessionIds = ['cs_return'];
  const requests = t.mock.method(globalThis, 'fetch');
  const onCompleted = t.mock.fn();
  const { result } = mount(options({ onCompleted }));
  await act(async () => {
    dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_return');
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  assert.equal(requests.mock.calls.filter(call => call.arguments[0] === '/api/profile/shipment-presence').length, 1);
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.equal(result.current.recoveredProfile?.owner, WALLET);
});

test('a confirmed wallet return without a marker refreshes inventory while older orders are pending', async t => {
  checkout('cs_previous');
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_return');
  presentSessionIds = ['cs_return'];
  const onCompleted = t.mock.fn();
  const { result } = mount(options({ onCompleted }));
  await waitFor(() => assert.equal(onCompleted.mock.callCount(), 1));
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_return` });
  assert.deepEqual(loadStripeCheckoutMarkers().map(marker => marker.sessionId), ['cs_previous']);
});

test('an unverified return without a marker stays with its buyer when the account changes', async t => {
  const onCompleted = t.mock.fn();
  const initial = options({ onCompleted });
  const pending = deferred<Response>();
  const requests: string[] = [];
  mockMethod(t, globalThis, 'fetch', async input => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    requests.push(String(input));
    return pending.promise;
  });
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_first_buyer');
  const { result, rerender } = mount(initial);
  await act(async () => undefined);
  assert.deepEqual(requests, ['/api/profile/shipment-presence']);
  rerender({ ...initial, connectedWallet: undefined, auth: { ...initial.auth,
    authSubject: 'other-buyer', sessionWallet: null, authenticated: false } });
  await act(async () => { pending.resolve(Response.json({ stripeSessionIds: ['cs_first_buyer'], deliveries: [] })); });
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.equal(result.current.profileRecoveryPending, false);
  assert.equal(result.current.anonymousHistory.visible, false);
  assert.equal(requests.length, 1);
});

test('StrictMode consumes checkout parameters once and waits for the matching auth subject', async (t) => {
  checkout('cs_return', false);
  dom.window.history.replaceState({ retained: true }, '', '/drop?keep=1&stripe_checkout=success&session_id=cs_return#inventory');
  const replace = t.mock.method(dom.window.history, 'replaceState');
  const completed = t.mock.fn();
  const initial = options({ onCompleted: completed });
  initial.auth = { ...initial.auth, authSubject: null, sessionWallet: null, authenticated: false, loading: true, sessionResolution: 'resolving' };
  const { result, rerender } = mount(initial, true);

  assert.equal(replace.mock.callCount(), 1);
  assert.equal(dom.window.location.href, 'https://mons.shop/drop?keep=1#inventory');
  assert.deepEqual(dom.window.history.state, { retained: true });
  assert.equal(loadStripeCheckoutMarkers()[0].status, 'started');
  assert.equal(completed.mock.callCount(), 0);

  rerender({ ...initial, auth: { ...initial.auth, authSubject: 'another-subject' } });
  assert.equal(loadStripeCheckoutMarkers()[0].status, 'started');
  rerender({ ...initial, auth: { ...initial.auth, authSubject: SUBJECT } });
  await waitFor(() => assert.equal(loadStripeCheckoutMarkers()[0].status, 'completed'));
  assert.equal(result.current.profileRecoveryPending, true);
  assert.equal(replace.mock.callCount(), 1);
});

test('an unmatched buyer gets neutral deadline guidance without checking or taking over the saved return', async t => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  checkout('cs_original', false);
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_original');
  const onCompleted = t.mock.fn();
  const onStatus = t.mock.fn();
  const requests = t.mock.method(globalThis, 'fetch');
  const initial = options({ onCompleted, onStatus });
  const other = { ...initial, auth: { ...initial.auth, authSubject: 'another-subject' } };
  const { rerender } = mount(other, true);
  await act(async () => { t.mock.timers.tick(119_999); });
  assert.equal(onStatus.mock.callCount(), 0);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(requests.mock.callCount(), 0);
  assert.equal(onStatus.mock.callCount(), 1);
  assert.match(onStatus.mock.calls[0].arguments[0], /check your email/i);
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.equal(loadStripeCheckoutMarkers()[0].status, 'started');

  presentSessionIds = ['cs_original'];
  rerender(initial);
  await act(async () => undefined);
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.deepEqual(loadStripeCheckoutMarkers(), []);
});

test('a home return waits for its buyer across navigation to DMX and leaves the DMX return intact', async t => {
  checkout('cs_home', false);
  checkout('cs_live_dmx', false);
  const dmxReturn = '/divination_machina_x?stripe_checkout=success&session_id=cs_live_dmx&dmx_checkout=other';
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_home');
  const completed = t.mock.fn();
  const initial = options({ onCompleted: completed });
  initial.auth = { ...initial.auth, sessionWallet: null, authenticated: false, loading: true, sessionResolution: 'resolving' };
  const { rerender } = mount({ ...initial, auth: { ...initial.auth, authSubject: 'another-subject' } }, true);
  assert.equal(window.location.search, '');
  dom.window.history.replaceState(null, '', dmxReturn);
  const statuses = () => Object.fromEntries(loadStripeCheckoutMarkers().map(marker => [marker.sessionId, marker.status]));
  assert.deepEqual(statuses(), { cs_home: 'started', cs_live_dmx: 'started' });
  assert.equal(window.location.href, `https://mons.shop${dmxReturn}`);
  rerender(initial);
  await waitFor(() => assert.deepEqual(statuses(), { cs_home: 'completed', cs_live_dmx: 'started' }));
  assert.equal(window.location.href, `https://mons.shop${dmxReturn}`);
  assert.equal(completed.mock.callCount(), 0);

  dom.window.history.replaceState(null, '', '/');
  rerender(initial);
  assert.equal(completed.mock.callCount(), 0);
});

test('a direct DMX return stays with the DMX checkout flow', () => {
  const path = '/divination_machina_x_testnet?stripe_checkout=success&session_id=cs_test_dmx';
  dom.window.history.replaceState(null, '', path);
  const completed = mock.fn();
  mount(options({ onCompleted: completed }), true);
  assert.equal(window.location.href, `https://mons.shop${path}`);
  assert.equal(completed.mock.callCount(), 0);
});

test('successive history returns persist recovery markers without confirming payment or consuming DMX', async t => {
  checkout('cs_first', false);
  checkout('cs_second', false);
  const writes = t.mock.method(dom.window.Storage.prototype, 'setItem');
  const onCompleted = t.mock.fn();
  const initial = options({ onCompleted });
  const { rerender } = mount({ ...initial, auth: { ...initial.auth, authSubject: null,
    authenticated: false, loading: true, sessionWallet: null, sessionResolution: 'resolving' } }, true);
  const visit = async (url: string) => {
    await act(async () => {
      dom.window.history.replaceState({ retained: true }, '', url);
      dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    });
  };
  const statuses = () => Object.fromEntries(loadStripeCheckoutMarkers().map(marker => [marker.sessionId, marker.status]));
  await visit('/?stripe_checkout=success&session_id=cs_first');
  assert.equal(dom.window.location.search, '');
  const dmxReturn = '/divination_machina_x?stripe_checkout=success&session_id=cs_live_dmx&dmx_checkout=other';
  await visit(dmxReturn);
  assert.equal(dom.window.location.href, `https://mons.shop${dmxReturn}`);
  await visit('/drop?stripe_checkout=cancel&session_id=cs_second&keep=1');
  assert.equal(dom.window.location.search, '?keep=1');
  assert.equal(onCompleted.mock.callCount(), 0);
  await visit('/drop?stripe_checkout=success&session_id=cs_second&keep=1#inventory');
  assert.deepEqual(statuses(), { cs_first: 'started', cs_second: 'started' });
  assert.equal(dom.window.location.href, 'https://mons.shop/drop?keep=1#inventory');
  assert.deepEqual(dom.window.history.state, { retained: true });
  rerender(initial);
  assert.deepEqual(statuses(), { cs_first: 'completed', cs_second: 'completed' });
  const markerWrites = () => writes.mock.calls.filter(call => call.arguments[1].includes('cs_first')).length;
  const writeCount = markerWrites();
  await visit('/drop?keep=1#inventory');
  rerender({ ...initial, onCompleted: message => onCompleted(message) });
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.equal(markerWrites(), writeCount);
});

test('optimistic supply survives resolved-marker cleanup until authoritative stats catch up', async (t) => {
  rememberStripeCheckoutStarted({
    sessionId: 'cs_return', authSubject: SUBJECT, dropId: DROP,
    quantity: 2, remainingBeforeCheckout: 90, variantKey: 'M', variantRemainingBeforeCheckout: 8,
  });
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_return');
  const refetchStats = t.mock.fn(async () => undefined);
  const refreshProfileState = t.mock.fn(async () => true);
  const initial = options({ refetchStats });
  initial.auth = { ...initial.auth, refreshProfileState };
  presentSessionIds = ['cs_return'];
  const { result, rerender } = mount(initial);

  await waitFor(() => assert.equal(loadStripeCheckoutMarkers().length, 0));
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_return` });
  assert.equal(result.current.optimisticMintProgress?.quantity, 2);
  assert.equal(result.current.optimisticMintProgress?.remainingBeforeCheckout, 90);
  assert.equal(result.current.optimisticMintProgress?.variantRemainingBeforeCheckout, 8);
  assert.equal(refetchStats.mock.callCount(), 1);
  assert.equal(refreshProfileState.mock.callCount(), 1);

  rerender({ ...initial, mintStats: { minted: 12, total: 100, remaining: 88, mintSelectionAvailability: { M: 7 } } });
  assert.ok(result.current.optimisticMintProgress);
  rerender({ ...initial, mintStats: { minted: 12, total: 100, remaining: 88, mintSelectionAvailability: { M: 6 } } });
  assert.equal(result.current.optimisticMintProgress, null);
});

test('exact session lookups publish separate inventory targets and preserve unresolved markers', async () => {
  checkout('cs_first');
  checkout('cs_second');
  const pending = deferred<ReconcileProfileStateResponse | null>();
  const initial = options();
  initial.auth = { ...initial.auth, reconcileProfile: () => pending.promise };
  presentSessionIds = ['cs_first'];
  const { result } = mount(initial);

  await waitFor(() => assert.deepEqual(loadStripeCheckoutMarkers().map((marker) => marker.sessionId), ['cs_second']));
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_first` });
  assert.equal(result.current.profileRecoveryPending, true);
  presentSessionIds = ['cs_first', 'cs_second'];
  await act(async () => { pending.resolve({ mergedStripeDeliveryOrders: 1 }); });
  await waitFor(() => assert.equal(loadStripeCheckoutMarkers().length, 0));
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_second` });
  assert.equal(result.current.profileRecoveryPending, false);
});

test('wallet changes cancel stale reconciliation and prevent retrying the previous owner', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  checkout('cs_old');
  const pending = deferred<ReconcileProfileStateResponse | null>();
  const reconcile = t.mock.fn(() => pending.promise);
  const initial = options();
  initial.auth = { ...initial.auth, reconcileProfile: reconcile };
  const { result, rerender } = mount(initial);
  await act(async () => undefined);
  assert.equal(reconcile.mock.callCount(), 1);

  rerender({
    ...initial,
    connectedWallet: 'wallet-b',
    auth: { ...initial.auth, authSubject: 'subject-b', sessionWallet: 'wallet-b' },
  });
  await act(async () => { pending.resolve({ mergedStripeDeliveryOrders: 1 }); });
  await act(async () => { t.mock.timers.tick(20_000); });
  assert.equal(result.current.dataOwner, 'wallet-b');
  assert.equal(result.current.recoveredProfile, null);
  assert.equal(reconcile.mock.callCount(), 1);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
});

test('unmount cancels scheduled reconciliation retries', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  checkout('cs_pending');
  const reconcile = t.mock.fn(async () => ({ mergedStripeDeliveryOrders: 0 }));
  const initial = options();
  initial.auth = { ...initial.auth, reconcileProfile: reconcile };
  const { unmount } = mount(initial);
  await act(async () => undefined);
  assert.equal(reconcile.mock.callCount(), 1);
  unmount();
  await act(async () => { t.mock.timers.tick(20_000); });
  assert.equal(reconcile.mock.callCount(), 1);
});

test('presence failures keep checkout markers unresolved and retry without assuming absence', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(console, 'warn', () => undefined);
  checkout('cs_unknown');
  let presenceCalls = 0;
  mockMethod(t, globalThis, 'fetch', async (input) => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    assert.equal(String(input), '/api/profile/shipment-presence');
    presenceCalls += 1;
    return presenceCalls === 1
      ? Response.json({ error: { code: 'unavailable', message: 'Temporary presence failure.' } }, { status: 503 })
      : Response.json({ stripeSessionIds: ['cs_unknown'], deliveries: [] });
  });
  const reconcile = t.mock.fn(async () => ({ mergedStripeDeliveryOrders: 0 }));
  const initial = options();
  initial.auth = { ...initial.auth, reconcileProfile: reconcile };
  const { result } = mount(initial);
  await act(async () => undefined);
  assert.equal(presenceCalls, 1);
  assert.equal(reconcile.mock.callCount(), 0);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
  assert.equal(result.current.recoveredProfile, null);
  assert.equal(result.current.profileRecoveryPending, true);
  await act(async () => { t.mock.timers.tick(3_000); });
  assert.equal(presenceCalls, 2);
  assert.equal(loadStripeCheckoutMarkers().length, 0);
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_unknown` });
});

test('late presence from a previous wallet cannot clear markers for the current wallet', async (t) => {
  checkout('cs_old_owner');
  const pending = deferred<Response>();
  let presenceCalls = 0;
  mockMethod(t, globalThis, 'fetch', async (input) => {
    if (String(input) === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    assert.equal(String(input), '/api/profile/shipment-presence');
    presenceCalls += 1;
    return presenceCalls === 1 ? pending.promise : Response.json({ stripeSessionIds: [], deliveries: [] });
  });
  const initial = options();
  const { result, rerender } = mount(initial);
  await act(async () => undefined);
  assert.equal(presenceCalls, 1);
  rerender({ ...initial, connectedWallet: 'wallet-b', auth: { ...initial.auth, sessionWallet: 'wallet-b' } });
  await act(async () => { pending.resolve(Response.json({ stripeSessionIds: ['cs_old_owner'], deliveries: [] })); });
  assert.equal(presenceCalls, 3);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
  assert.equal(result.current.recoveredProfile, null);
  assert.equal(result.current.dataOwner, 'wallet-b');
});

test('a changed server wallet cannot retire checkout markers for the expected wallet', async (t) => {
  t.mock.method(console, 'warn', () => undefined);
  t.mock.method(console, 'error', () => undefined);
  checkout('cs_rebound');
  let presenceCalls = 0;
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    if (String(input) === '/api/auth/anonymous/session' || String(input) === '/api/auth/anonymous/refresh') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    assert.equal(String(input), '/api/profile/shipment-presence');
    assert.deepEqual(JSON.parse(String(init?.body)), {
      scope: 'wallet', expectedWallet: WALLET, stripeSessionIds: ['cs_rebound'], deliveries: [],
    });
    presenceCalls += 1;
    return Response.json({ error: { code: 'unauthenticated', message: 'Wallet session changed. Sign in again.' } }, { status: 401 });
  });
  const reconcile = t.mock.fn(async () => ({ mergedStripeDeliveryOrders: 0 }));
  const refresh = t.mock.fn(async () => true);
  const initial = options();
  initial.auth = { ...initial.auth, reconcileProfile: reconcile, refreshProfileState: refresh };
  const { result, rerender } = mount(initial);
  await act(async () => undefined);
  assert.ok(presenceCalls >= 1);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
  assert.equal(result.current.recoveredProfile, null);
  assert.equal(reconcile.mock.callCount(), 0);
  assert.equal(refresh.mock.callCount(), 0);
  const initialCalls = presenceCalls;
  rerender({ ...initial, auth: { ...initial.auth, shipmentsRevision: 1 } });
  await act(async () => undefined);
  assert.ok(presenceCalls > initialCalls);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
  assert.equal(result.current.recoveredProfile, null);
});

test('a later successful profile refresh checks presence after the recovery window closes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  checkout('cs_late', false);
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_late');
  const onCompleted = t.mock.fn();
  const onStatus = t.mock.fn();
  const reconcile = t.mock.fn(async () => ({ mergedStripeDeliveryOrders: 0 }));
  const initial = options({ onCompleted, onStatus });
  initial.auth = { ...initial.auth, reconcileProfile: reconcile };
  const { result, rerender } = mount(initial);
  await act(async () => undefined);
  assert.equal(result.current.profileRecoveryPending, true);
  await act(async () => { t.mock.timers.tick(120_001); });
  assert.equal(result.current.profileRecoveryPending, false);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
  assert.equal(onCompleted.mock.callCount(), 0);
  assert.match(onStatus.mock.calls.at(-1)?.arguments[0], /still pending/i);
  const reconciliationCount = reconcile.mock.callCount();

  presentSessionIds = ['cs_late'];
  rerender({ ...initial, auth: { ...initial.auth, shipmentsRevision: 1 } });
  await act(async () => undefined);
  assert.equal(loadStripeCheckoutMarkers().length, 0);
  assert.deepEqual(result.current.recoveredProfile, { owner: WALLET, key: `${SUBJECT}:cs_late` });
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.equal(reconcile.mock.callCount(), reconciliationCount);
});

test('anonymous recovery stops polling for a present session outside the first history page', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  checkout('cs_older');
  let historyCalls = 0;
  let presenceCalls = 0;
  const nextCursor = { version: 1, owner: SUBJECT, sortAtMs: 1_700_000_000_000, documentPath: 'drops/test-drop/deliveryOrders/50' };
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    const path = String(input);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') {
      presenceCalls += 1;
      assert.deepEqual(JSON.parse(String(init?.body)), { scope: 'anonymous', stripeSessionIds: ['cs_older'], deliveries: [] });
      return Response.json({ stripeSessionIds: ['cs_older'], deliveries: [] });
    }
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    historyCalls += 1;
    return Response.json({ orders: [shipment('cs_newer')], nextCursor });
  });
  const initial = options({ connectedWallet: undefined });
  initial.auth = { ...initial.auth, sessionWallet: null, authenticated: false };
  const { result } = mount(initial);
  await act(async () => undefined);
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(historyCalls, 1);
  await act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_newer')]);
  assert.deepEqual(result.current.anonymousHistory.nextCursor, nextCursor);
  assert.ok(result.current.anonymousHistory.updatedAt > 0);
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(historyCalls, 1);
  assert.equal(presenceCalls, 1);
  assert.equal(loadStripeCheckoutMarkers().length, 1);
});

test('anonymous recovery loads its history snapshot after presence confirms fulfillment', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  checkout('cs_just_fulfilled');
  const presence = deferred<Response>();
  let historyCalls = 0;
  let fulfilled = false;
  mockMethod(t, globalThis, 'fetch', async (input) => {
    const path = String(input);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') return presence.promise;
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    historyCalls += 1;
    return Response.json({ orders: fulfilled ? [shipment('cs_just_fulfilled')] : [], nextCursor: null });
  });
  const initial = options({ connectedWallet: undefined });
  initial.auth = { ...initial.auth, sessionWallet: null, authenticated: false };
  const { result } = mount(initial);
  await act(async () => undefined);
  assert.equal(historyCalls, 0);
  await act(async () => {
    fulfilled = true;
    presence.resolve(Response.json({ stripeSessionIds: ['cs_just_fulfilled'], deliveries: [] }));
  });
  await act(async () => { t.mock.timers.tick(1); });
  assert.equal(historyCalls, 1);
  await act(async () => { t.mock.timers.tick(1); });
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_just_fulfilled')]);
  assert.equal(result.current.anonymousHistory.waitingForFulfillment, false);
  await act(async () => { t.mock.timers.tick(30_000); });
  assert.equal(historyCalls, 1);
});

test('anonymous fallback waits for auth resolution and hides when a wallet connects', async (t) => {
  checkout('cs_anonymous');
  const historyResponse = deferred<Response>();
  const requests: string[] = [];
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    const path = String(input);
    requests.push(path);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject: SUBJECT, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') {
      assert.deepEqual(JSON.parse(String(init?.body)), { scope: 'anonymous', stripeSessionIds: ['cs_anonymous'], deliveries: [] });
      return Response.json({ stripeSessionIds: ['cs_anonymous'], deliveries: [] });
    }
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    assert.deepEqual(JSON.parse(String(init?.body)), { shipmentsPage: { limit: 50 } });
    return historyResponse.promise;
  });
  const initial = options({ connectedWallet: undefined });
  initial.auth = { ...initial.auth, sessionWallet: null, authenticated: false, loading: true, sessionResolution: 'resolving' };
  const { result, rerender } = mount(initial);
  assert.equal(requests.length, 0);
  assert.equal(result.current.anonymousHistory.visible, false);
  assert.equal(result.current.profileRecoveryPending, true);

  const settled = { ...initial, auth: { ...initial.auth, loading: false, sessionResolution: 'settled' as const } };
  rerender(settled);
  await waitFor(() => assert.ok(requests.includes('/api/profile/anonymous-stripe-delivery-history')));
  assert.equal(result.current.anonymousHistory.visible, true);
  assert.equal(result.current.anonymousHistory.initialLoading, true);
  assert.equal(result.current.anonymousHistory.waitingForFulfillment, true);
  await act(async () => { historyResponse.resolve(Response.json({ orders: [shipment('cs_anonymous')], nextCursor: null })); });
  await waitFor(() => assert.equal(result.current.anonymousHistory.orders.length, 1));
  assert.equal(result.current.anonymousHistory.initialLoading, false);
  assert.equal(result.current.anonymousHistory.waitingForFulfillment, false);

  rerender({ ...settled, connectedWallet: WALLET });
  assert.equal(result.current.dataOwner, WALLET);
  assert.equal(result.current.anonymousHistory.visible, false);
});

test('cached guest history stays hidden while a returning buyer is being validated', async t => {
  const { initial, lookups, orders } = guestReturn(t,
    () => Response.json({ stripeSessionIds: [], deliveries: [] }), () => [shipment('cs_previous')]);
  const { result, rerender } = mount(initial);
  await waitFor(() => assert.equal(result.current.anonymousHistory.orders.length, 1));
  const other = { ...initial, auth: { ...initial.auth, authSubject: 'other-buyer' } };
  rerender(other);
  assert.equal(result.current.anonymousHistory.visible, false);
  rerender({ ...initial, auth: { ...initial.auth, sessionResolution: 'resolving' } });
  await act(async () => undefined);
  assert.equal(result.current.anonymousHistory.visible, false);
  assert.equal(lookups.length, 1);
  assert.equal(orders.mock.callCount(), 1);
  rerender(other);
  assert.deepEqual(result.current.anonymousHistory.orders, []);
});

function guestPollingClock(t: TestContext) {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: Date.now() });
  t.after(() => { focusManager.setFocused(undefined); onlineManager.setOnline(true); });
  const tick = (ms: number) => act(async () => { t.mock.timers.tick(ms); });
  const flushQueries = async () => {
    await act(async () => undefined);
    await tick(1);
    await tick(1);
    await tick(1);
  };
  const resumeAgain = async () => {
    await tick(30_000);
    await act(async () => {
      focusManager.setFocused(false);
      focusManager.setFocused(true);
      onlineManager.setOnline(false);
      onlineManager.setOnline(true);
    });
  };
  const focus = (visible: boolean) => act(async () => { focusManager.setFocused(visible); });
  const online = (connected: boolean) => act(async () => { onlineManager.setOnline(connected); });
  return { tick, flushQueries, resumeAgain, focus, online };
}

function unavailableGuestResponse() {
  return Response.json({ error: { code: 'unavailable', message: 'Temporary failure' } }, { status: 503 });
}

for (const interruption of ['buyer revalidation', 'an unsigned wallet connection']) {
  test(`guest history survives ${interruption} and failed refreshes after five minutes`, async t => {
    const { tick, flushQueries } = guestPollingClock(t);
    t.mock.method(console, 'error', () => undefined);
    checkout('cs_guest', false);
    const order = shipment('cs_guest');
    let available = true;
    const { initial, orders, onCompleted } = guestReturn(t,
      () => Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }),
      () => available ? [order] : unavailableGuestResponse());
    const { result, rerender } = renderHook(useStripeCheckoutRecovery, {
      initialProps: initial, wrapper: queryHarness(new QueryClient()).wrapper,
    });
    await flushQueries();
    const first = result.current.anonymousHistory;
    assert.deepEqual(first.orders, [order]);
    await tick(305_000);
    available = false;
    rerender(interruption === 'buyer revalidation'
      ? { ...initial, auth: { ...initial.auth, sessionResolution: 'resolving' } }
      : { ...initial, connectedWallet: WALLET });
    await flushQueries();
    assert.equal(result.current.anonymousHistory.visible, false);
    rerender(initial);
    await flushQueries();
    await tick(1_000);
    await flushQueries();
    assert.equal(orders.mock.callCount(), 3);
    assert.equal(onCompleted.mock.callCount(), 1);
    assert.equal(result.current.anonymousHistory.error?.message, 'Temporary failure');
    assert.equal(result.current.anonymousHistory.visible, true);
    assert.deepEqual(result.current.anonymousHistory.orders, [order]);
    assert.equal(result.current.anonymousHistory.updatedAt, first.updatedAt);
    rerender({ ...initial, auth: { ...initial.auth, authSubject: 'other-buyer' } });
    assert.deepEqual(result.current.anonymousHistory.orders, []);
  });
}

for (const recovered of [true, false]) {
  test(`an expired guest marker automatically retries a history 503 once (recovered=${recovered})`, async t => {
    const { tick, flushQueries, resumeAgain } = guestPollingClock(t);
    t.mock.method(console, 'error', () => undefined);
    checkout('cs_guest');
    await tick(121_000);
    let available = false;
    const { initial, onCompleted, lookups, orders } = guestReturn(t,
      () => Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }),
      () => available ? [shipment('cs_guest')] : unavailableGuestResponse());
    dom.window.history.replaceState(null, '', '/');
    const { result } = mount(initial);
    await flushQueries();
    assert.equal(orders.mock.callCount(), 1);
    available = recovered;
    await tick(30_000);
    await flushQueries();
    assert.equal(orders.mock.callCount(), 2);
    assert.equal(result.current.anonymousHistory.visible, recovered);
    assert.deepEqual(result.current.anonymousHistory.orders, recovered ? [shipment('cs_guest')] : []);
    await resumeAgain();
    await flushQueries();
    assert.equal(orders.mock.callCount(), 2);
    assert.equal(lookups.length, 1);
    assert.equal(onCompleted.mock.callCount(), 0);
  });
}

for (const hidden of [false, true]) {
  test(`a final guest presence 503 refreshes history once without announcing success (hidden=${hidden})`, async t => {
    const { tick, flushQueries, resumeAgain, focus } = guestPollingClock(t);
    t.mock.method(console, 'error', () => undefined);
    checkout('cs_guest', false);
    const deadline = Date.now() + 120_000;
    let fulfilled = false;
    const { initial, onCompleted, lookups, orders } = guestReturn(t,
      () => fulfilled ? unavailableGuestResponse() : Response.json({ stripeSessionIds: [], deliveries: [] }),
      () => fulfilled ? [shipment('cs_guest')] : []);
    const { result } = mount(initial);
    await flushQueries();
    await tick(111_000);
    await flushQueries();
    const earlier = lookups.length;
    assert.ok(earlier > 1);
    assert.equal(orders.mock.callCount(), 1);
    if (hidden) await focus(false);
    fulfilled = true;
    await tick(deadline - Date.now() + (hidden ? 10_000 : 0));
    if (hidden) await focus(true);
    await flushQueries();
    assert.equal(lookups.length, earlier + 1);
    assert.equal(orders.mock.callCount(), 2);
    assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
    assert.equal(result.current.anonymousHistory.visible, true);
    await resumeAgain();
    await flushQueries();
    assert.equal(lookups.length, earlier + 1);
    assert.equal(orders.mock.callCount(), 2);
    assert.equal(onCompleted.mock.callCount(), 0);
  });
}

for (const authDelay of [0, 30_000]) test(`guest recovery checks once at the original deadline (auth delay ${authDelay}ms)`, async t => {
  const { tick, flushQueries, resumeAgain } = guestPollingClock(t);
  const deadline = Date.now() + 120_000;
  const { initial, onCompleted, lookups, orders } = guestReturn(t,
    () => Response.json({ stripeSessionIds: Date.now() >= deadline ? ['cs_guest'] : [], deliveries: [] }),
    () => Date.now() >= deadline ? [shipment('cs_guest')] : []);
  if (authDelay) checkout('cs_guest', false);
  const { result, rerender } = mount(authDelay ? { ...initial, auth: {
    ...initial.auth, authSubject: null, loading: true, sessionResolution: 'resolving',
  } } : initial);
  if (authDelay) {
    await tick(authDelay);
    assert.equal(lookups.length, 0);
    rerender(initial);
  }
  await flushQueries();
  await tick(deadline - Date.now() - 1_000);
  await flushQueries();
  const earlier = lookups.length;
  assert.ok(earlier > 1);
  assert.equal(onCompleted.mock.callCount(), 0);

  await tick(deadline - Date.now());
  await tick(1);
  await flushQueries();
  assert.equal(lookups.length, earlier + 1);
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
  await resumeAgain();
  await flushQueries();
  assert.equal(lookups.length, earlier + 1);
  assert.equal(orders.mock.callCount(), 2);
  assert.equal(onCompleted.mock.callCount(), 1);
});

for (const steps of [['focus'], ['reconnect'], ['focus', 'reconnect'], ['reconnect', 'focus'], ['switch buyer', 'focus']]) {
  test(`guest verification when auth settles after the deadline (${steps.join(' then ')})`, async t => {
    const { tick, flushQueries, resumeAgain, focus, online } = guestPollingClock(t);
    checkout('cs_guest', false);
    const { initial, onCompleted, lookups, orders } = guestReturn(t,
      () => Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }), () => [shipment('cs_guest')]);
    const { result, rerender } = mount({ ...initial, auth: {
      ...initial.auth, authSubject: null, loading: true, sessionResolution: 'resolving',
    } });
    await act(async () => {
      focusManager.setFocused(!steps.includes('focus'));
      onlineManager.setOnline(!steps.includes('reconnect'));
    });
    await tick(125_000);
    rerender(initial);
    const expectChecks = async (count: number) => {
      await flushQueries();
      assert.equal(lookups.length, count);
      assert.equal(orders.mock.callCount(), count);
      assert.equal(onCompleted.mock.callCount(), count);
    };
    for (const step of steps) {
      await expectChecks(0);
      if (step === 'switch buyer') rerender({ ...initial, auth: { ...initial.auth, authSubject: 'other-buyer' } });
      else if (step === 'focus') await focus(true);
      else await online(true);
    }
    const expected = steps.includes('switch buyer') ? 0 : 1;
    await expectChecks(expected);
    assert.deepEqual(result.current.anonymousHistory.orders, expected ? [shipment('cs_guest')] : []);
    await resumeAgain();
    await expectChecks(expected);
  });
}

for (const pause of ['focus', 'online'] as const) {
  test(`guest polling resumes on the normal backoff after an empty lookup finishes ${pause === 'focus' ? 'in a hidden tab' : 'offline'}`, async t => {
    const { tick, flushQueries, [pause]: setReady } = guestPollingClock(t);
    const pending = deferred<Response>();
    let fulfilled = false;
    const { initial, onCompleted, lookups } = guestReturn(t,
      () => fulfilled ? Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }) : pending.promise,
      () => fulfilled ? [shipment('cs_guest')] : []);
    const { result } = mount(initial);
    await flushQueries();
    assert.equal(lookups.length, 1);
    await setReady(false);
    await act(async () => { pending.resolve(Response.json({ stripeSessionIds: [], deliveries: [] })); });
    await flushQueries();
    await tick(500);
    await setReady(true);
    await flushQueries();
    assert.equal(lookups.length, 1);
    assert.equal(onCompleted.mock.callCount(), 0);
    fulfilled = true;
    await tick(3_000);
    await flushQueries();
    assert.equal(lookups.length, 2);
    assert.equal(onCompleted.mock.callCount(), 1);
    assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
  });
}

for (const resume of ['focus', 'reconnect', 'reconnect while hidden', 'still pending'] as const) {
  test(`a guest return gets one missed check after the polling deadline (${resume})`, async t => {
    const { tick, flushQueries, resumeAgain, focus, online } = guestPollingClock(t);
    if (resume === 'reconnect') checkout('cs_guest', false);
    let fulfilled = false;
    const { initial, onCompleted, lookups, orders } = guestReturn(t,
      () => Response.json({ stripeSessionIds: fulfilled ? ['cs_guest'] : [], deliveries: [] }),
      () => fulfilled ? [shipment('cs_guest')] : []);
    const onStatus = t.mock.fn();
    const { result } = mount({ ...initial, onStatus });
    await flushQueries();
    assert.equal(orders.mock.callCount(), 1);
    if (resume === 'reconnect while hidden') {
      await tick(2_900);
      await online(false);
      await tick(200);
    }
    await focus(false);
    await tick(130_000);
    assert.equal(lookups.length, 1);
    assert.match(onStatus.mock.calls.at(-1)?.arguments[0], /still pending/i);

    fulfilled = resume !== 'still pending';
    if (resume === 'reconnect while hidden') {
      await online(true);
      await flushQueries();
      assert.equal(lookups.length, 1);
      assert.equal(orders.mock.callCount(), 1);
    }
    if (resume === 'reconnect') await online(false);
    await focus(true);
    if (resume === 'reconnect') {
      assert.equal(lookups.length, 1);
      await online(true);
    }
    await flushQueries();
    assert.equal(lookups.length, 2);
    assert.equal(onCompleted.mock.callCount(), fulfilled ? 1 : 0);
    assert.equal(result.current.anonymousHistory.visible, fulfilled);
    assert.deepEqual(result.current.anonymousHistory.orders, fulfilled ? [shipment('cs_guest')] : []);
    if (fulfilled) assert.equal(onStatus.mock.calls.at(-1)?.arguments[0], null);

    await resumeAgain();
    assert.equal(lookups.length, 2);
    assert.equal(orders.mock.callCount(), fulfilled ? 2 : 1);
  });
}

test('an unchanged empty lookup finishing after expiry still gets one final guest check', async t => {
  const { tick, flushQueries, resumeAgain } = guestPollingClock(t);
  const delayed = deferred<Response>();
  const empty = () => Response.json({ stripeSessionIds: [], deliveries: [] });
  const { initial, onCompleted, lookups } = guestReturn(t, () => {
    if (lookups.length === 1) return empty();
    if (lookups.length === 2) return delayed.promise;
    return Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] });
  }, () => lookups.length > 2 ? [shipment('cs_guest')] : []);
  const { result } = mount(initial);
  await flushQueries();
  await tick(115_000);
  await flushQueries();
  await tick(7_000);
  assert.equal(lookups.length, 2);
  await act(async () => { delayed.resolve(empty()); });
  await flushQueries();
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
  await resumeAgain();
  assert.equal(lookups.length, 3);
});

for (const scenario of ['recovered', 'retry fails', 'reconnect before failure']) {
  test(`a guest lookup failing across the deadline gets exactly one reconnect check (${scenario})`, async t => {
    const recovered = scenario !== 'retry fails';
    const { tick, flushQueries, resumeAgain, focus, online } = guestPollingClock(t);
    t.mock.method(console, 'error', () => undefined);
    const pending = deferred<Response>();
    const { initial, onCompleted, lookups } = guestReturn(t, () => {
      if (lookups.length === 1) return Response.json({ stripeSessionIds: [], deliveries: [] });
      if (lookups.length === 2) return pending.promise;
      return recovered ? Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }) : unavailableGuestResponse();
    }, () => lookups.length > 2 && recovered ? [shipment('cs_guest')] : []);
    const { result } = mount(initial);
    await flushQueries();
    await focus(false);
    await tick(111_000);
    await focus(true);
    assert.equal(lookups.length, 2);
    await online(false);
    await tick(10_000);
    if (scenario === 'reconnect before failure') await online(true);
    await act(async () => { pending.resolve(unavailableGuestResponse()); });
    if (scenario !== 'reconnect before failure') {
      await tick(1);
      assert.equal(lookups.length, 2);
      await online(true);
    }
    await flushQueries();
    assert.equal(lookups.length, 3);
    assert.equal(onCompleted.mock.callCount(), recovered ? 1 : 0);
    assert.deepEqual(result.current.anonymousHistory.orders, recovered ? [shipment('cs_guest')] : []);
    await resumeAgain();
    assert.equal(lookups.length, 3);
  });
}

test('a late match in a hidden tab refreshes history that was read just before the match', async t => {
  const { tick, flushQueries, resumeAgain } = guestPollingClock(t);
  t.mock.method(console, 'error', () => undefined);
  const pending = deferred<Response>();
  let matched = false;
  let firstHistory = true;
  const { initial, lookups, orders, onCompleted } = guestReturn(t,
    () => lookups.length === 1 ? Response.json({ stripeSessionIds: [], deliveries: [] }) : pending.promise,
    () => {
      if (firstHistory) {
        firstHistory = false;
        return unavailableGuestResponse();
      }
      return matched ? [shipment('cs_guest')] : [];
    });
  const { result } = mount(initial);
  const focus = async (visible: boolean) => {
    await act(async () => { focusManager.setFocused(visible); });
    await flushQueries();
  };
  await flushQueries();
  await focus(false);
  await tick(125_000);
  await focus(true);
  assert.equal(orders.mock.callCount(), 2);
  assert.deepEqual(result.current.anonymousHistory.orders, []);
  await focus(false);
  matched = true;
  await act(async () => { pending.resolve(Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] })); });
  await flushQueries();
  assert.equal(orders.mock.callCount(), 2);
  await focus(true);
  assert.deepEqual(result.current.anonymousHistory.orders, [shipment('cs_guest')]);
  await resumeAgain();
  assert.equal(orders.mock.callCount(), 3);
  assert.equal(lookups.length, 2);
  assert.equal(onCompleted.mock.callCount(), 1);
});

for (const recovered of [true, false]) {
  test(`a verified guest return retries failed history once on focus (recovered=${recovered})`, async t => {
    const { tick, flushQueries, resumeAgain, focus } = guestPollingClock(t);
    t.mock.method(console, 'error', () => undefined);
    let available = false;
    const { initial, onCompleted, lookups, orders } = guestReturn(t,
      () => Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] }),
      () => {
        if (!available) throw new TypeError('fetch failed');
        return [shipment('cs_guest')];
      });
    const { result } = mount(initial);
    await flushQueries();
    assert.equal(onCompleted.mock.callCount(), 1);
    assert.ok(result.current.anonymousHistory.error);
    await focus(false);
    await tick(125_000);
    assert.equal(orders.mock.callCount(), 1);
    available = recovered;
    await focus(true);
    await flushQueries();
    assert.equal(orders.mock.callCount(), 2);
    assert.equal(result.current.anonymousHistory.visible, recovered);
    assert.deepEqual(result.current.anonymousHistory.orders, recovered ? [shipment('cs_guest')] : []);
    await resumeAgain();
    assert.equal(orders.mock.callCount(), 2);
    assert.equal(lookups.length, 1);
    assert.equal(onCompleted.mock.callCount(), 1);
  });
}

async function lateGuestMatch(t: TestContext) {
  const { tick, flushQueries, resumeAgain, focus } = guestPollingClock(t);
  t.mock.method(console, 'error', () => undefined);
  t.after(anonymousSessionTestHooks.resetValidation);
  let subject = SUBJECT;
  let matched = false;
  const first = shipment('cs_first');
  const older = { ...shipment('cs_older'), deliveryId: 2 };
  const returned = { ...shipment('cs_guest'), deliveryId: 3 };
  const nextCursor = { version: 1, owner: SUBJECT, sortAtMs: 1_700_000_000_000, documentPath: 'drops/test-drop/deliveryOrders/1' };
  const refresh = deferred<boolean>();
  const otherBuyer = deferred<Response>();
  const onCompleted = t.mock.fn();
  const lookup = t.mock.fn(async () => Response.json({
    stripeSessionIds: matched && subject === SUBJECT ? ['cs_guest'] : [], deliveries: [],
  }));
  const refreshStarted = t.mock.fn(() => refresh.promise);
  mockMethod(t, globalThis, 'fetch', async (input, init) => {
    const path = String(input);
    if (path === '/api/auth/anonymous/session') {
      return Response.json({ subject, refreshedAt: Date.now(), expiresAt: Date.now() + 86_400_000 });
    }
    if (path === '/api/profile/shipment-presence') return lookup();
    assert.equal(path, '/api/profile/anonymous-stripe-delivery-history');
    if (subject !== SUBJECT) return otherBuyer.promise;
    if (JSON.parse(String(init?.body)).shipmentsPage.cursor) return Response.json({ orders: [older], nextCursor: null });
    if (!matched) return Response.json({ orders: [first], nextCursor });
    if (!await refreshStarted()) {
      return Response.json({ error: { code: 'unavailable', message: 'History unavailable' } }, { status: 503 });
    }
    return Response.json({ orders: [returned, first], nextCursor });
  });
  dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_guest');
  const initial = options({ connectedWallet: undefined, onCompleted });
  initial.auth = { ...initial.auth, authenticated: false, sessionWallet: null };
  const { result, rerender } = renderHook((props: Options) => {
    const { anonymousHistory: guest } = useStripeCheckoutRecovery(props);
    const { authSubject, sessionWallet } = props.auth;
    const history = useShipmentHistory({
      identity: guest.visible && authSubject ? { authSubject, sessionWallet, scope: 'anonymous', owner: authSubject } : null,
      initialPage: guest.visible && guest.updatedAt ? { orders: guest.orders, nextCursor: guest.nextCursor } : undefined,
      revision: guest.updatedAt,
    });
    return { guest, history };
  }, { initialProps: initial, wrapper: queryHarness().wrapper });
  await flushQueries();
  await act(async () => { await result.current.history.fetchMore(); });
  await tick(1);
  assert.deepEqual(result.current.history.orders, [first, older]);

  await focus(false);
  await tick(125_000);
  matched = true;
  await focus(true);
  await flushQueries();
  assert.equal(refreshStarted.mock.callCount(), 1);
  assert.deepEqual(result.current.history.orders, [first, older]);
  const switchBuyer = async () => {
    subject = 'anon:00000000-0000-4000-8000-000000000002';
    await act(async () => { await ensureAnonymousSession(true); });
    rerender({ ...initial, auth: { ...initial.auth, authSubject: subject } });
    await act(async () => {
      dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_other');
      dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
    });
    await flushQueries();
  };
  return { result, switchBuyer, refresh, otherBuyer, flushQueries, tick, resumeAgain, first, older, returned, onCompleted, lookup, refreshStarted };
}

for (const outcome of ['succeeds', 'succeeds on retry', 'fails twice']) {
  test(`a late guest match retains loaded shipment pages when the refresh ${outcome}`, async t => {
    const { result, refresh, flushQueries, tick, resumeAgain, first, older, returned,
      refreshStarted, lookup, onCompleted } = await lateGuestMatch(t);
    const success = outcome !== 'fails twice';
    await act(async () => { refresh.resolve(outcome === 'succeeds'); });
    await flushQueries();
    if (outcome !== 'succeeds') {
      assert.deepEqual(result.current.history.orders, [first, older]);
      refreshStarted.mock.mockImplementation(async () => success);
      await tick(30_000);
      await flushQueries();
      if (!success) assert.equal(refreshStarted.mock.callCount(), 2);
    }
    assert.equal(result.current.guest.visible, true);
    assert.equal(Boolean(result.current.guest.error), !success);
    assert.deepEqual(result.current.history.orders, success ? [returned, first, older] : [first, older]);
    const reads = refreshStarted.mock.callCount();
    await resumeAgain();
    await flushQueries();
    assert.equal(refreshStarted.mock.callCount(), reads);
    assert.equal(lookup.mock.callCount(), 2);
    assert.equal(onCompleted.mock.callCount(), 1);
  });
}

test('a late guest match cannot carry retained pages or a pending refresh across a buyer switch', async t => {
  const { result, switchBuyer, refresh, otherBuyer, flushQueries } = await lateGuestMatch(t);
  await switchBuyer();
  assert.equal(result.current.guest.visible, true);
  assert.deepEqual(result.current.history.orders, []);
  await act(async () => { refresh.resolve(true); });
  await flushQueries();
  assert.deepEqual(result.current.guest.orders, []);
  assert.deepEqual(result.current.history.orders, []);
  await act(async () => { otherBuyer.resolve(Response.json({ orders: [shipment('cs_other')], nextCursor: null })); });
  await flushQueries();
  assert.deepEqual(result.current.history.orders, [shipment('cs_other')]);
});

for (const delay of [0, 15_000]) test(`revisiting a saved guest checkout after ${delay}ms retains both pages through a history failure`, async t => {
  checkout('cs_guest', false);
  const { result, refresh, flushQueries, tick, first, older, returned, onCompleted, lookup, refreshStarted,
    switchBuyer, otherBuyer } = await lateGuestMatch(t);
  await act(async () => { refresh.resolve(true); });
  await flushQueries();
  const orders = [returned, first, older];
  assert.deepEqual(result.current.history.orders, orders);
  assert.equal(onCompleted.mock.callCount(), 1);

  await tick(delay);
  const recheck = deferred<Response>();
  const previous = lookup.mock.callCount();
  const historyReads = refreshStarted.mock.callCount();
  lookup.mock.mockImplementationOnce(() => recheck.promise);
  refreshStarted.mock.mockImplementationOnce(async () => false);
  await act(async () => {
    dom.window.history.replaceState(null, '', '/?stripe_checkout=success&session_id=cs_guest');
    dom.window.dispatchEvent(new dom.window.PopStateEvent('popstate'));
  });
  await flushQueries();
  assert.equal(lookup.mock.callCount(), previous + 1);
  assert.equal(refreshStarted.mock.callCount(), historyReads);
  assert.equal(onCompleted.mock.callCount(), 1);
  assert.deepEqual(result.current.history.orders, orders);

  await act(async () => { recheck.resolve(Response.json({ stripeSessionIds: ['cs_guest'], deliveries: [] })); });
  await flushQueries();
  assert.equal(onCompleted.mock.callCount(), 2);
  assert.equal(refreshStarted.mock.callCount(), historyReads + 1);
  assert.equal(result.current.guest.error?.message, 'History unavailable');
  assert.deepEqual(result.current.history.orders, orders);
  await switchBuyer();
  assert.deepEqual(result.current.guest.orders, []);
  assert.deepEqual(result.current.history.orders, []);
  await act(async () => { otherBuyer.resolve(Response.json({ orders: [shipment('cs_other')], nextCursor: null })); });
  await flushQueries();
  assert.deepEqual(result.current.history.orders, [shipment('cs_other')]);
});
