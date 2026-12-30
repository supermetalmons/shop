import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type Stripe from 'stripe';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { ethereumSignerAddress } from '../../../../shared/ethereum/crypto.ts';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE, DMX_STRIPE_PRICE_CHANGED, DMX_STRIPE_QUOTE_HEADER,
  resolveDmxStripeCheckoutProduct } from '../../../../shared/ethereum/dmxStripe.ts';
import { createStripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.ts';
import { STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES, buildStripeCheckoutDocument, buildStripeCheckoutSessionMetadata,
  createStripeCheckoutIdentity, createStripeCheckoutSessionCore } from '../../../../shared/stripeCheckoutSession.ts';
import { resolveStripeWebhookAction, stripeWebhookTransition } from '../../../../shared/stripeWebhook.ts';
import { commerceKeys, D1CommerceRepository } from '../src/commerceRepository.ts';
import { dmxAllocationOrderId, type DmxStripeAllocationResult } from '../src/dmxStripeAllocation.ts';
import { mergeAnonymousStripeOwnerBatch } from '../src/profileCommerceStore.ts';
import { handleStripeCheckoutSession } from '../src/stripeCheckout.ts';
import { processStripeCheckoutFulfillmentJob } from '../src/stripeCheckoutFulfillment.ts';
import { reconcileStaleStripeFulfillments, STRIPE_FULFILLMENT_REQUEUE_AFTER_MS } from '../src/stripeCheckoutReconciliation.ts';
import { processDmxStripeCheckoutFulfillment } from '../src/stripeCheckout/dmxFulfillment.ts';
import { stripeCheckoutJsonObject } from '../src/stripeCheckout/commerce.ts';
import { StripeCheckoutFulfillmentError, StripeCheckoutFulfillmentPendingError } from '../src/stripeCheckout/errors.ts';
import { stripeClientForKey } from '../src/stripeCheckout/provider.ts';
import { applyStripeCheckoutWebhook } from '../src/stripeCheckout/sessionStore.ts';
import {
  markDmxStripeAllocationAttention,
  recordStripeCheckoutRetryableFulfillmentError,
  startStripeCheckoutFulfillmentDocument,
} from '../src/stripeCheckout/store.ts';
import { fetchStripeCheckoutSession } from '../src/stripeCheckout/service.ts';
import type { fetchStripeCheckoutLineItems } from '../src/stripeCheckout/service.ts';
import { stripeCheckoutManualReviewSessionId, stripeCheckoutManualReviewSummary } from '../src/stripeCheckout/readModel.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import { notificationQueue } from './deliveryStoreTestSupport.ts';

const SESSION_ID = 'cs_test_dmx_order';
const SUBJECT = 'dmx-buyer';
const IDENTITY = createStripeCheckoutIdentity(SUBJECT);
const DMX = { chainId: 11155111 as const, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: `0x${'55'.repeat(20)}` };
const PRODUCT = resolveDmxStripeCheckoutProduct({ ...DMX, enabled: 'true' })!;
const KEY = commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION_ID);
const PROOF = { cardIds: [17, 23], orderId: dmxAllocationOrderId({ ...DMX, sessionId: SESSION_ID, quantity: 2 }), transactionHash: `0x${'77'.repeat(32)}`,
  blockNumber: 50, blockHash: `0x${'88'.repeat(32)}` };

function document() {
  return buildStripeCheckoutDocument({ ...IDENTITY, dmx: DMX, dropId: DMX_STRIPE_DROP_ID, sessionId: SESSION_ID,
    quantity: 2, unitAmountCents: 100, createdAt: 100, updatedAt: 100 });
}

function session() {
  return { id: SESSION_ID, mode: 'payment', payment_status: 'paid', livemode: false,
    currency: 'usd', amount_subtotal: 200, amount_total: 200, automatic_tax: { enabled: true, status: 'complete' },
    metadata: buildStripeCheckoutSessionMetadata({ dropId: DMX_STRIPE_DROP_ID, identity: IDENTITY, quantity: 2, dmx: DMX }),
    customer_details: { email: 'buyer@example.com' },
    collected_information: { shipping_details: { name: 'Buyer', address: { line1: '1 Main Street', city: 'Yerevan', country: 'AM' } } },
  } as Stripe.Checkout.Session & { metadata: Record<string, string> };
}

function fixture(context: TestContext, status: 'created' | 'fulfillment_pending' = 'fulfillment_pending') {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  seedCommerceDocument(harness, { key: KEY, data: stripeCheckoutJsonObject({ ...document(), status }) });
  const commerce = { repository, nowMs: () => 1000, signal: new AbortController().signal };
  return { harness, repository, commerce };
}

function fulfillment(context: TestContext, result: DmxStripeAllocationResult) {
  const state = fixture(context);
  let allocationCalls = 0;
  const paid = session();
  const args = {
    commerce: state.commerce, sessionId: SESSION_ID, signal: state.commerce.signal, apiKeys: ['sk_test_test'],
    encryptAddress: () => ({ encrypted: 'encrypted-address', hint: 'AM' }),
    requestAllocation: async (input: unknown) => {
      allocationCalls++;
      assert.deepEqual(input, { ...DMX, sessionId: SESSION_ID, quantity: 2 });
      return result;
    },
    isAlreadyExistsError: () => false,
    summarizeError: (error: unknown) => error instanceof Error ? { name: error.name, message: error.message } : String(error),
    fetchSession: async () => ({ session: paid, stripe: {} as Stripe }),
    fetchLineItems: async () => ({ data: [{ quantity: 2, currency: 'usd', price: { unit_amount: 100 }, amount_subtotal: 200 }],
      has_more: false } as Awaited<ReturnType<typeof fetchStripeCheckoutLineItems>>),
  };
  return { ...state, args, paid, allocationCalls: () => allocationCalls };
}

for (const quote of [undefined, '100', '125', '']) test(`anonymous DMX checkout enforces the supplied unit price (${JSON.stringify(quote) ?? 'legacy client'})`, async context => {
  const { harness } = fixture(context);
  let created = 0;
  const request = new Request('https://api.mons.shop/checkout/session', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop', ...(quote !== undefined && { [DMX_STRIPE_QUOTE_HEADER]: quote }) },
    body: JSON.stringify({ dropId: DMX_STRIPE_DROP_ID, quantity: 2, returnUrl: 'https://mons.shop/divination_machina_x_testnet' }) });
  const result = await handleStripeCheckoutSession(request, {
    COMMERCE_DB: harness.db, OPS_DB: harness.db, HELIUS_API_KEY: '', COSIGNER_SECRET: '',
    ADDRESS_DECRYPTION_SECRET: Buffer.alloc(32, 1).toString('base64'), STRIPE_SECRET_KEY: 'sk_test_key',
    STRIPE_RESTRICTED_KEY: '', STRIPE_SECRET_KEY_LIVE: '', STRIPE_RESTRICTED_KEY_LIVE: '',
  }, {}, {
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: SUBJECT }),
    getDrop: () => PRODUCT,
    resolveAuthWalletBinding: async () => { throw new Error('DMX must not resolve a Solana wallet'); },
    loadDmxSaleConfig: async () => ({ saleOpen: true, remaining: 10, maxQuantity: 15 }),
    requireDmxFulfillmentPrerequisites: () => {},
    loadOnchainConfig: async () => { throw new Error('DMX must not read Solana config'); },
    createProviderSession: async input => {
      created++;
      assert.equal(input.unitAmountCents, 100);
      assert.equal(input.quantity, 2);
      assert.deepEqual(input.allowedCountries, STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES);
      assert.equal(input.metadata.owner, `anonymous:${SUBJECT}`);
      assert.equal(input.metadata.fulfillmentMode, DMX_STRIPE_FULFILLMENT_MODE);
      return { id: 'cs_test_created', url: 'https://checkout.stripe.com/pay', livemode: false };
    },
  });
  if (quote !== undefined && quote !== '100') {
    assert.equal(result.response.status, 409);
    assert.equal((await result.response.json() as {error: {message: string}}).error.message, DMX_STRIPE_PRICE_CHANGED);
    assert.equal(created, 0);
    return;
  }
  assert.equal(result.response.status, 200);
  assert.equal(created, 1);
  const stored = await new D1CommerceRepository(harness.db).get(commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, 'cs_test_created'));
  assert.equal(stored?.data.ownerKind, 'anonymous');
  assert.deepEqual(stored?.data.dmx, DMX);
  assert.equal(harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'delivery_order'").get()!.n, 0);
});

test('DMX checkout refuses disabled admission, excessive quantities, variants, and live responses', async () => {
  const base = { identity: IDENTITY, body: { dropId: DMX_STRIPE_DROP_ID, quantity: 2 } };
  const deps = { getDrop: () => PRODUCT, loadOnchainConfig: async () => { throw new Error('Solana'); },
    requireFulfillmentPrerequisites: () => { throw new Error('Solana'); },
    loadDmxSaleConfig: async () => ({ saleOpen: true, remaining: 100, maxQuantity: 15 }),
    requireDmxFulfillmentPrerequisites: () => {}, persistCheckout: async () => {},
    createProviderSession: async () => ({ id: SESSION_ID, url: 'https://checkout.stripe.com/pay', livemode: false }) };
  await assert.rejects(createStripeCheckoutSessionCore(base, { ...deps, getDrop: () => ({ ...PRODUCT, enabled: false }) }), /unavailable/);
  await assert.rejects(createStripeCheckoutSessionCore(base, { ...deps,
    getDrop: () => ({ ...PRODUCT, collectionAddress: `0x${'44'.repeat(20)}` }) }), /unavailable/);
  await assert.rejects(createStripeCheckoutSessionCore({ ...base, body: { ...base.body, quantity: 16 } }, deps), /quantity/);
  await assert.rejects(createStripeCheckoutSessionCore({ ...base, body: { ...base.body, variantKey: 'size' } }, deps), /variants/);
  await assert.rejects(createStripeCheckoutSessionCore(base, { ...deps,
    createProviderSession: async () => ({ id: 'cs_live_wrong', url: 'https://checkout.stripe.com/pay', livemode: true }) }), /mode/);
});

test('DMX checkout rejects a staff identity instead of converting it into a customer owner', async context => {
  const { harness } = fixture(context);
  const request = new Request('https://api.mons.shop/checkout/session', { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' },
    body: JSON.stringify({ dropId: DMX_STRIPE_DROP_ID, quantity: 1 }) });
  const result = await handleStripeCheckoutSession(request, {
    COMMERCE_DB: harness.db, HELIUS_API_KEY: '', COSIGNER_SECRET: '', ADDRESS_DECRYPTION_SECRET: '',
    STRIPE_SECRET_KEY: '', STRIPE_RESTRICTED_KEY: '', STRIPE_SECRET_KEY_LIVE: '', STRIPE_RESTRICTED_KEY_LIVE: '',
  }, {}, {
    verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz' }),
    getDrop: () => { throw new Error('Staff identity must be rejected before product resolution'); },
  });
  assert.equal(result.response.status, 401);
});

test('DMX admission requires an allocation binding and matching onchain operator before creating a payment', async context => {
  for (const mode of ['missing-binding', 'wrong-operator', 'shared-relayer', 'ready']) {
    const { harness } = fixture(context);
    const allocatorSecret = '01'.repeat(32);
    const operator = mode === 'wrong-operator' ? DMX.collectionAddress : ethereumSignerAddress(allocatorSecret);
    const values = new Map<string, string>([
      [encodeCall('allocationOperator()', [], []), encodeAbi(['address'], [operator])],
      [encodeCall('collection()', [], []), encodeAbi(['address'], [DMX.collectionAddress])],
      [encodeCall('owner()', [], []), encodeAbi(['address'], [DMX.controllerAddress])],
      [encodeCall('PRICE()', [], []), encodeAbi(['uint256'], [1000n])],
      [encodeCall('MAX_QUANTITY()', [], []), encodeAbi(['uint256'], [15n])],
      [encodeCall('remaining()', [], []), encodeAbi(['uint256'], [10n])],
      [encodeCall('saleOpen()', [], []), encodeAbi(['bool'], [true])],
      [encodeCall('mintingPaused()', [], []), encodeAbi(['bool'], [false])],
    ]);
    let payments = 0;
    const request = new Request('https://api.mons.shop/checkout/session', { method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' },
      body: JSON.stringify({ dropId: DMX_STRIPE_DROP_ID, quantity: 2 }) });
    const result = await handleStripeCheckoutSession(request, {
      COMMERCE_DB: harness.db, HELIUS_API_KEY: '', COSIGNER_SECRET: '', ALCHEMY_MI_NOTE_API_KEY: 'test-key',
      ADDRESS_DECRYPTION_SECRET: Buffer.alloc(32, 1).toString('base64'), STRIPE_SECRET_KEY: 'sk_test_key',
      STRIPE_RESTRICTED_KEY: '', STRIPE_SECRET_KEY_LIVE: '', STRIPE_RESTRICTED_KEY_LIVE: '',
      ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET: allocatorSecret,
      ...(mode === 'shared-relayer' ? { ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET: allocatorSecret } : {}),
      ...(mode !== 'missing-binding' ? { DMX_STRIPE_ALLOCATOR: {} as Env['DMX_STRIPE_ALLOCATOR'] } : {}),
    }, {}, {
      verifyIdentity: async () => ({ kind: 'anonymous', authSubject: SUBJECT }), getDrop: () => PRODUCT,
      providerFetch: async (_input, init) => {
        const payload = JSON.parse(String(init?.body));
        const reply = (call: { id: number; method: string; params: Array<{ data: string }> }) => {
          const result = call.method === 'eth_chainId' ? '0xaa36a7' : call.method === 'eth_getBlockByNumber'
            ? { number: '0x32', hash: PROOF.blockHash } : values.get(call.params[0].data);
          assert.notEqual(result, undefined, call.method);
          return { jsonrpc: '2.0', id: call.id, result };
        };
        return new Response(JSON.stringify(Array.isArray(payload) ? payload.map(reply) : reply(payload)), {
          headers: { 'Content-Type': 'application/json' },
        });
      },
      createProviderSession: async () => {
        payments++;
        return { id: 'cs_test_readiness', url: 'https://checkout.stripe.com/pay', livemode: false };
      },
    });
    assert.equal(payments, mode === 'ready' ? 1 : 0, mode);
    assert.equal(result.response.status, mode === 'ready' ? 200 : 409, mode);
  }
});

test('DMX paid webhook uses shared transition and binds exact deployment and owner', () => {
  const paid = session();
  const event = { id: 'evt_dmx', type: 'checkout.session.completed', data: { object: paid } };
  const action = resolveStripeWebhookAction(event, () => PRODUCT);
  assert.equal(action.kind, 'enqueue');
  if (action.kind !== 'enqueue') throw new Error('Expected enqueue');
  assert.equal(stripeWebhookTransition(document(), action).outcome, 'queued');
  paid.metadata.controllerAddress = `0x${'99'.repeat(20)}`;
  const mismatched = resolveStripeWebhookAction(event, () => PRODUCT);
  if (mismatched.kind !== 'enqueue') throw new Error('Expected enqueue');
  assert.throws(() => stripeWebhookTransition(document(), mismatched), /deployment/);
  paid.metadata.controllerAddress = DMX.controllerAddress;
  paid.metadata.owner = 'anonymous:someone-else';
  paid.metadata.authSubject = 'someone-else';
  assert.throws(() => stripeWebhookTransition(document(), action), /owner/);
});

test('finalized DMX allocation creates one physical order and outbox without minting receipts or generating claim codes', async context => {
  const state = fulfillment(context, { status: 'ready', ...PROOF });
  const result = await processDmxStripeCheckoutFulfillment(state.args);
  assert.equal(result.status, 'fulfilled');
  if (result.status !== 'fulfilled' || !result.deliveryId) throw new Error('Expected delivery');
  const order = await state.repository.get(commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, String(result.deliveryId)));
  assert.equal(order?.data.status, 'ready_to_ship');
  assert.equal(order?.data.ownerKind, 'anonymous');
  assert.equal(order?.data.receiptsMinted, 0);
  assert.deepEqual(order?.data.receiptTxs, []);
  assert.deepEqual(order?.data.items, PROOF.cardIds.map(refId => ({ kind: 'dude', refId })));
  assert.deepEqual(order?.data.dmx, { ...DMX, ...PROOF });
  assert.equal(order?.data.receiptOwner, undefined);
  assert.equal(order?.data.stripeReceiptClaim, undefined);
  assert.equal(order?.data.stripeReceiptClaimsByBoxId, undefined);
  assert.equal(state.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'claim_code'").get()!.n, 0);
  const outbox = await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal');
  assert.equal(outbox?.outcome, 'fulfilled');
  assert.deepEqual(outbox?.entries.map(entry => entry.kind), ['buyer_order_received', 'shipper_ready_to_ship']);
  assert.equal((await processDmxStripeCheckoutFulfillment(state.args)).status, 'ignored');
  assert.equal(state.allocationCalls(), 1);
});

test('scheduled DMX fulfillment releases its lease, survives a missed event and rechecks Stripe before publishing once', async context => {
  const { harness, repository, commerce } = fixture(context, 'created');
  context.mock.method(console, 'log', () => {});
  const paid = session();
  const action = resolveStripeWebhookAction({ id: 'evt_dmx_paid', type: 'checkout.session.async_payment_succeeded',
    data: { object: paid } }, () => PRODUCT);
  assert.equal(action.kind, 'enqueue');
  await applyStripeCheckoutWebhook(action, commerce);
  const job = createStripeCheckoutFulfillmentJobV1({ dropId: action.dropId, sessionId: action.sessionId,
    stripeEventId: action.eventId, stripeEventType: action.eventType, enqueuedAtMs: 1000 });
  const apiKey = 'sk_test_dmx_scheduled';
  const stripe = await stripeClientForKey(apiKey, 'test');
  const retrieve = context.mock.method(stripe.checkout.sessions, 'retrieve', async () => paid);
  const items = context.mock.method(stripe.checkout.sessions, 'listLineItems', async () => ({
    data: [{ quantity: 2, currency: 'usd', price: { unit_amount: 100 } }], has_more: false,
  }));
  let allocation: DmxStripeAllocationResult = { status: 'pending', fulfillmentScheduled: true };
  const allocate = context.mock.fn(async () => allocation);
  const emails = notificationQueue();
  const sendEmails = context.mock.method(emails, 'sendBatch');
  const env = {
    COMMERCE_DB: harness.db, HELIUS_API_KEY: '', COSIGNER_SECRET: '', NOTIFICATION_EMAIL_QUEUE: emails,
    ADDRESS_DECRYPTION_SECRET: Buffer.alloc(32, 1).toString('base64'), STRIPE_SECRET_KEY: apiKey,
    STRIPE_RESTRICTED_KEY: '', STRIPE_SECRET_KEY_LIVE: '', STRIPE_RESTRICTED_KEY_LIVE: '',
    DMX_STRIPE_ALLOCATOR: { getByName: () => ({ allocate }) },
  };
  await assert.rejects(processStripeCheckoutFulfillmentJob(job, env, commerce.signal, { treatRetryableFailureAsTerminal: true }),
    (error: unknown) => error instanceof StripeCheckoutFulfillmentPendingError && error.fulfillmentScheduled);
  assert.equal(retrieve.mock.callCount(), 1);
  assert.equal(items.mock.callCount(), 1);
  assert.deepEqual(allocate.mock.calls.map(call => call.arguments), [[{ ...DMX, sessionId: SESSION_ID, quantity: 2 }, job]]);
  const pending = (await repository.get(KEY))!.data;
  assert.equal(pending.status, 'fulfillment_pending');
  assert.equal(pending.processingAttemptId, undefined);
  assert.equal(pending.processingLeaseExpiresAt, undefined);
  assert.equal(pending.manualRefundReviewRequired, undefined);
  assert.equal(await repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
  assert.equal(sendEmails.mock.callCount(), 0);
  const deliveries = () => harness.database.prepare(
    "SELECT count(*) AS n FROM commerce_documents WHERE document_kind='delivery_order'").get()!.n;
  assert.equal(deliveries(), 0);

  const queue = notificationQueue();
  const send = context.mock.method(queue, 'send');
  const due = Number(pending.updatedAt) + STRIPE_FULFILLMENT_REQUEUE_AFTER_MS;
  const recover = (now: number) => reconcileStaleStripeFulfillments({ COMMERCE_DB: harness.db, STRIPE_FULFILLMENT_QUEUE: queue },
    commerce.signal, { nowMs: () => now, log: () => {} });
  assert.equal((await recover(due - 1)).completed, 0);
  assert.equal((await recover(due)).completed, 1);
  const continuation = { ...job, enqueuedAtMs: due };
  assert.deepEqual(send.mock.calls.map(call => call.arguments[0]), [continuation]);
  allocation = { status: 'ready', ...PROOF };
  assert.equal((await processStripeCheckoutFulfillmentJob(continuation, env, commerce.signal)).fulfillment.status, 'fulfilled');
  assert.equal((await processStripeCheckoutFulfillmentJob(continuation, env, commerce.signal)).fulfillment.status, 'ignored');
  assert.equal(retrieve.mock.callCount(), 2);
  assert.equal(items.mock.callCount(), 2);
  assert.equal(allocate.mock.callCount(), 2);
  assert.equal(deliveries(), 1);
  assert.equal(sendEmails.mock.callCount(), 1);
});

test('a DMX fulfillment cannot use a finalized proof from a different paid session', async context => {
  const orderId = dmxAllocationOrderId({ ...DMX, sessionId: 'cs_test_other_order', quantity: 2 });
  const state = fulfillment(context, { status: 'ready', ...PROOF, orderId });
  await assert.rejects(processDmxStripeCheckoutFulfillment(state.args), /proof needs reconciliation/);
  assert.equal((await state.repository.get(KEY))?.data.status, 'fulfillment_pending');
  assert.equal((await state.repository.get(KEY))?.data.deliveryId, undefined);
  assert.equal(await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
});

test('a scheduled DMX continuation stops before publishing if Stripe no longer confirms payment', async context => {
  const state = fulfillment(context, { status: 'ready', ...PROOF });
  await assert.rejects(processDmxStripeCheckoutFulfillment({ ...state.args,
    requestAllocation: async () => ({ status: 'pending', fulfillmentScheduled: true }),
  }), StripeCheckoutFulfillmentPendingError);
  state.paid.payment_status = 'unpaid';
  assert.equal((await processDmxStripeCheckoutFulfillment(state.args)).status, 'failed');
  assert.equal(state.allocationCalls(), 0);
  assert.equal((await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'))?.outcome, 'manual_review');
  assert.equal((await state.repository.get(KEY))?.data.deliveryId, undefined);
});

test('legacy pending DMX allocation defers without an inline retry even at the normal terminal queue attempt', async context => {
  const state = fulfillment(context, { status: 'pending' });
  const lineItems = context.mock.method(state.args, 'fetchLineItems');
  await assert.rejects(processDmxStripeCheckoutFulfillment({ ...state.args, treatRetryableFailureAsTerminal: true }),
    (error: unknown) => error instanceof StripeCheckoutFulfillmentPendingError && error.fulfillmentScheduled === false);
  assert.equal(lineItems.mock.callCount(), 1);
  assert.equal(state.allocationCalls(), 1);
  const checkout = await state.repository.get(KEY);
  assert.equal(checkout?.data.status, 'fulfillment_pending');
  assert.equal(checkout?.data.lastRetryableFulfillmentAttempt, 1);
  assert.equal(checkout?.data.processingAttemptId, undefined);
  assert.equal(checkout?.data.processingLeaseExpiresAt, undefined);
  assert.equal(checkout?.data.manualRefundReviewRequired, undefined);
  assert.equal(await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
});

test('a transient DMX failure still retries inline and counts both attempts if the allocation is then pending', async context => {
  const state = fulfillment(context, { status: 'pending' });
  const lineItems = context.mock.method(state.args, 'fetchLineItems');
  lineItems.mock.mockImplementationOnce(async () => { throw new Error('Stripe unavailable'); });
  await assert.rejects(processDmxStripeCheckoutFulfillment(state.args), StripeCheckoutFulfillmentPendingError);
  assert.equal(lineItems.mock.callCount(), 2);
  assert.equal(state.allocationCalls(), 1);
  const checkout = await state.repository.get(KEY);
  assert.equal(checkout?.data.status, 'fulfillment_pending');
  assert.equal(checkout?.data.lastRetryableFulfillmentAttempt, 2);
});

test('DMX attention survives a lease handoff and duplicate webhook without accepting late writes', async context => {
  const { commerce, repository } = fixture(context, 'created');
  const action = resolveStripeWebhookAction({ id: 'evt_dmx_paid', type: 'checkout.session.completed',
    data: { object: session() } }, () => PRODUCT);
  assert.equal(action.kind, 'enqueue');
  assert.equal((await applyStripeCheckoutWebhook(action, commerce)).outcome, 'queued');
  const start = async () => {
    const result = await startStripeCheckoutFulfillmentDocument({
      commerce, checkoutKey: KEY, dropId: DMX_STRIPE_DROP_ID, sessionId: SESSION_ID, nowMs: commerce.nowMs(),
    });
    assert.ok(result.started);
    return result.processingAttemptId;
  };
  const first = await start();
  assert.equal(await markDmxStripeAllocationAttention(commerce, KEY, first, 'Repair required'), true);
  const lease = (await repository.get(KEY))!.data.processingLeaseExpiresAt;
  assert.ok(typeof lease === 'number');
  commerce.nowMs = () => lease;
  const second = await start();
  assert.equal((await applyStripeCheckoutWebhook(action, commerce)).outcome, 'already_pending');
  const current = await repository.get(KEY);
  assert.ok(current);
  assert.equal(current.data.status, 'processing');
  assert.equal(current.data.processingAttemptId, second);
  assert.equal(current.data.processingAttemptCount, 2);
  assert.deepEqual(current.data.stripeWebhookEventIds, [action.eventId]);
  assert.equal(current.data.dmxAllocationAttention, true);
  assert.equal(current.data.manualRefundReviewRequired, true);
  assert.equal(current.data.manualRefundReviewReason, 'dmx_allocation_activation_attention');
  assert.deepEqual(current.data.lastFulfillmentError, { code: 'failed-precondition', message: 'Repair required' });
  assert.equal(await markDmxStripeAllocationAttention(commerce, KEY, first, 'Late attention'), false);
  assert.equal(await recordStripeCheckoutRetryableFulfillmentError({
    commerce, checkoutKey: KEY, processingAttemptId: first, attempt: 1, retryDelayMs: 1000,
    err: new Error('Late retry'), summarizeError: String,
  }), 'stale');
  assert.deepEqual(await repository.get(KEY), current);
  assert.equal(await repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
});

test('activation attention is visible to staff while retaining retries and clears after repair', async context => {
  const state = fulfillment(context, { status: 'attention', reason: 'The original card credential needs repair.', fulfillmentScheduled: true });
  for (let retry = 0; retry < 2; retry++) {
    await assert.rejects(processDmxStripeCheckoutFulfillment(state.args),
      (error: unknown) => error instanceof StripeCheckoutFulfillmentPendingError && error.fulfillmentScheduled);
    assert.equal(state.allocationCalls(), retry + 1);
    const checkout = (await state.repository.get(KEY))!;
    assert.equal(checkout.data.status, 'fulfillment_pending');
    assert.equal(checkout.data.lastRetryableFulfillmentAttempt, 1);
    assert.equal(checkout.data.dmxAllocationAttention, true);
    assert.equal(checkout.data.manualRefundReviewRequired, true);
    assert.equal(stripeCheckoutManualReviewSessionId(checkout), SESSION_ID);
    assert.equal(stripeCheckoutManualReviewSummary({ document: checkout, session: state.paid,
      canViewSensitiveAddress: false, dropId: DMX_STRIPE_DROP_ID, sessionId: SESSION_ID })?.errorMessage,
    'The original card credential needs repair.');
    assert.equal((await state.repository.queryManualReviewCheckouts({ dropId: DMX_STRIPE_DROP_ID, limit: 20 })).length, 1);
    assert.equal(await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
  }
  const result = await processDmxStripeCheckoutFulfillment({ ...state.args,
    requestAllocation: async () => ({ status: 'ready' as const, ...PROOF }) });
  assert.equal(result.status, 'fulfilled');
  const repaired = (await state.repository.get(KEY))!;
  assert.equal(repaired.data.dmxAllocationAttention, undefined);
  assert.equal(repaired.data.manualRefundReviewRequired, undefined);
  assert.equal((await state.repository.queryManualReviewCheckouts({ dropId: DMX_STRIPE_DROP_ID, limit: 20 })).length, 0);
  assert.equal((await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'))?.outcome, 'fulfilled');
});

test('allocator timeouts and opaque RPC failures keep the same paid order retryable at queue exhaustion', async context => {
  for (const failure of [new DOMException('RPC timeout', 'TimeoutError'), new Error('opaque private binding failure')]) {
    const state = fulfillment(context, { status: 'ready', ...PROOF });
    let unavailable = true;
    const allocations = new Set<string>();
    const requests: string[] = [];
    const args = { ...state.args, treatRetryableFailureAsTerminal: true,
      requestAllocation: async (input: Parameters<typeof state.args.requestAllocation>[0]) => {
        const identity = JSON.stringify(input);
        requests.push(identity);
        allocations.add(identity);
        if (unavailable) throw failure;
        return { status: 'ready' as const, ...PROOF };
      } };
    await assert.rejects(processDmxStripeCheckoutFulfillment(args), /still being reconciled/);
    const pending = await state.repository.get(KEY);
    assert.equal(pending?.data.status, 'fulfillment_pending');
    assert.equal(pending?.data.manualRefundReviewRequired, undefined);
    assert.ok(!JSON.stringify(pending?.data).includes('opaque private binding failure'));
    assert.equal(await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
    unavailable = false;
    assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'fulfilled');
    assert.equal(allocations.size, 1);
    assert.ok(requests.length > 1);
    assert.equal(state.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'delivery_order'").get()!.n, 1);
    assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'ignored');
    assert.equal(allocations.size, 1);
  }
});

test('post-allocation Commerce outage remains retryable at queue exhaustion and publishes one shipment after recovery', async context => {
  const state = fulfillment(context, { status: 'ready', ...PROOF });
  const allocations = new Set<string>();
  const args = { ...state.args, treatRetryableFailureAsTerminal: true,
    requestAllocation: async (input: Parameters<typeof state.args.requestAllocation>[0]) => {
      allocations.add(JSON.stringify(input));
      return { status: 'ready' as const, ...PROOF };
    } };
  state.harness.database.exec(`CREATE TRIGGER simulated_shipment_outage BEFORE INSERT ON commerce_documents
    WHEN NEW.document_kind='delivery_order' BEGIN SELECT RAISE(ABORT, 'opaque storage outage'); END`);
  await assert.rejects(processDmxStripeCheckoutFulfillment(args), /publication is still being reconciled/);
  const pending = await state.repository.get(KEY);
  assert.equal(pending?.data.status, 'fulfillment_pending');
  assert.equal(pending?.data.manualRefundReviewRequired, undefined);
  assert.equal(await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
  assert.equal(state.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'delivery_order'").get()!.n, 0);
  state.harness.database.exec('DROP TRIGGER simulated_shipment_outage');
  assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'fulfilled');
  assert.equal(allocations.size, 1);
  assert.equal(state.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'delivery_order'").get()!.n, 1);
  assert.equal((await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'))?.outcome, 'fulfilled');
  assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'ignored');
  assert.equal(allocations.size, 1);
});

test('provider access and encryption outages after allocation admission recover the same paid order', async context => {
  for (const providerFailure of ['missing-key', 'rejected-key', 'line-item-access']) {
    const state = fulfillment(context, { status: 'ready', ...PROOF });
    let phase: 'admitted' | 'provider-outage' | 'encryption-outage' | 'ready' = 'admitted';
    const allocations = new Set<string>();
    let allocationRequests = 0;
    const args = { ...state.args, treatRetryableFailureAsTerminal: true,
      requestAllocation: async (input: Parameters<typeof state.args.requestAllocation>[0]) => {
        allocationRequests++;
        assert.deepEqual(input, { ...DMX, sessionId: SESSION_ID, quantity: 2 });
        allocations.add(JSON.stringify(input));
        return phase === 'ready' ? { status: 'ready' as const, ...PROOF } : { status: 'pending' as const };
      },
      fetchSession: async () => {
        if (phase === 'provider-outage' && providerFailure === 'missing-key') {
          return fetchStripeCheckoutSession(SESSION_ID, [], 'test', state.args.signal);
        }
        if (phase === 'provider-outage' && providerFailure === 'rejected-key') {
          throw new StripeCheckoutFulfillmentError('failed-precondition', 'Stripe test key was rejected by Stripe.');
        }
        return state.args.fetchSession();
      },
      fetchLineItems: async () => {
        if (phase === 'provider-outage' && providerFailure === 'line-item-access') {
          throw Object.assign(new Error('private Stripe access detail'), { type: 'StripeAuthenticationError', statusCode: 401 });
        }
        return state.args.fetchLineItems();
      },
      encryptAddress: () => {
        if (phase === 'encryption-outage') {
          throw new StripeCheckoutFulfillmentError('unavailable', 'ADDRESS_DECRYPTION_SECRET is not configured for Stripe fulfillment');
        }
        return state.args.encryptAddress();
      },
    };
    await assert.rejects(processDmxStripeCheckoutFulfillment(args), StripeCheckoutFulfillmentPendingError);
    const requestsBeforeOutages = allocationRequests;
    for (const nextPhase of ['provider-outage', 'encryption-outage'] as const) {
      phase = nextPhase;
      await assert.rejects(processDmxStripeCheckoutFulfillment(args), /temporarily unavailable/);
      const checkout = await state.repository.get(KEY);
      assert.equal(checkout?.data.status, 'fulfillment_pending');
      assert.equal(checkout?.data.manualRefundReviewRequired, undefined);
      assert.equal(await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'), null);
      assert.equal(allocationRequests, requestsBeforeOutages);
      assert.ok(!JSON.stringify(checkout?.data).includes('private Stripe access detail'));
    }
    phase = 'ready';
    assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'fulfilled');
    assert.equal(allocations.size, 1);
    assert.equal(state.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'delivery_order'").get()!.n, 1);
    assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'ignored');
  }
});

test('invalid customer shipping data still requires manual review before allocation', async context => {
  const state = fulfillment(context, { status: 'ready', ...PROOF });
  state.paid.collected_information = null;
  assert.equal((await processDmxStripeCheckoutFulfillment({ ...state.args, treatRetryableFailureAsTerminal: true })).status, 'failed');
  assert.equal(state.allocationCalls(), 0);
  assert.equal((await state.repository.get(KEY))?.data.manualRefundReviewRequired, true);
});

test('unavailable DMX inventory after payment enters shared manual review without a delivery', async context => {
  const state = fulfillment(context, { status: 'failed', reason: 'No cards remain for this paid order.' });
  assert.equal((await processDmxStripeCheckoutFulfillment(state.args)).status, 'failed');
  assert.equal((await state.repository.get(KEY))?.data.manualRefundReviewRequired, true);
  assert.equal((await state.repository.notificationOutbox.get(KEY.path, 'stripe_terminal'))?.outcome, 'manual_review');
  assert.equal(state.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind = 'delivery_order'").get()!.n, 0);
});

test('DMX refuses an unpaid provider session before allocation', async context => {
  const state = fulfillment(context, { status: 'ready', ...PROOF });
  state.paid.payment_status = 'unpaid';
  assert.equal((await processDmxStripeCheckoutFulfillment(state.args)).status, 'failed');
  assert.equal(state.allocationCalls(), 0);
});

test('Solana owner reconciliation leaves DMX physical orders anonymous', async context => {
  const { harness, repository, commerce } = fixture(context);
  const dmxKey = commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '1');
  const solanaKey = commerceKeys.deliveryOrder('card_nft_binder_devnet', '2');
  for (const key of [dmxKey, solanaKey]) seedCommerceDocument(harness, { key,
    data: { ...IDENTITY, dropId: key.dropId, deliveryId: Number(key.documentId), source: 'stripe_offchain', status: 'ready_to_ship' } });
  assert.equal(await mergeAnonymousStripeOwnerBatch({ common: commerce, authSubject: SUBJECT, wallet: 'linked-wallet' }), 1);
  assert.equal((await repository.get(dmxKey))?.data.owner, IDENTITY.owner);
  assert.equal((await repository.get(solanaKey))?.data.owner, 'linked-wallet');
});
