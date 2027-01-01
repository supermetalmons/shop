import assert from 'node:assert/strict';
import test from 'node:test';
import { profileRoutes } from '../../../shared/api/profile.ts';
import { DMX_PRODUCTS } from '../../../shared/ethereum/dmxProducts.ts';
import { createProfileApiClient } from '../../../src/api/profile.ts';
import type { AuthenticatedApiCall } from '../../../src/api/transport.ts';
import type { ShipmentHistoryCursor, ShipmentPresenceRequest } from '../../../shared/shipmentHistory.ts';

const OWNER = 'So11111111111111111111111111111111111111112';
const CURSOR: ShipmentHistoryCursor = {
  version: 1, owner: OWNER, sortAtMs: 100, documentPath: 'drops/drop/deliveryOrders/1',
};
const ORDER = { dropId: 'drop', deliveryId: 1, status: 'processing', items: [] };
function client(callProfileApi: AuthenticatedApiCall) {
  return createProfileApiClient({ callProfileApi, createProfileAddressId: () => 'AbCdEfGhIjKlMnOpQrSt' });
}

test('shipment API clients always request pages and validate continuation owners', async () => {
  const calls: unknown[] = [];
  const api = client(async ({ path }, body) => {
    calls.push({ path, body });
    if (path === '/admin/profile') return { profile: { wallet: OWNER, orders: [ORDER] }, nextCursor: CURSOR };
    if (path === '/profile/anonymous-stripe-delivery-history') return { orders: [ORDER], nextCursor: null };
    return { responseMode: 'shipments', wallet: OWNER, orders: [ORDER], nextCursor: CURSOR };
  });
  assert.deepEqual(await api.getProfileShipments(OWNER, { limit: 50 }), { orders: [ORDER], nextCursor: CURSOR });
  assert.equal((await api.getAdminProfileView(OWNER, { cursor: CURSOR })).nextCursor, CURSOR);
  assert.deepEqual(await api.getAnonymousStripeDeliveryHistory({ limit: 50 }), { orders: [ORDER], nextCursor: null });
  assert.deepEqual(await api.getProfileShipments(OWNER), { orders: [ORDER], nextCursor: CURSOR });
  assert.deepEqual(await api.getAdminProfileView(OWNER), { profile: { wallet: OWNER, orders: [ORDER] }, nextCursor: CURSOR });
  assert.deepEqual(await api.getAnonymousStripeDeliveryHistory(), { orders: [ORDER], nextCursor: null });
  assert.deepEqual(calls, [
    { path: '/profile/shipments', body: { ownerWallet: OWNER, shipmentsPage: { limit: 50 } } },
    { path: '/admin/profile', body: { ownerWallet: OWNER, shipmentsPage: { cursor: CURSOR } } },
    { path: '/profile/anonymous-stripe-delivery-history', body: { shipmentsPage: { limit: 50 } } },
    { path: '/profile/shipments', body: { ownerWallet: OWNER, shipmentsPage: {} } },
    { path: '/admin/profile', body: { ownerWallet: OWNER, shipmentsPage: {} } },
    { path: '/profile/anonymous-stripe-delivery-history', body: { shipmentsPage: {} } },
  ]);
  const invalid = client(async () => ({ responseMode: 'shipments', wallet: OWNER, orders: [], nextCursor: { ...CURSOR, owner: 'another-wallet' } }));
  await assert.rejects(invalid.getProfileShipments(OWNER), /Invalid shipment history/);
  const missing = client(async () => ({ responseMode: 'shipments', wallet: OWNER, orders: [] }));
  await assert.rejects(missing.getProfileShipments(OWNER), /Invalid shipment history/);
});

test('shipment pagination passes cancellation through all profile clients', async () => {
  const { signal } = new AbortController();
  const api = client(async ({ path }, _, _capture, options) => {
    assert.equal(options?.signal, signal);
    if (path === '/admin/profile') return { profile: { wallet: OWNER, orders: [] }, nextCursor: null };
    if (path === '/profile/anonymous-stripe-delivery-history') return { orders: [], nextCursor: null };
    return { responseMode: 'shipments', wallet: OWNER, orders: [], nextCursor: null };
  });
  await api.getProfileShipments(OWNER, {}, signal);
  await api.getAdminProfileView(OWNER, {}, signal);
  await api.getAnonymousStripeDeliveryHistory({}, 'buyer', signal);
});

test('admin and anonymous shipment clients require valid cursors on every page', async () => {
  for (const cursorFields of [{}, { nextCursor: undefined }, { nextCursor: {} }]) {
    const api = client(async ({ path }) => path === '/admin/profile'
      ? { profile: { wallet: OWNER, orders: [ORDER] }, ...cursorFields }
      : { orders: [ORDER], ...cursorFields });
    await assert.rejects(api.getAdminProfileView(OWNER), /Invalid shipment history/);
    await assert.rejects(api.getAnonymousStripeDeliveryHistory(), /Invalid shipment history/);
  }
  const invalidOwner = client(async () => ({
    profile: { wallet: OWNER, orders: [ORDER] },
    nextCursor: { ...CURSOR, owner: 'another-wallet' },
  }));
  await assert.rejects(invalidOwner.getAdminProfileView(OWNER), /Invalid shipment history/);
  const complete = client(async () => ({ profile: { wallet: OWNER, orders: [ORDER] }, nextCursor: null }));
  assert.deepEqual(await complete.getAdminProfileView(OWNER), { profile: { wallet: OWNER, orders: [ORDER] }, nextCursor: null });
  const continuing = client(async () => ({ orders: [ORDER], nextCursor: CURSOR }));
  assert.deepEqual(await continuing.getAnonymousStripeDeliveryHistory(), { orders: [ORDER], nextCursor: CURSOR });
});

test('DMX history validates cursors for the requested network while retaining mixed orders', async () => {
  const { mainnet, sepolia } = DMX_PRODUCTS;
  const orders = [mainnet, sepolia].map(({ dropId }) => ({ ...ORDER, dropId }));
  const { decode } = profileRoutes.dmxHistory;
  for (const [network, other] of [[mainnet, sepolia], [sepolia, mainnet]] as const) {
    const page = { orders, nextCursor: { ...CURSOR, documentPath: `drops/${network.dropId}/deliveryOrders/1` } };
    const api = client(async () => page);
    assert.deepEqual(decode(page, { chainId: network.chainId }), page);
    assert.equal(decode(page, { chainId: other.chainId }), null);
    assert.deepEqual(decode(page, {}), network === sepolia ? page : null);
    assert.deepEqual(await api.getDmxStripeDeliveryHistory({}, network.chainId), page);
    await assert.rejects(api.getDmxStripeDeliveryHistory({}, other.chainId), /Invalid card shipment history/);
    assert.deepEqual(decode({ orders, nextCursor: null }, { chainId: network.chainId }), { orders, nextCursor: null });
  }
  assert.equal(decode({ orders, nextCursor: CURSOR }, {}), null);
});

test('profile state requires a cursor for ready shipments and omits it for failed shipments', () => {
  const parseProfileState = (value: unknown) => profileRoutes.state.decode(value, {});
  const state = {
    responseMode: 'profile-state', sessionWallet: OWNER,
    profile: { status: 'ready', value: { wallet: OWNER } },
    shipments: { status: 'ready', value: [ORDER] },
  };
  assert.equal(parseProfileState(state), null);
  assert.deepEqual(parseProfileState({ ...state, nextCursor: null }), { ...state, nextCursor: null });
  assert.deepEqual(parseProfileState({ ...state, nextCursor: CURSOR }), { ...state, nextCursor: CURSOR });
  assert.equal(parseProfileState({ ...state, nextCursor: { ...CURSOR, owner: 'another-wallet' } }), null);
  assert.equal(parseProfileState({ ...state, nextCursor: undefined }), null);
  const failed = { ...state, shipments: { status: 'error', error: { code: 'unavailable', message: 'Try later' } } };
  assert.deepEqual(parseProfileState(failed), failed);
  assert.equal(parseProfileState({ ...failed, nextCursor: CURSOR }), null);
  assert.equal(parseProfileState({ ...failed, nextCursor: null }), null);
  const noWallet = { responseMode: 'profile-state', sessionWallet: null, profile: null, shipments: null };
  assert.equal(parseProfileState(noWallet), null);
  assert.deepEqual(parseProfileState({ ...noWallet, nextCursor: null }), { ...noWallet, nextCursor: null });
  assert.equal(parseProfileState({ ...noWallet, nextCursor: CURSOR }), null);
});

test('presence batches independent selectors and only accepts requested matches', async () => {
  const calls: ShipmentPresenceRequest[] = [];
  const api = client(async ({ path }, body) => {
    assert.equal(path, '/profile/shipment-presence');
    const request = body as ShipmentPresenceRequest;
    calls.push(request);
    return { stripeSessionIds: request.stripeSessionIds ?? [], deliveries: request.deliveries ?? [] };
  });
  const ids = Array.from({ length: 51 }, (_, index) => `cs_test_${index}`);
  const deliveries = [{ dropId: 'drop', deliveryId: 1 }];
  assert.deepEqual(await api.getShipmentPresence({ scope: 'wallet', expectedWallet: OWNER, stripeSessionIds: [...ids, ids[0]], deliveries }), { stripeSessionIds: ids, deliveries });
  assert.deepEqual(calls.map((request) => (request.stripeSessionIds?.length ?? 0) + (request.deliveries?.length ?? 0)), [50, 2]);
  assert.ok(calls.every((request) => request.scope === 'wallet' && request.expectedWallet === OWNER));
  const malformed = client(async () => ({ stripeSessionIds: ['cs_somebody_else'], deliveries: [] }));
  await assert.rejects(malformed.getShipmentPresence({ scope: 'anonymous', stripeSessionIds: ['cs_requested'] }), /Invalid shipment presence/);
});

test('presence failures propagate instead of returning an absent shipment', async () => {
  const failure = new Error('database unavailable');
  const api = client(async () => { throw failure; });
  await assert.rejects(api.getShipmentPresence({ scope: 'wallet', expectedWallet: OWNER, deliveries: [{ dropId: 'drop', deliveryId: 100 }] }), (error) => error === failure);
});

test('shipment presence keeps requested delivery order and does not reintroduce duplicate selectors', () => {
  const first = { dropId: 'drop-a', deliveryId: 1 };
  const second = { dropId: 'drop-b', deliveryId: 1 };
  const request: ShipmentPresenceRequest = { scope: 'anonymous', deliveries: [first, second, first] };
  const response = { stripeSessionIds: [], deliveries: [second, first] };
  assert.deepEqual(profileRoutes.shipmentPresence.decode(response, request), {
    stripeSessionIds: [], deliveries: [first, second],
  });
  assert.equal(profileRoutes.shipmentPresence.decode({
    ...response, deliveries: [{ ...first, deliveryId: 2 }],
  }, request), null);
});

test('presence batches cannot combine results from different authenticated subjects', async () => {
  let calls = 0;
  const api = client(async (_path, body, _capture, options) => {
    calls += 1;
    options?.onCredential?.(calls === 1 ? 'subject-a' : 'subject-b');
    return { stripeSessionIds: (body as ShipmentPresenceRequest).stripeSessionIds, deliveries: [] };
  });
  await assert.rejects(api.getShipmentPresence({
    scope: 'wallet', expectedWallet: OWNER, stripeSessionIds: Array.from({ length: 51 }, (_, index) => `cs_${index}`),
  }), (error: unknown) => error instanceof Error && 'code' in error && error.code === 'auth-subject-changed');
  assert.equal(calls, 2);
});

test('DMX history preserves only confirmed order revisions bound to this network and valid card rows', () => {
  const { decode } = profileRoutes.dmxHistory;
  const entry = { dropId: DMX_PRODUCTS.mainnet.dropId, deliveryId: 7, stripeCheckoutSessionId: 'cs_live_test',
    orderRevision: { checkout: 2, delivery: 3 }, status: 'ready_to_ship', items: [{ kind: 'dude', refId: 17 }] };
  const page = { orders: [entry], nextCursor: null };
  assert.deepEqual(decode(page, { chainId: 1 }), page);
  assert.equal(decode(page, {}), null);
  for (const changes of [
    { orderRevision: null }, { orderRevision: { checkout: 1, delivery: 0 } },
    { stripeCheckoutSessionId: undefined }, { stripeCheckoutSessionId: 'cs_test_test' },
    { items: [] }, { items: [...entry.items, ...entry.items] }, { items: [...entry.items, null] },
    { items: [{ kind: 'box', refId: 1 }] }, { items: [{ kind: 'dude', refId: 778 }] },
  ]) assert.equal(decode({ orders: [{ ...entry, ...changes }], nextCursor: null }, { chainId: 1 }), null);
});

test('DMX shipment disputes are scoped, versioned and cannot contradict a confirmed row on the same page', () => {
  const { decode } = profileRoutes.dmxHistory;
  const sessionId = 'cs_test_disputed';
  const revision = { checkout: 1, delivery: 2 };
  const dispute = { sessionId, revision };
  const page = { orders: [], nextCursor: null, disputes: [dispute] };
  assert.deepEqual(decode(page, {}), page);
  assert.equal(decode(page, { chainId: 1 }), null);
  const brokenLink = { ...page, disputes: [{ sessionId, revision: { checkout: 1, delivery: 0 } }] };
  assert.deepEqual(decode(brokenLink, {}), brokenLink);
  for (const disputes of [null, [dispute, dispute], [{ sessionId, revision: { checkout: 1, delivery: -1 } }],
    [{ sessionId, revision: { checkout: 0, delivery: 0 } }]]) {
    assert.equal(decode({ ...page, disputes }, {}), null);
  }
  const shipment = { dropId: DMX_PRODUCTS.sepolia.dropId, deliveryId: 1, stripeCheckoutSessionId: sessionId,
    orderRevision: revision, status: 'ready_to_ship', items: [{ kind: 'dude', refId: 17 }] };
  assert.equal(decode({ ...page, orders: [shipment] }, {}), null);
  const cursor = { ...CURSOR, documentPath: `drops/${shipment.dropId}/deliveryOrders/1` };
  assert.equal(decode({ ...page, nextCursor: cursor }, { shipmentsPage: { cursor } }), null);
});
