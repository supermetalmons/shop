import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type Stripe from 'stripe';
import { DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE } from '../../../../shared/ethereum/dmxStripe.ts';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { parseDmxStripeOrders } from '../../../../shared/ethereum/dmxStripeOrders.ts';
import type { DmxShipmentPage } from '../../../../shared/ethereum/dmxShipment.ts';
import type { ShipmentPageRequest } from '../../../../shared/shipmentHistory.ts';
import { buildStripeCheckoutSessionMetadata, createStripeCheckoutIdentity } from '../../../../shared/stripeCheckoutSession.ts';
import { stripeCheckoutSessionOrderHash } from '../src/stripeCheckout/contract.ts';
import type { fetchStripeCheckoutLineItems } from '../src/stripeCheckout/service.ts';
import { dmxAllocationOrderId, type DmxStripeAllocationInput } from '../src/dmxStripeAllocation.ts';
import { dmxCheckoutsQuery, dmxShipmentHistoryPageQuery } from '../src/commerceQueries.ts';
import { commerceKeys, D1CommerceRepository } from '../src/commerceRepository.ts';
import { handleDmxStripeHistory } from '../src/dmxStripeHistory.ts';
import { handleDmxStripeOrders } from '../src/dmxStripeOrders.ts';
import { RequestIdentityError } from '../src/requestIdentity.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';

const SUBJECT = 'dmx-order-buyer';
const SESSION = 'cs_test_dmx_order';
const PRIVATE = 'private-original-nfc-code';
const RAW = 'private-signed-transaction';
const ADDRESS = 'private-recipient-address';
const DMX = { chainId: 11155111 as const, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: `0x${'55'.repeat(20)}` };
const initialOrder = { sessionId: SESSION, quantity: 2, revision: { checkout: 1, delivery: 0 }, assignment: 'none' };

function stripeSession(sessionId: string, overrides: Partial<Stripe.Checkout.Session> = {}) {
  return { id: sessionId, mode: 'payment', status: 'open', payment_status: 'unpaid', livemode: false,
    currency: 'usd', amount_subtotal: 200, amount_total: 200, automatic_tax: { enabled: true, status: 'complete' },
    metadata: buildStripeCheckoutSessionMetadata({ dropId: DMX_STRIPE_DROP_ID,
      identity: createStripeCheckoutIdentity(SUBJECT), quantity: 2, dmx: DMX }),
    ...overrides,
  } as Stripe.Checkout.Session;
}

function request(body: unknown = { sessionIds: [SESSION] }, method = 'POST', path = 'orders') {
  return new Request(`https://api.mons.shop/checkout/dmx/${path}`, { method,
    headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' },
    ...(method === 'POST' ? { body: JSON.stringify(body) } : {}) });
}

function fixture(context: TestContext) {
  const d1Calls: string[] = [];
  const harness = createCommerceD1Harness({ observeCall: ({ method }) => d1Calls.push(method) });
  context.after(() => harness.database.close());
  const env = { COMMERCE_DB: harness.db, OPS_DB: harness.db, STRIPE_SECRET_KEY: 'sk_test_order_status',
    STRIPE_SECRET_KEY_LIVE: 'sk_live_never_for_dmx' };
  const repository = new D1CommerceRepository(harness.db);
  const providerOverrides: Partial<Stripe.Checkout.Session> = {};
  const providerCalls: string[] = [];
  const previewCalls: DmxStripeAllocationInput[] = [];
  const dependencies = {
    verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: SUBJECT }),
    fetchSession: async (sessionId: string, keys: readonly string[], mode: string) => {
      assert.equal(mode, 'test');
      assert.deepEqual(keys, ['sk_test_order_status']);
      providerCalls.push(sessionId);
      return { session: stripeSession(sessionId, providerOverrides), stripe: {} as Stripe };
    },
    fetchLineItems: async () => ({ data: [{ quantity: 2, currency: 'usd', price: { unit_amount: 100 } }],
      has_more: false } as Awaited<ReturnType<typeof fetchStripeCheckoutLineItems>>),
    readPreview: async (_env: unknown, input: DmxStripeAllocationInput) => { previewCalls.push(input); return null; },
  };
  const checkout = (data: Record<string, unknown> = {}, sessionId = SESSION, version = 1) => seedCommerceDocument(harness, {
    key: commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, sessionId), version, data: {
      ...createStripeCheckoutIdentity(SUBJECT), dropId: DMX_STRIPE_DROP_ID, sessionId,
      fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE, quantity: 2, status: 'created', livemode: false,
      dmx: DMX, currency: 'usd', unitAmountCents: 100,
      privateClaimCode: PRIVATE, rawTransaction: RAW, addressSnapshot: { email: 'private@example.com', full: ADDRESS },
      ...data,
    },
  });
  const delivery = (data: Record<string, unknown> = {}, version = 1, dropId: string = DMX_STRIPE_DROP_ID) => seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder(dropId, String(data.deliveryId ?? 42)), version, data: {
      ...createStripeCheckoutIdentity(SUBJECT), dropId, deliveryId: 42,
      source: 'stripe_offchain', fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE,
      status: 'ready_to_ship', stripeCheckoutSessionId: SESSION,
      items: [{ kind: 'dude', refId: 17 }, { kind: 'dude', refId: 23 }],
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://tracking.example.com/order/42',
      createdAt: 100, processedAt: 200, fulfillmentUpdatedAt: 300,
      privateClaimCode: PRIVATE, rawTransaction: RAW, addressSnapshot: { email: 'private@example.com', full: ADDRESS },
      ...data,
    },
  });
  const history = async (shipmentsPage: ShipmentPageRequest = {}) => {
    const result = await handleDmxStripeHistory(request({ shipmentsPage }, 'POST', 'history'), env, {}, { verifyIdentity: dependencies.verifyIdentity });
    assert.equal(result.response.status, 200);
    assert.equal(result.metrics.upstreamCalls, 0);
    return result.response.json() as Promise<DmxShipmentPage>;
  };
  return { env, harness, repository, dependencies, checkout, delivery, history, providerOverrides, providerCalls, previewCalls, d1Calls };
}

test('DMX customer order states expose only the owning anonymous session and safe shipment summary', async context => {
  const f = fixture(context);
  f.checkout({}, 'cs_test_awaiting');
  f.checkout({ status: 'processing', paymentStatus: 'paid' }, 'cs_test_allocating');
  f.checkout({ status: 'fulfillment_failed', lastFulfillmentError: { message: PRIVATE } }, 'cs_test_failed');
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
  f.delivery();
  const result = await handleDmxStripeOrders(request({ sessionIds: ['cs_test_awaiting', 'cs_test_allocating', 'cs_test_failed', SESSION] }), f.env, {}, f.dependencies);
  assert.equal(result.response.status, 200);
  const text = await result.response.text();
  for (const secret of [PRIVATE, RAW, ADDRESS, SUBJECT, 'private@example.com', 'rawTransaction', 'addressSnapshot', 'ownerKind']) {
    assert.ok(!text.includes(secret), secret);
  }
  const parsed = parseDmxStripeOrders(JSON.parse(text));
  assert.deepEqual(parsed.map(order => [order.quantity, order.state, order.assignment, order.revision]), [
    [2, 'awaiting_payment', 'none', initialOrder.revision], [2, 'allocating', 'none', initialOrder.revision],
    [2, 'manual_review', 'none', initialOrder.revision], [2, 'ready_to_ship', 'confirmed', { checkout: 1, delivery: 1 }],
  ]);
  assert.deepEqual(parsed[3].delivery, { dropId: DMX_STRIPE_DROP_ID, deliveryId: 42, status: 'ready_to_ship',
    items: [{ kind: 'dude', refId: 17 }, { kind: 'dude', refId: 23 }], stripeCheckoutSessionId: SESSION,
    createdAt: 100, processedAt: 200, fulfillmentStatus: 'Shipped',
    fulfillmentTrackingCode: 'https://tracking.example.com/order/42', fulfillmentUpdatedAt: 300 });
});

test('twenty fulfilled DMX orders use two D1 batches and preserve request order', async context => {
  const f = fixture(context);
  const requested = Array.from({ length: 20 }, (_, index) => ({ sessionId: `cs_test_fulfilled_${index}`, deliveryId: index + 100 }));
  for (const { sessionId, deliveryId } of requested.toReversed()) {
    f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId }, sessionId);
    f.delivery({ deliveryId, stripeCheckoutSessionId: sessionId });
  }
  const sessionIds = requested.map(order => order.sessionId);
  const result = await handleDmxStripeOrders(request({ sessionIds }), f.env, {}, f.dependencies);
  assert.equal(result.response.status, 200);
  const orders = parseDmxStripeOrders(await result.response.json());
  assert.deepEqual(orders.map(order => [order.sessionId, order.state, order.delivery?.deliveryId]),
    requested.map(order => [order.sessionId, 'ready_to_ship', order.deliveryId]));
  assert.deepEqual(f.d1Calls, ['batch', 'batch']);
});

test('DMX checkout reads keep processing state separate from payment metadata and shipment conflicts', async context => {
  const f = fixture(context);
  f.checkout({ status: 'processing', processingAttemptId: 'attempt', paymentStatus: 'paid' }, SESSION, 7);
  f.delivery({ deliveryId: 41 });
  f.delivery({ deliveryId: 42 });
  const [record] = await f.repository.stripeCheckouts.getDmxCheckouts({
    dropId: DMX_STRIPE_DROP_ID, owner: createStripeCheckoutIdentity(SUBJECT).owner, sessionIds: [SESSION],
  });
  assert.ok(record);
  assert.equal(record.state.documentVersion, 7);
  assert.equal(record.state.status, 'processing');
  assert.equal(record.state.processingAttemptId, 'attempt');
  assert.equal(record.metadata.paymentStatus, 'paid');
  assert.equal('status' in record.metadata, false);
  assert.equal('processingAttemptId' in record.metadata, false);
  assert.equal(record.conflictingShipments, true);
});

test('DMX conflict detection uses the shipment index for both buyer and checkout session', context => {
  const { database } = createCommerceD1Harness();
  context.after(() => database.close());
  const query = dmxCheckoutsQuery(createStripeCheckoutIdentity(SUBJECT).owner, [commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION).path]);
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.bindings).map(row => row.detail).join('\n');
  assert.match(plan, /SEARCH .* USING INDEX commerce_delivery_orders_shipment_session \(owner=\? AND <expr>=\?\)/);
  assert.doesNotMatch(plan, /SCAN commerce_documents/);
});

test('DMX history uses the shipment and document indexes for the first and following pages', context => {
  const { database } = createCommerceD1Harness();
  context.after(() => database.close());
  const owner = createStripeCheckoutIdentity(SUBJECT).owner;
  const cursor = { version: 1 as const, owner, sortAtMs: 100, documentPath: commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '7').path };
  for (const startAfter of [undefined, cursor]) {
    const query = dmxShipmentHistoryPageQuery({ owner, dropId: DMX_STRIPE_DROP_ID, limit: 50, startAfter });
    const plan = database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.bindings).map(row => row.detail).join('\n');
    assert.match(plan, /SEARCH .* USING INDEX commerce_delivery_orders_shipment_cursor \(owner=\?/);
    assert.match(plan, /SEARCH .* USING INDEX commerce_delivery_orders_shipment_session \(owner=\? AND <expr>=\?\)/);
    assert.equal(plan.match(/SEARCH commerce_documents .*\(document_path=\?\)/g)?.length, 2);
    assert.doesNotMatch(plan, /SCAN commerce_documents|USE TEMP B-TREE/);
  }
});

test('DMX history reads a whole page in one batch and only returns confirmed shipments', async context => {
  const f = fixture(context);
  const sessions = Array.from({ length: 29 }, (_, index) => `cs_test_history_${index}`);
  for (const [index, sessionId] of sessions.entries()) {
    const deliveryId = index + 100;
    f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId }, sessionId, 5);
    f.delivery({ deliveryId, stripeCheckoutSessionId: sessionId }, 3);
  }
  f.delivery({ deliveryId: 200, stripeCheckoutSessionId: sessions[0], items: [{ kind: 'dude', refId: 99 }] });
  f.delivery({ deliveryId: 201, stripeCheckoutSessionId: 'cs_test_missing' });
  f.checkout({ ...createStripeCheckoutIdentity('another-buyer'), status: 'fulfilled', deliveryId: 202 }, 'cs_test_foreign');
  f.delivery({ deliveryId: 202, stripeCheckoutSessionId: 'cs_test_foreign' });
  f.checkout({ status: 'processing', paymentStatus: 'paid' }, 'cs_test_processing');
  f.delivery({ deliveryId: 203, stripeCheckoutSessionId: 'cs_test_processing' });
  f.checkout();
  f.delivery();
  const page = await f.history();
  assert.deepEqual(f.d1Calls, ['batch']);
  assert.equal(page.nextCursor, null);
  assert.deepEqual(page.orders.map(row => row.deliveryId), sessions.map((_, i) => 100 + i).reverse());
  for (const row of page.orders) assert.deepEqual(row.orderRevision, { checkout: 5, delivery: 3 });
  assert.doesNotMatch(JSON.stringify(page), /private|rawTransaction|addressSnapshot|ownerKind/);
});

test('history and checkout agree on tracking revisions even when timestamps tie', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 }, SESSION, 7);
  for (const version of [3, 4]) {
    const fulfillmentTrackingCode = `https://tracking.example.com/order/${version}`;
    f.delivery({ fulfillmentTrackingCode, offchainOrderHash: stripeCheckoutSessionOrderHash(SESSION, false).toString('hex') }, version);
    const { response } = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
    const [order] = parseDmxStripeOrders(await response.json());
    assert.equal(order.assignment, 'confirmed');
    assert.deepEqual(order.revision, { checkout: 7, delivery: version });
    assert.equal(order.delivery?.fulfillmentTrackingCode, fulfillmentTrackingCode);
    assert.deepEqual(await f.history(), { orders: [{ ...order.delivery, orderRevision: order.revision }], nextCursor: null });
  }
  assert.deepEqual(f.providerCalls, []);
  assert.deepEqual(f.previewCalls, []);
});

test('DMX history keeps page order and revisions together across a concurrent delivery correction', async context => {
  const f = fixture(context);
  const fulfilled = { status: 'fulfilled', paymentStatus: 'paid' };
  f.checkout({ ...fulfilled, deliveryId: 41 }, SESSION, 7);
  f.delivery({ deliveryId: 41 }, 3);
  f.checkout({ ...fulfilled, deliveryId: 42 }, 'cs_test_neighbor', 4);
  f.delivery({ deliveryId: 42, stripeCheckoutSessionId: 'cs_test_neighbor' }, 2);
  const batch = f.env.COMMERCE_DB.batch.bind(f.env.COMMERCE_DB);
  let corrected = false;
  context.mock.method(f.env.COMMERCE_DB, 'batch', async (statements: D1PreparedStatement[]) => {
    const results = await batch(statements);
    results[1].results.reverse();
    if (!corrected) {
      corrected = true;
      f.checkout({ ...fulfilled, deliveryId: 43 }, SESSION, 8);
      f.delivery({ deliveryId: 43 }, 1);
    }
    return results;
  });
  const revisions = async () => (await f.history()).orders.map(order => [order.deliveryId, order.orderRevision]);
  assert.deepEqual(await revisions(), [[42, { checkout: 4, delivery: 2 }], [41, { checkout: 7, delivery: 3 }]]);
  assert.deepEqual(await revisions(), [[43, { checkout: 8, delivery: 1 }], [42, { checkout: 4, delivery: 2 }]]);
  assert.deepEqual(f.d1Calls, ['batch', 'batch']);
});

test('a broken checkout link withdraws a previously confirmed history row until the replacement arrives', async context => {
  const f = fixture(context);
  const fulfilled = { status: 'fulfilled', paymentStatus: 'paid' };
  f.checkout({ ...fulfilled, deliveryId: 42 }, SESSION, 3);
  f.delivery();
  const before = await f.history();
  assert.deepEqual(before.orders.map(row => [row.deliveryId, row.orderRevision]), [[42, { checkout: 3, delivery: 1 }]]);

  f.checkout({ ...fulfilled, deliveryId: 43 }, SESSION, 4);
  const revision = { checkout: 4, delivery: 0 };
  const { response } = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await response.json(), { orders: [{ ...initialOrder, state: 'allocating', assignment: 'disputed', revision }] });
  const expected = { orders: [], nextCursor: null, disputes: [{ sessionId: SESSION, revision }] };
  assert.deepEqual(await f.history(), expected);
  f.delivery({ deliveryId: 43, ...createStripeCheckoutIdentity('another-buyer') }, 7);
  assert.deepEqual(await f.history(), expected);

  f.delivery({ deliveryId: 43 }, 8);
  const repaired = await f.history();
  assert.deepEqual(repaired.orders.map(row => [row.deliveryId, row.orderRevision]), [[43, { checkout: 4, delivery: 8 }]]);
  assert.equal(repaired.disputes, undefined);
  assert.deepEqual(f.previewCalls, []);
});

test('a DMX shipment that loses its session ID cannot reappear as a legacy delivery', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 }, SESSION, 3);
  const lookup = async () => {
    const { response } = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
    return parseDmxStripeOrders(await response.json())[0];
  };
  f.delivery();
  const confirmed = await lookup();
  assert.equal(confirmed.assignment, 'confirmed');
  assert.deepEqual((await f.history()).orders, [{ ...confirmed.delivery, orderRevision: confirmed.revision }]);
  for (const [index, stripeCheckoutSessionId] of [null, undefined, '', 42, {}, 'invalid', 'cs_live_another_network'].entries()) {
    f.delivery({ stripeCheckoutSessionId }, index + 2);
    assert.equal((await lookup()).assignment, 'disputed');
    assert.deepEqual(await f.history(), { orders: [], nextCursor: null });
  }
  f.delivery({}, 9);
  const restored = await lookup();
  assert.equal(restored.assignment, 'confirmed');
  assert.deepEqual((await f.history()).orders, [{ ...restored.delivery, orderRevision: { checkout: 3, delivery: 9 } }]);
});

test('DMX history distinguishes absent legacy metadata from broken Stripe records after pagination', async context => {
  const f = fixture(context);
  const withoutSession = { stripeCheckoutSessionId: undefined, fulfillmentMode: undefined };
  f.delivery({ ...withoutSession, deliveryId: 41 });
  f.delivery({ ...withoutSession, deliveryId: 42, dmx: { cardIds: [17, 23] } });
  f.delivery({ ...withoutSession, deliveryId: 43, offchainOrderHash: 'a'.repeat(64) });
  f.delivery({ ...withoutSession, deliveryId: 44, stripeCheckoutSessionId: 42 });
  const first = await f.history({ limit: 3 });
  assert.deepEqual(first.orders, []);
  assert.equal(first.nextCursor?.documentPath, commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '42').path);
  const last = await f.history({ limit: 3, cursor: first.nextCursor });
  assert.deepEqual(last.orders.map(row => row.deliveryId), [41]);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(f.d1Calls, ['batch', 'batch']);
  const general = await f.repository.queryShipmentHistoryPage({ owner: createStripeCheckoutIdentity(SUBJECT).owner, limit: 4 });
  assert.deepEqual(general.orders.map(row => row.deliveryId), [44, 43, 42, 41]);
});

test('conflicting shipments on separate pages block provisional cards until the checkout selects its delivery', async context => {
  const f = fixture(context);
  f.delivery();
  const ids = [21, 22];
  f.delivery({ deliveryId: 43, items: ids.map(refId => ({ kind: 'dude', refId })) });
  const readPreview = context.mock.fn(async () => ids);
  const lookup = () => handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies, readPreview });
  f.checkout({}, SESSION, 3);
  f.providerOverrides.status = 'complete';
  f.providerOverrides.payment_status = 'paid';
  const [pending] = parseDmxStripeOrders(await (await lookup()).response.json());
  assert.equal(pending.assignment, 'disputed');
  assert.equal(pending.provisionalCardIds, undefined);

  f.checkout({ status: 'processing', paymentStatus: 'paid' }, SESSION, 4);
  const revision = { checkout: 4, delivery: 0 };
  assert.deepEqual(await (await lookup()).response.json(), {
    orders: [{ ...initialOrder, state: 'allocating', assignment: 'disputed', revision }],
  });
  assert.deepEqual(f.d1Calls, ['batch', 'batch']);
  const disputes = [{ sessionId: SESSION, revision }];
  assert.deepEqual(await f.history(), { orders: [], disputes, nextCursor: null });
  const first = await f.history({ limit: 1 });
  assert.deepEqual(first.orders, []);
  assert.deepEqual(first.disputes, disputes);
  assert.ok(first.nextCursor);
  assert.deepEqual(await f.history({ limit: 1, cursor: first.nextCursor }), { orders: [], disputes, nextCursor: null });
  assert.deepEqual(f.providerCalls, []);
  assert.equal(readPreview.mock.callCount(), 0);

  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 43 }, SESSION, 5);
  const [order] = parseDmxStripeOrders(await (await lookup()).response.json());
  assert.equal(order.assignment, 'confirmed');
  assert.equal(order.delivery?.deliveryId, 43);
  assert.deepEqual(order.delivery?.items.map(item => item.refId), ids);
  assert.deepEqual(await f.history(), { orders: [{ ...order.delivery, orderRevision: order.revision }], nextCursor: null });
});

test('shipments belonging to another drop or buyer cannot dispute a pending assignment', async context => {
  const f = fixture(context);
  f.checkout({ status: 'processing', paymentStatus: 'paid' });
  f.delivery();
  f.delivery({ deliveryId: 43, ...createStripeCheckoutIdentity('another-buyer') });
  f.delivery({ deliveryId: 44 }, 1, 'card_nft_2');
  const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies, readPreview: async () => [17, 23] });
  assert.deepEqual(await result.response.json(), { orders: [{
    ...initialOrder, state: 'allocating', assignment: 'provisional', provisionalCardIds: [17, 23],
  }] });
  assert.deepEqual(await f.history(), { orders: [], nextCursor: null });
});

test('malformed checkout rows are isolated in history without losing adjacent orders or pagination', async context => {
  const f = fixture(context);
  const fulfilled = { status: 'fulfilled', paymentStatus: 'paid' };
  for (const id of [41, 42]) {
    const sessionId = 'cs_test_valid_' + id;
    f.checkout({ ...fulfilled, deliveryId: id }, sessionId);
    f.delivery({ deliveryId: id, stripeCheckoutSessionId: sessionId });
  }
  f.delivery({ deliveryId: 43 });
  for (const [index, malformed] of [{ quantity: 0 }, { dmx: null }, { authSubject: 'wrong-owner' }].entries()) {
    f.checkout({ ...fulfilled, deliveryId: 43, ...malformed }, SESSION, index + 1);
    const first = await f.history({ limit: 2 });
    assert.deepEqual(first.orders.map(row => row.deliveryId), [42]);
    assert.equal(first.disputes, undefined);
    assert.equal(first.nextCursor?.documentPath, commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '42').path);
    const last = await f.history({ limit: 2, cursor: first.nextCursor });
    assert.deepEqual(last.orders.map(row => row.deliveryId), [41]);
    assert.equal(last.nextCursor, null);
    const explicit = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
    assert.ok(explicit.response.status >= 500);
    assert.doesNotMatch(await explicit.response.text(), /private|wrong-owner|rawTransaction/);
  }
});

test('a malformed checkout cannot link a delivery from another drop or break the rest of the page', async context => {
  const f = fixture(context);
  for (const deliveryId of [41, 42]) {
    const sessionId = 'cs_test_valid_' + deliveryId;
    f.checkout({ status: 'fulfilled', deliveryId }, sessionId);
    f.delivery({ deliveryId, stripeCheckoutSessionId: sessionId });
  }
  const otherDrop = 'card_nft_2';
  seedCommerceDocument(f.harness, {
    key: { ...commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION), dropId: otherDrop },
    data: { ...createStripeCheckoutIdentity(SUBJECT), status: 'fulfilled', deliveryId: 43, sessionId: SESSION },
  });
  f.delivery({ deliveryId: 43 });
  f.delivery({ deliveryId: 43 }, 1, otherDrop);
  const first = await f.history({ limit: 2 });
  assert.deepEqual(first.orders.map(order => order.deliveryId), [42]);
  assert.equal(first.disputes, undefined);
  assert.equal(first.nextCursor?.documentPath, commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '42').path);
  const last = await f.history({ limit: 2, cursor: first.nextCursor });
  assert.deepEqual(last.orders.map(order => order.deliveryId), [41]);
  assert.equal(last.nextCursor, null);
  assert.deepEqual(f.d1Calls, ['batch', 'batch']);
  const explicit = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.equal(explicit.response.status, 503);
});

test('a repository failure cannot turn DMX history into a successful empty page', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
  f.delivery();
  const read = context.mock.method(f.repository, 'queryDmxShipmentHistoryPage', async () => { throw new Error(PRIVATE); });
  const result = await handleDmxStripeHistory(request({}, 'POST', 'history'), f.env, {}, {
    verifyIdentity: f.dependencies.verifyIdentity, createRepository: () => f.repository,
  });
  assert.equal(read.mock.callCount(), 1);
  assert.ok(result.response.status >= 500);
  assert.ok(!(await result.response.text()).includes(PRIVATE));
});

test('history isolates a missing checkout state row but still requires an authoritative read', async context => {
  const f = fixture(context);
  const valid = 'cs_test_valid_neighbor';
  for (const [deliveryId, sessionId] of [[42, SESSION], [43, valid]] as const) {
    f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId }, sessionId);
    f.delivery({ deliveryId, stripeCheckoutSessionId: sessionId });
  }
  const batch = f.env.COMMERCE_DB.batch.bind(f.env.COMMERCE_DB);
  let invalidGuard = false;
  context.mock.method(f.env.COMMERCE_DB, 'batch', async (statements: D1PreparedStatement[]) => {
    const results = await batch<Record<string, unknown>>(statements);
    const row = results[1].results.find(row => row.document_id === SESSION);
    if (row) {
      if (invalidGuard) results[0].results[0].checkout_state_mode = 'legacy';
      else row.checkout_state_json = null;
    }
    return results;
  });
  assert.deepEqual((await f.history()).orders.map(row => row.stripeCheckoutSessionId), [valid]);
  assert.equal((await handleDmxStripeOrders(request(), f.env, {}, f.dependencies)).response.status, 503);
  invalidGuard = true;
  const result = await handleDmxStripeHistory(request({}, 'POST', 'history'), f.env, {}, { verifyIdentity: f.dependencies.verifyIdentity });
  assert.equal(result.response.status, 503);
});

test('DMX only loads deliveries for owned fulfilled checkouts in a mixed batch', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
  f.delivery();
  f.checkout({ ...createStripeCheckoutIdentity('another-buyer'), status: 'fulfilled', paymentStatus: 'paid', deliveryId: 43 }, 'cs_test_other');
  f.checkout({ status: 'processing', paymentStatus: 'paid' }, 'cs_test_paid');
  const reads = context.mock.method(f.repository, 'getMany');
  const sessionIds = ['cs_test_unknown', 'cs_test_other', SESSION, 'cs_test_paid', SESSION];
  const result = await handleDmxStripeOrders(request({ sessionIds }), f.env, {}, { ...f.dependencies, createRepository: () => f.repository });
  const orders = parseDmxStripeOrders(await result.response.json());
  assert.deepEqual(orders.map(order => [order.sessionId, order.state]), [[SESSION, 'ready_to_ship'], ['cs_test_paid', 'allocating']]);
  assert.equal(reads.mock.callCount(), 1);
  assert.deepEqual(reads.mock.calls[0].arguments[0], [commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '42')]);
  assert.deepEqual(f.d1Calls, ['batch', 'batch']);
});

test('unknown or another customer’s DMX checkout returns no order and duplicate selectors are deduplicated', async context => {
  const f = fixture(context);
  f.checkout();
  const unknown = await handleDmxStripeOrders(request({ sessionIds: ['cs_test_unknown'] }), f.env, {}, f.dependencies);
  assert.deepEqual(await unknown.response.json(), { orders: [] });
  assert.equal(f.providerCalls.length, 0);
  const other = await handleDmxStripeOrders(request(), f.env, {}, {
    ...f.dependencies,
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: 'another-buyer' }),
  });
  assert.deepEqual(await other.response.json(), { orders: [] });
  assert.equal(f.providerCalls.length, 0);
  const duplicate = await handleDmxStripeOrders(request({ sessionIds: [SESSION, SESSION] }), f.env, {}, f.dependencies);
  assert.deepEqual(await duplicate.response.json(), { orders: [{ ...initialOrder, state: 'awaiting_payment' }] });
  assert.deepEqual(f.providerCalls, [SESSION]);
  assert.deepEqual(f.d1Calls, ['batch', 'batch', 'batch']);
});

test('old unpaid DMX checkout expires only from authoritative Stripe status without persisting a mutation', async context => {
  const f = fixture(context);
  f.checkout({ createdAt: Date.now() - 7 * 24 * 60 * 60_000 });
  f.providerOverrides.status = 'expired';
  const key = commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION);
  const before = await f.repository.get(key);
  const result = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.equal(result.response.status, 200);
  assert.deepEqual(parseDmxStripeOrders(await result.response.json()), [{ ...initialOrder, state: 'expired' }]);
  assert.deepEqual(await f.repository.get(key), before);
  assert.equal(f.providerCalls.length, 1);
});

test('paid Stripe status overrides local webhook lag while an old open session remains awaiting payment', async context => {
  const f = fixture(context);
  f.checkout({ createdAt: Date.now() - 7 * 24 * 60 * 60_000 });
  const open = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await open.response.json(), { orders: [{ ...initialOrder, state: 'awaiting_payment' }] });
  f.providerOverrides.status = 'complete';
  f.providerOverrides.payment_status = 'paid';
  const paid = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await paid.response.json(), { orders: [{ ...initialOrder, state: 'allocating' }] });
  assert.equal((await f.repository.get(commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION)))?.data.status, 'created');
});

test('Stripe outages or mismatched expiry responses never expire a DMX order', async context => {
  const f = fixture(context);
  f.checkout();
  const expired = stripeSession(SESSION, { status: 'expired' });
  const attempts: Array<() => Promise<{ session: Stripe.Checkout.Session; stripe: Stripe }>> = [
    async () => { throw new Error(`${PRIVATE} provider failed`); },
    ...[
      { id: 'cs_test_wrong_order' }, { livemode: true }, { currency: 'eur' }, { amount_subtotal: 100 },
      { metadata: { ...expired.metadata, quantity: '1' } },
      { metadata: { ...expired.metadata, controllerAddress: `0x${'66'.repeat(20)}` } },
      { metadata: { ...expired.metadata, owner: 'anonymous:other', authSubject: 'other' } },
      { metadata: { ...expired.metadata, dropId: 'other_drop' } },
      { payment_status: 'paid' },
    ].map(overrides => async () => ({ session: { ...expired, ...overrides } as Stripe.Checkout.Session, stripe: {} as Stripe })),
  ];
  for (const fetchSession of attempts) {
    const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies, fetchSession });
    assert.equal(result.response.status, 200);
    const body = await result.response.text();
    assert.ok(body.includes('unavailable'));
    assert.ok(!body.includes('expired'));
    assert.ok(!body.includes(PRIVATE));
  }
});

test('locally paid DMX orders skip Stripe lookup and preserve paid visibility during provider outages', async context => {
  const f = fixture(context);
  f.checkout({ status: 'processing', paymentStatus: 'paid' });
  const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies,
    fetchSession: async () => { throw new Error('Paid order must not read Stripe'); } });
  assert.deepEqual(await result.response.json(), { orders: [{ ...initialOrder, state: 'allocating' }] });
});

test('a paid provider response must match the frozen line-item price before reporting allocation', async context => {
  const f = fixture(context);
  f.checkout();
  f.providerOverrides.status = 'complete';
  f.providerOverrides.payment_status = 'paid';
  const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies,
    fetchLineItems: async () => ({ data: [{ quantity: 2, currency: 'usd', price: { unit_amount: 200 } }],
      has_more: false } as Awaited<ReturnType<typeof fetchStripeCheckoutLineItems>>) });
  assert.equal(result.response.status, 200);
  const body = await result.response.text();
  assert.ok(!body.includes('allocating'));
  assert.ok(!body.includes('expired'));
});

test('DMX Stripe status reads cap concurrency and stop dispatching after the request deadline', async context => {
  const f = fixture(context);
  const ids = Array.from({ length: 20 }, (_, index) => `cs_test_batch_${index}`);
  for (const id of ids) f.checkout({}, id);
  let active = 0;
  let maxActive = 0;
  let calls = 0;
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const firstBatch = new Promise<void>(resolve => { started = resolve; });
  const response = handleDmxStripeOrders(request({ sessionIds: ids }), f.env, {}, { ...f.dependencies,
    fetchSession: async id => {
      active++;
      calls++;
      maxActive = Math.max(maxActive, active);
      if (calls === 4) started();
      await gate;
      active--;
      return { session: stripeSession(id), stripe: {} as Stripe };
    } });
  await firstBatch;
  assert.equal(calls, 4);
  release();
  assert.equal((await response).response.status, 200);
  assert.equal(calls, 20);
  assert.equal(maxActive, 4);

  calls = 0;
  const deadline = await handleDmxStripeOrders(request({ sessionIds: ids }), f.env, {}, { ...f.dependencies, timeoutMs: 20,
    fetchSession: async () => { calls++; return new Promise<never>(() => {}); } });
  assert.equal(deadline.response.status, 200);
  assert.equal(calls, 4);
  const pending = parseDmxStripeOrders(await deadline.response.json());
  assert.equal(pending.length, 20);
  assert.ok(pending.every(order => order.state === 'unavailable'));
});

test('an unavailable unpaid lookup cannot hide verified paid orders or manual review', async context => {
  const f = fixture(context);
  f.checkout({}, 'cs_test_unpaid');
  f.checkout({ status: 'processing', paymentStatus: 'paid' }, 'cs_test_paid');
  f.checkout({ status: 'fulfillment_failed', paymentStatus: 'paid' }, 'cs_test_review');
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
  f.delivery();
  for (const timeout of [false, true]) {
    const result = await handleDmxStripeOrders(request({ sessionIds: ['cs_test_unpaid', 'cs_test_paid', 'cs_test_review', SESSION] }),
      f.env, {}, { ...f.dependencies, timeoutMs: 100,
        fetchSession: async () => { if (timeout) return new Promise<never>(() => {}); throw new Error(PRIVATE); } });
    assert.equal(result.response.status, 200);
    const body = await result.response.text();
    assert.ok(!body.includes(PRIVATE));
    assert.deepEqual(parseDmxStripeOrders(JSON.parse(body)).map(order => order.state),
      ['unavailable', 'allocating', 'manual_review', 'ready_to_ship']);
  }
});

test('recoverable allocation attention remains visible and advertises automatic retries', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfillment_pending', paymentStatus: 'paid', dmxAllocationAttention: true });
  const result = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(parseDmxStripeOrders(await result.response.json()), [
    { ...initialOrder, state: 'manual_review', retrying: true },
  ]);
  assert.equal(f.providerCalls.length, 0);
  assert.equal(f.previewCalls.length, 0);
});

test('paid order previews follow current mined assignments without changing checkout or fulfillment records', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfillment_pending', paymentStatus: 'paid' });
  const key = commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION);
  const before = await f.repository.get(key);
  let cards: number[] | null = [17, 23];
  let reads = 0;
  const dependencies = { ...f.dependencies, readPreview: async (_env: unknown, input: DmxStripeAllocationInput) => {
    reads++;
    assert.deepEqual(input, { ...DMX, sessionId: SESSION, quantity: 2 });
    return cards;
  } };
  for (const current of [[17, 23], null, [41, 77]]) {
    cards = current;
    const result = await handleDmxStripeOrders(request(), f.env, {}, dependencies);
    assert.equal(result.response.status, 200);
    assert.deepEqual(parseDmxStripeOrders(await result.response.json()), [{ ...initialOrder, state: 'allocating',
      ...(current ? { assignment: 'provisional', provisionalCardIds: current } : {}) }]);
    assert.deepEqual(await f.repository.get(key), before);
    assert.equal(await f.repository.get(commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '42')), null);
  }
  assert.equal(reads, 3);
  assert.equal(f.providerCalls.length, 0);
});

test('preview reads require the owning guest and verified paid status', async context => {
  const f = fixture(context);
  f.checkout();
  const preview = async (_env: unknown, input: DmxStripeAllocationInput) => {
    f.previewCalls.push(input);
    return [17, 23];
  };
  const dependencies = { ...f.dependencies, readPreview: preview };
  const unpaid = await handleDmxStripeOrders(request(), f.env, {}, dependencies);
  assert.deepEqual(parseDmxStripeOrders(await unpaid.response.json()), [{ ...initialOrder, state: 'awaiting_payment' }]);
  assert.equal(f.previewCalls.length, 0);
  const foreign = await handleDmxStripeOrders(request(), f.env, {}, { ...dependencies,
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: 'different-buyer' }) });
  assert.deepEqual(await foreign.response.json(), { orders: [] });
  assert.equal(f.previewCalls.length, 0);
  f.providerOverrides.status = 'complete';
  f.providerOverrides.payment_status = 'paid';
  const paid = await handleDmxStripeOrders(request(), f.env, {}, dependencies);
  assert.deepEqual(parseDmxStripeOrders(await paid.response.json()), [{ ...initialOrder, assignment: 'provisional',
    state: 'allocating', provisionalCardIds: [17, 23] }]);
  assert.equal(f.previewCalls.length, 1);
  assert.equal((await f.repository.get(commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION)))?.data.status, 'created');
});

test('preview outages omit only provisional cards and preserve payment confirmation', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfillment_pending', paymentStatus: 'paid' });
  const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies,
    readPreview: async () => { throw new Error(`${PRIVATE} ${RAW}`); } });
  assert.equal(result.response.status, 200);
  assert.deepEqual(await result.response.json(), { orders: [{ ...initialOrder, state: 'allocating' }] });
});

test('preview reads share a short timeout and stop dispatching without delaying paid orders indefinitely', async context => {
  const f = fixture(context);
  const ids = Array.from({ length: 20 }, (_, index) => `cs_test_preview_${index}`);
  for (const id of ids) f.checkout({ status: 'processing', paymentStatus: 'paid' }, id);
  let reads = 0;
  const result = await handleDmxStripeOrders(request({ sessionIds: ids }), f.env, {}, { ...f.dependencies,
    previewTimeoutMs: 20, readPreview: async () => { reads++; return new Promise<never>(() => {}); } });
  assert.equal(result.response.status, 200);
  assert.equal(reads, 4);
  const orders = parseDmxStripeOrders(await result.response.json());
  assert.equal(orders.length, 20);
  assert.ok(orders.every(order => order.state === 'allocating' && !order.provisionalCardIds && !order.delivery));
});

test('DMX customer orders reject staff identities and unauthenticated access', async context => {
  const f = fixture(context);
  f.checkout();
  const staff = await handleDmxStripeOrders(request(), f.env, {}, {
    verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz' }),
  });
  assert.equal(staff.response.status, 403);
  const unauthenticated = await handleDmxStripeOrders(request(), f.env, {}, {
    verifyIdentity: async () => { throw new RequestIdentityError('invalid-token'); },
  });
  assert.equal(unauthenticated.response.status, 401);
});

test('DMX customer order request validation runs before authentication or data reads', async context => {
  const f = fixture(context);
  const never = async () => { throw new Error('Validation must run first'); };
  const invalid = [null, [], {}, { sessionIds: 'not-an-array' }, { sessionIds: ['cs_live_order'] },
    { sessionIds: [SESSION], owner: SUBJECT }, { sessionIds: Array.from({ length: 21 }, (_, index) => `cs_test_${index}`) }];
  for (const body of invalid) {
    const result = await handleDmxStripeOrders(request(body), f.env, {}, { verifyIdentity: never });
    assert.equal(result.response.status, 400);
  }
  const method = await handleDmxStripeOrders(request(undefined, 'GET'), f.env, {}, { verifyIdentity: never });
  assert.equal(method.response.status, 405);
});

test('DMX customer order failures do not leak provider or stored sensitive errors', async context => {
  const f = fixture(context);
  const failed = context.mock.method(f.repository.stripeCheckouts, 'getDmxCheckouts', async () => { throw new Error(`${RAW} ${PRIVATE} ${ADDRESS}`); });
  const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies,
    createRepository: () => f.repository,
  });
  failed.mock.restore();
  assert.ok(result.response.status >= 500);
  const body = await result.response.text();
  for (const secret of [RAW, PRIVATE, ADDRESS]) assert.ok(!body.includes(secret));
  f.checkout({ quantity: 1.5 });
  const invalid = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.ok(invalid.response.status >= 500);
  assert.ok(!(await invalid.response.text()).includes('Invalid stored DMX quantity'));
});

test('fulfilled DMX checkouts remain allocating when their shipment is missing or belongs to another session', async context => {
  const f = fixture(context);
  f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
  const missing = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  const disputed = { orders: [{ ...initialOrder, state: 'allocating', assignment: 'disputed' }] };
  assert.deepEqual(await missing.response.json(), disputed);
  f.delivery({ stripeCheckoutSessionId: 'cs_test_other' });
  const other = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await other.response.json(), disputed);
  assert.deepEqual(f.previewCalls, []);
  assert.deepEqual(f.providerCalls, []);
  assert.deepEqual(await f.history(), { orders: [], nextCursor: null });
});

test('DMX customer shipment projection rejects cross-owner or cross-drop stored links', async context => {
  for (const mismatch of [{ ...createStripeCheckoutIdentity('another-buyer') }, { dropId: 'another_drop' }]) {
    const f = fixture(context);
    f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
    f.delivery(mismatch);
    const result = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
    assert.deepEqual(await result.response.json(), { orders: [{ ...initialOrder, state: 'allocating', assignment: 'disputed' }] });
    assert.deepEqual(f.previewCalls, []);
    assert.deepEqual(await f.history(), { orders: [], nextCursor: null });
  }
});

test('inconsistent DMX quantities, metadata, order hashes and proofs suppress both shipments and allocation previews', async context => {
  const f = fixture(context);
  const proof = (sessionId: string) => ({
    ...DMX, cardIds: [17, 23], orderId: dmxAllocationOrderId({ ...DMX, sessionId, quantity: 2 }),
    blockNumber: 123, blockHash: `0x${'11'.repeat(32)}`, transactionHash: `0x${'22'.repeat(32)}`,
  });
  const invalid = {
    cs_test_quantity: { quantity: 1 },
    cs_test_metadata: { metadataIds: [23, 17] },
    cs_test_short: { items: [{ kind: 'dude', refId: 17 }] },
    cs_test_duplicate: { items: [{ kind: 'dude', refId: 17 }, { kind: 'dude', refId: 17 }] },
    cs_test_malformed: { items: [{ kind: 'dude', refId: 17 }, { kind: 'dude', refId: 23 }, {}] },
    cs_test_hash: { offchainOrderHash: stripeCheckoutSessionOrderHash('cs_test_another_order', false).toString('hex'), dmx: proof('cs_test_hash') },
    cs_test_mode: { offchainOrderHash: stripeCheckoutSessionOrderHash('cs_test_mode', true).toString('hex') },
    cs_test_proof: { dmx: proof('cs_test_another_order') },
    cs_test_reordered: { dmx: { ...proof('cs_test_reordered'), cardIds: [23, 17] } },
    cs_test_controller: { dmx: { ...proof('cs_test_controller'), controllerAddress: `0x${'66'.repeat(20)}` } },
  };
  const sessionIds = Object.entries(invalid).map(([sessionId, change], index) => {
    const deliveryId = index + 10;
    f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId }, sessionId, 3);
    f.delivery({ deliveryId, stripeCheckoutSessionId: sessionId, ...change }, 5);
    return sessionId;
  });
  const { response } = await handleDmxStripeOrders(request({ sessionIds }), f.env, {}, f.dependencies);
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { orders: sessionIds.map(sessionId => ({
    sessionId, quantity: 2, state: 'allocating', assignment: 'disputed', revision: { checkout: 3, delivery: 5 },
  })) });
  assert.deepEqual(await f.history(), { orders: [], nextCursor: null,
    disputes: sessionIds.toReversed().map(sessionId => ({sessionId, revision: {checkout: 3, delivery: 5}})) });
  assert.deepEqual(f.previewCalls, []);
  assert.deepEqual(f.providerCalls, []);
});

test('a corrected checkout revision releases the matching shipment without a delivery write', async context => {
  const f = fixture(context);
  const resolved = { status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42, metadataIds: [17, 23] };
  f.delivery({ quantity: 2, metadataIds: resolved.metadataIds }, 4);
  f.checkout({ ...resolved, metadataIds: [17, 24] }, SESSION, 8);
  const mismatch = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await mismatch.response.json(), { orders: [{
    ...initialOrder, state: 'allocating', assignment: 'disputed', revision: { checkout: 8, delivery: 4 },
  }] });
  assert.deepEqual(await f.history(), { orders: [], nextCursor: null,
    disputes: [{sessionId: SESSION, revision: {checkout: 8, delivery: 4}}] });
  f.checkout(resolved, SESSION, 9);
  const corrected = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  const [order] = parseDmxStripeOrders(await corrected.response.json());
  assert.equal(order.assignment, 'confirmed');
  assert.deepEqual(order.revision, { checkout: 9, delivery: 4 });
  assert.deepEqual(await f.history(), { orders: [{ ...order.delivery, orderRevision: order.revision }], nextCursor: null });
  assert.deepEqual(f.previewCalls, []);
});
