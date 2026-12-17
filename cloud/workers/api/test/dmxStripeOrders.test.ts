import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type Stripe from 'stripe';
import { DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE } from '../../../../shared/ethereum/dmxStripe.ts';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { parseDmxStripeOrders } from '../../../../shared/ethereum/dmxStripeOrders.ts';
import { buildStripeCheckoutSessionMetadata, createStripeCheckoutIdentity } from '../../../../shared/stripeCheckoutSession.ts';
import type { fetchStripeCheckoutLineItems } from '../src/stripeCheckout/service.ts';
import type { DmxStripeAllocationInput } from '../src/dmxStripeAllocation.ts';
import { commerceKeys, D1CommerceRepository } from '../src/commerceRepository.ts';
import { handleDmxStripeOrders } from '../src/dmxStripeOrders.ts';
import { RequestIdentityError } from '../src/requestIdentity.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';

const SUBJECT = 'dmx-order-buyer';
const SESSION = 'cs_test_dmx_order';
const PRIVATE = 'private-original-nfc-code';
const RAW = 'private-signed-transaction';
const ADDRESS = 'private-recipient-address';
const DMX = { chainId: 11155111 as const, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: `0x${'55'.repeat(20)}` };

function stripeSession(sessionId: string, overrides: Partial<Stripe.Checkout.Session> = {}) {
  return { id: sessionId, mode: 'payment', status: 'open', payment_status: 'unpaid', livemode: false,
    currency: 'usd', amount_subtotal: 200, amount_total: 200, automatic_tax: { enabled: true, status: 'complete' },
    metadata: buildStripeCheckoutSessionMetadata({ dropId: DMX_STRIPE_DROP_ID,
      identity: createStripeCheckoutIdentity(SUBJECT), quantity: 2, dmx: DMX }),
    ...overrides,
  } as Stripe.Checkout.Session;
}

function request(body: unknown = { sessionIds: [SESSION] }, method = 'POST') {
  return new Request('https://api.mons.shop/checkout/dmx/orders', { method,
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
  const checkout = (data: Record<string, unknown> = {}, sessionId = SESSION) => seedCommerceDocument(harness, {
    key: commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, sessionId), data: {
      ...createStripeCheckoutIdentity(SUBJECT), dropId: DMX_STRIPE_DROP_ID, sessionId,
      fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE, quantity: 2, status: 'created', livemode: false,
      dmx: DMX, currency: 'usd', unitAmountCents: 100,
      privateClaimCode: PRIVATE, rawTransaction: RAW, addressSnapshot: { email: 'private@example.com', full: ADDRESS },
      ...data,
    },
  });
  const delivery = (data: Record<string, unknown> = {}) => seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, String(data.deliveryId ?? 42)), data: {
      ...createStripeCheckoutIdentity(SUBJECT), dropId: DMX_STRIPE_DROP_ID, deliveryId: 42,
      source: 'stripe_offchain', fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE,
      status: 'ready_to_ship', stripeCheckoutSessionId: SESSION,
      items: [{ kind: 'dude', refId: 17 }, { kind: 'dude', refId: 23 }],
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://tracking.example.com/order/42',
      createdAt: 100, processedAt: 200, fulfillmentUpdatedAt: 300,
      privateClaimCode: PRIVATE, rawTransaction: RAW, addressSnapshot: { email: 'private@example.com', full: ADDRESS },
      ...data,
    },
  });
  return { env, repository, dependencies, checkout, delivery, providerOverrides, providerCalls, previewCalls, d1Calls };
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
  assert.deepEqual(parsed.map(order => [order.quantity, order.state]), [
    [2, 'awaiting_payment'], [2, 'allocating'], [2, 'manual_review'], [2, 'ready_to_ship'],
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
  assert.deepEqual(reads.mock.calls[1].arguments[0], [commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '42')]);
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
  assert.deepEqual(await duplicate.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'awaiting_payment' }] });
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
  assert.deepEqual(parseDmxStripeOrders(await result.response.json()), [{ sessionId: SESSION, quantity: 2, state: 'expired' }]);
  assert.deepEqual(await f.repository.get(key), before);
  assert.equal(f.providerCalls.length, 1);
});

test('paid Stripe status overrides local webhook lag while an old open session remains awaiting payment', async context => {
  const f = fixture(context);
  f.checkout({ createdAt: Date.now() - 7 * 24 * 60 * 60_000 });
  const open = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await open.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'awaiting_payment' }] });
  f.providerOverrides.status = 'complete';
  f.providerOverrides.payment_status = 'paid';
  const paid = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await paid.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'allocating' }] });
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
  assert.deepEqual(await result.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'allocating' }] });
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
    { sessionId: SESSION, quantity: 2, state: 'manual_review', retrying: true },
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
    assert.deepEqual(parseDmxStripeOrders(await result.response.json()), [{ sessionId: SESSION, quantity: 2, state: 'allocating',
      ...(current ? { provisionalCardIds: current } : {}) }]);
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
  assert.deepEqual(parseDmxStripeOrders(await unpaid.response.json()), [{ sessionId: SESSION, quantity: 2, state: 'awaiting_payment' }]);
  assert.equal(f.previewCalls.length, 0);
  const foreign = await handleDmxStripeOrders(request(), f.env, {}, { ...dependencies,
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: 'different-buyer' }) });
  assert.deepEqual(await foreign.response.json(), { orders: [] });
  assert.equal(f.previewCalls.length, 0);
  f.providerOverrides.status = 'complete';
  f.providerOverrides.payment_status = 'paid';
  const paid = await handleDmxStripeOrders(request(), f.env, {}, dependencies);
  assert.deepEqual(parseDmxStripeOrders(await paid.response.json()), [{ sessionId: SESSION, quantity: 2,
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
  assert.deepEqual(await result.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'allocating' }] });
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
  const result = await handleDmxStripeOrders(request(), f.env, {}, { ...f.dependencies,
    createRepository: () => ({ getMany: async () => { throw new Error(`${RAW} ${PRIVATE} ${ADDRESS}`); } }),
  });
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
  assert.deepEqual(await missing.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'allocating' }] });
  f.delivery({ stripeCheckoutSessionId: 'cs_test_other' });
  const other = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
  assert.deepEqual(await other.response.json(), { orders: [{ sessionId: SESSION, quantity: 2, state: 'allocating' }] });
});

test('DMX customer shipment projection rejects cross-owner or cross-drop stored links', async context => {
  for (const mismatch of [{ ...createStripeCheckoutIdentity('another-buyer') }, { dropId: 'another_drop' }]) {
    const f = fixture(context);
    f.checkout({ status: 'fulfilled', paymentStatus: 'paid', deliveryId: 42 });
    f.delivery(mismatch);
    const result = await handleDmxStripeOrders(request(), f.env, {}, f.dependencies);
    const body = await result.response.json() as { orders?: Array<{ delivery?: unknown }> };
    assert.equal(body.orders?.[0]?.delivery, undefined);
  }
});
