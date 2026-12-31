import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import {DMX_GUEST_SESSION_PATH, DMX_STRIPE_HISTORY_PATH} from '../../../../shared/ethereum/dmxGuest.ts';
import {DMX_CHECKOUT_GUEST_HEADER, DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE, DMX_STRIPE_QUOTE_HEADER,
  resolveDmxStripeCheckoutProduct} from '../../../../shared/ethereum/dmxStripe.ts';
import {DMX_CLAIM_FENCE} from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import type {DmxShipmentPage} from '../../../../shared/ethereum/dmxShipment.ts';
import {createStripeCheckoutIdentity} from '../../../../shared/checkoutIdentity.ts';
import {handleAnonymousAuthRequest, cleanupExpiredAnonymousAuthSessions} from '../src/anonymousAuth.ts';
import {verifyDmxGuestRequestIdentity, verifyRequestIdentity, RequestIdentityError} from '../src/requestIdentity.ts';
import {handleDmxStripeHistory} from '../src/dmxStripeHistory.ts';
import {DMX_STRIPE_ORDERS_PATH, handleDmxStripeOrders} from '../src/dmxStripeOrders.ts';
import {handleStripeCheckoutSession} from '../src/stripeCheckout.ts';
import {commerceKeys} from '../src/commerceRepository.ts';
import {createOpsTestDatabase} from './d1TestDatabase.ts';
import {createCommerceD1Harness, d1Database, seedCommerceDocument} from './commerceD1Harness.ts';

const NOW = Date.parse('2026-12-02T12:00:00Z');
const DAY = 86_400_000;

function request(path: string, cookie = '', body: unknown = {}) {
  return new Request(`https://mons.shop${path}`, {method: 'POST', headers: {
    Origin: 'https://mons.shop', 'X-Mons-CSRF': '1', 'CF-Connecting-IP': '192.0.2.10',
    'Content-Type': 'application/json', Cookie: cookie,
  }, body: JSON.stringify(body)});
}

function fixture(t: TestContext) {
  const database = createOpsTestDatabase();
  t.after(() => database.close());
  const env = {OPS_DB: d1Database(database), ANONYMOUS_AUTH_SESSION_RATE_LIMITER: {
    limit: async () => ({success: true}),
  } satisfies RateLimit};
  const bootstrap = async (path = DMX_GUEST_SESSION_PATH, cookie = '', now = NOW) => {
    const response = await handleAnonymousAuthRequest(request(path, cookie), env, path, now);
    assert.ok(response.ok);
    const session = await response.json() as {subject: string; refreshedAt: number; expiresAt: number};
    const header = response.headers.get('set-cookie')!;
    return {...session, cookie: header.split(';')[0], header};
  };
  return {database, env, bootstrap};
}

test('checkout binds the quoted guest to its authenticated cookie before Stripe creation', async t => {
  const auth = fixture(t);
  const first = await auth.bootstrap();
  const second = await auth.bootstrap();
  assert.notEqual(first.subject, second.subject);
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const product = resolveDmxStripeCheckoutProduct({chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection,
    controllerAddress: `0x${'55'.repeat(20)}`, enabled: 'true'})!;
  const createProviderSession = t.mock.fn(async () => ({id: 'cs_test_guest_binding',
    url: 'https://checkout.stripe.com/pay', livemode: false}));
  const checkout = (expected: string) => {
    const req = request('/checkout/session', second.cookie, {dropId: DMX_STRIPE_DROP_ID, quantity: 1,
      returnUrl: `https://mons.shop/${DMX_STRIPE_DROP_ID}`});
    req.headers.set(DMX_CHECKOUT_GUEST_HEADER, expected);
    req.headers.set(DMX_STRIPE_QUOTE_HEADER, '100');
    return handleStripeCheckoutSession(req, {...auth.env, COMMERCE_DB: commerce.db, HELIUS_API_KEY: '',
      ADDRESS_DECRYPTION_SECRET: '', COSIGNER_SECRET: '', STRIPE_SECRET_KEY: '', STRIPE_RESTRICTED_KEY: '',
      STRIPE_SECRET_KEY_LIVE: '', STRIPE_RESTRICTED_KEY_LIVE: ''}, {}, {
      nowMs: () => NOW, getDrop: () => product, createProviderSession,
      loadDmxSaleConfig: async () => ({saleOpen: true, remaining: 10, maxQuantity: 15}), requireDmxFulfillmentPrerequisites() {},
    });
  };
  const stale = await checkout(first.subject);
  assert.equal(stale.response.status, 401);
  assert.equal(stale.authOutcome, 'rejected');
  assert.equal(createProviderSession.mock.callCount(), 0);
  const current = await checkout(second.subject);
  assert.equal(current.response.status, 200);
  assert.equal(createProviderSession.mock.callCount(), 1);
});

test('DMX guest migration preserves orders after Solana revocation without authenticating Solana requests', async t => {
  const f = fixture(t);
  const ordinary = await f.bootstrap('/auth/anonymous/session');
  const guest = await f.bootstrap(DMX_GUEST_SESSION_PATH, ordinary.cookie);
  assert.equal(guest.subject, ordinary.subject);
  assert.match(guest.header, /^__Host-mons_dmx_v1=mons_dmx_v1\..*; Path=\/; HttpOnly; SameSite=Strict; Secure; Max-Age=/);
  const guestRequest = request('/checkout/dmx/orders', guest.cookie);
  assert.deepEqual(await verifyDmxGuestRequestIdentity(guestRequest, f.env.OPS_DB, guestRequest.signal, NOW),
    {kind: 'anonymous', authSubject: ordinary.subject});
  const invalid = (error: unknown) => error instanceof RequestIdentityError && error.kind === 'invalid-token';
  for (const cookie of [guest.cookie, guest.cookie.replaceAll('mons_dmx_v1', 'mons_anon_v1')]) {
    const value = request('/profile/state', cookie);
    await assert.rejects(verifyRequestIdentity(value, f.env.OPS_DB, value.signal, NOW), invalid);
  }
  const forgedGuest = request('/checkout/dmx/orders', ordinary.cookie.replaceAll('mons_anon_v1', 'mons_dmx_v1'));
  await assert.rejects(verifyDmxGuestRequestIdentity(forgedGuest, f.env.OPS_DB, forgedGuest.signal, NOW), invalid);
  const logout = await handleAnonymousAuthRequest(request('/auth/anonymous/logout', `${ordinary.cookie}; ${guest.cookie}`),
    f.env, '/auth/anonymous/logout', NOW);
  assert.equal(logout.status, 200);
  assert.match(logout.headers.get('set-cookie')!, /^__Host-mons_anon_v1=.*Max-Age=0$/);
  const oldRequest = request('/profile/state', ordinary.cookie);
  await assert.rejects(verifyRequestIdentity(oldRequest, f.env.OPS_DB, oldRequest.signal, NOW), invalid);
  assert.deepEqual(await verifyDmxGuestRequestIdentity(guestRequest, f.env.OPS_DB, guestRequest.signal, NOW),
    {kind: 'anonymous', authSubject: ordinary.subject});
  const replacement = await f.bootstrap('/auth/anonymous/session');
  assert.notEqual(replacement.subject, guest.subject);
  const refreshed = await f.bootstrap(DMX_GUEST_SESSION_PATH, `${replacement.cookie}; ${guest.cookie}`, NOW + DAY);
  assert.equal(refreshed.subject, guest.subject);
  assert.equal(refreshed.refreshedAt, NOW + DAY);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM anonymous_auth_sessions').get()!.n, 1);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_guest_sessions').get()!.n, 1);
  assert.deepEqual(await cleanupExpiredAnonymousAuthSessions(f.env.OPS_DB, NOW + 30 * DAY),
    {deletedCount: 1, limitReached: false, hasMore: false});
  assert.equal(f.database.prepare('SELECT COUNT(*) AS n FROM dmx_guest_sessions').get()!.n, 1);
  assert.deepEqual(await cleanupExpiredAnonymousAuthSessions(f.env.OPS_DB, NOW + 31 * DAY),
    {deletedCount: 1, limitReached: false, hasMore: false});
});

test('guest bootstrap races preserve equivalent subject access and cannot choose another owner', async t => {
  const f = fixture(t);
  const [ordinary, freshGuest] = await Promise.all([f.bootstrap('/auth/anonymous/session'), f.bootstrap()]);
  assert.notEqual(ordinary.subject, freshGuest.subject);
  const migrated = await Promise.all([f.bootstrap(DMX_GUEST_SESSION_PATH, ordinary.cookie),
    f.bootstrap(DMX_GUEST_SESSION_PATH, ordinary.cookie)]);
  assert.ok(migrated.every(session => session.subject === ordinary.subject));
  assert.notEqual(migrated[0].cookie, migrated[1].cookie);
  for (const session of migrated) {
    const value = request('/checkout/dmx/orders', session.cookie);
    assert.equal((await verifyDmxGuestRequestIdentity(value, f.env.OPS_DB, value.signal, NOW)).kind, 'anonymous');
  }
  const forged = await handleAnonymousAuthRequest(request(DMX_GUEST_SESSION_PATH, '', {subject: ordinary.subject}),
    f.env, DMX_GUEST_SESSION_PATH, NOW);
  assert.equal(forged.status, 400);
  const csrf = request(DMX_GUEST_SESSION_PATH, ordinary.cookie);
  csrf.headers.delete('X-Mons-CSRF');
  assert.equal((await handleAnonymousAuthRequest(csrf, f.env, DMX_GUEST_SESSION_PATH, NOW)).status, 400);
});

for (const chainId of [11155111, 1]) test(`DMX ${chainId} reads reject a guest change before returning order or shipment data`, async t => {
  const auth = fixture(t);
  const first = await auth.bootstrap();
  const second = await auth.bootstrap();
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const env = {...auth.env, COMMERCE_DB: commerce.db, STRIPE_SECRET_KEY: '', STRIPE_RESTRICTED_KEY: '',
    STRIPE_SECRET_KEY_LIVE: '', STRIPE_RESTRICTED_KEY_LIVE: ''};
  const dropId = chainId === 1 ? 'divination_machina_x' : DMX_STRIPE_DROP_ID;
  const sessionId = chainId === 1 ? 'cs_live_example' : 'cs_test_example';
  seedCommerceDocument(commerce, {key: commerceKeys.deliveryOrder(dropId, '42'), data: {
    ...createStripeCheckoutIdentity(second.subject), dropId, deliveryId: 42, source: 'stripe_offchain',
    status: 'ready_to_ship', createdAt: NOW, items: [{kind: 'dude', refId: 17}],
  }});
  const run = (path: string, subject: string) => {
    const orders = path === DMX_STRIPE_ORDERS_PATH;
    const req = request(path, second.cookie, orders ? {chainId, sessionIds: [sessionId]} : {chainId, shipmentsPage: {}});
    req.headers.set(DMX_CHECKOUT_GUEST_HEADER, subject);
    return orders ? handleDmxStripeOrders(req, env, {}, {nowMs: () => NOW})
      : handleDmxStripeHistory(req, env, {}, {nowMs: () => NOW});
  };
  for (const path of [DMX_STRIPE_ORDERS_PATH, DMX_STRIPE_HISTORY_PATH]) {
    const stale = await run(path, first.subject);
    assert.equal(stale.response.status, 401);
    assert.equal(stale.authOutcome, 'rejected');
    assert.doesNotMatch(await stale.response.text(), /deliveryId|refId/);
    const current = await run(path, second.subject);
    assert.equal(current.response.status, 200);
    if (path === DMX_STRIPE_HISTORY_PATH) {
      assert.deepEqual((await current.response.json() as DmxShipmentPage).orders.map(order => order.deliveryId), [42]);
    }
  }
});

test('guest shipment history pages only its own DMX orders and rejects other scopes', async t => {
  const f = fixture(t);
  const guest = await f.bootstrap();
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const seed = (id: number, dropId = DMX_STRIPE_DROP_ID, subject = guest.subject) => seedCommerceDocument(commerce, {
    key: commerceKeys.deliveryOrder(dropId, String(id)), data: {...createStripeCheckoutIdentity(subject),
      dropId, deliveryId: id, source: 'stripe_offchain', status: 'ready_to_ship', createdAt: id,
      items: [{kind: 'dude', refId: id}], privateClaimCode: 'never-expose', addressSnapshot: {email: 'private@example.com'}},
  });
  seed(1); seed(2); seed(3, 'card_nft_2'); seed(4, DMX_STRIPE_DROP_ID, 'foreign-owner');
  const run = (body: unknown, cookie = guest.cookie) => handleDmxStripeHistory(request(DMX_STRIPE_HISTORY_PATH, cookie, body),
    {...f.env, COMMERCE_DB: commerce.db}, {}, {nowMs: () => NOW});
  const first = await run({shipmentsPage: {limit: 1}});
  assert.equal(first.response.status, 200);
  const page = await first.response.json() as DmxShipmentPage;
  assert.deepEqual(page.orders.map(order => order.deliveryId), [2]);
  assert.equal(page.orders[0].orderRevision, undefined);
  assert.ok(page.nextCursor);
  const next = await run({shipmentsPage: {limit: 1, cursor: page.nextCursor}});
  const nextPage = await next.response.json() as DmxShipmentPage;
  assert.deepEqual(nextPage.orders.map(order => order.deliveryId), [1]);
  assert.equal(nextPage.nextCursor, null);
  assert.doesNotMatch(JSON.stringify([page, nextPage]), /private@example|never-expose/);
  for (const cursor of [{...page.nextCursor, owner: 'anonymous:foreign'},
    {...page.nextCursor, documentPath: 'drops/card_nft_2/deliveryOrders/3'}]) {
    assert.equal((await run({shipmentsPage: {cursor}})).response.status, 400);
  }
  assert.equal((await run({dropId: 'card_nft_2'})).response.status, 400);
  const wrongNetwork = await handleDmxStripeHistory(request(DMX_STRIPE_HISTORY_PATH, guest.cookie, {chainId: 1}),
    {...f.env, COMMERCE_DB: commerce.db}, {}, {
      nowMs: () => NOW,
      createRepository: () => ({queryShipmentHistoryPage: async () => page,
        stripeCheckouts: { getDmxCheckouts: async () => assert.fail('Unexpected checkout lookup') },
        getMany: async () => assert.fail('Unexpected delivery lookup')}),
    });
  assert.equal(wrongNetwork.response.status, 500);
  assert.deepEqual(await wrongNetwork.response.json(), {ok: false, error: {code: 'internal', message: 'Profile request failed.'}});
  const ordinary = await f.bootstrap('/auth/anonymous/session');
  assert.equal((await run({}, ordinary.cookie)).response.status, 401);
});

test('guest history advances past a filtered duplicate and returns the canonical delivery on the next page', async t => {
  const auth = fixture(t);
  const guest = await auth.bootstrap();
  const commerce = createCommerceD1Harness();
  t.after(() => commerce.database.close());
  const dropId = DMX_STRIPE_DROP_ID;
  const sessionId = 'cs_test_guest_page';
  const identity = {...createStripeCheckoutIdentity(guest.subject), dropId, fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE};
  seedCommerceDocument(commerce, {key: commerceKeys.stripeCheckout(dropId, sessionId), version: 6, data: {
    ...identity, sessionId, status: 'fulfilled', deliveryId: 1, paymentStatus: 'paid', livemode: false, quantity: 1,
    dmx: {chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: `0x${'55'.repeat(20)}`},
  }});
  for (const id of [1, 2]) {
    seedCommerceDocument(commerce, {key: commerceKeys.deliveryOrder(dropId, String(id)), version: id + 2, data: {
      ...identity, deliveryId: id, stripeCheckoutSessionId: sessionId, source: 'stripe_offchain', status: 'ready_to_ship',
      createdAt: id, items: [{kind: 'dude', refId: id}],
    }});
  }
  const page = async (cursor: DmxShipmentPage['nextCursor']) => {
    const req = request(DMX_STRIPE_HISTORY_PATH, guest.cookie, {shipmentsPage: {limit: 1, cursor}});
    req.headers.set(DMX_CHECKOUT_GUEST_HEADER, guest.subject);
    const result = await handleDmxStripeHistory(req, {...auth.env, COMMERCE_DB: commerce.db}, {}, {nowMs: () => NOW});
    assert.equal(result.response.status, 200);
    return await result.response.json() as DmxShipmentPage;
  };
  const first = await page(null);
  assert.deepEqual(first.orders, []);
  assert.equal(first.nextCursor?.documentPath, commerceKeys.deliveryOrder(dropId, '2').path);
  const next = await page(first.nextCursor);
  assert.deepEqual(next.orders.map(order => [order.deliveryId, order.orderRevision]), [[1, {checkout: 6, delivery: 3}]]);
  assert.equal(next.nextCursor, null);
});
