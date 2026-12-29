import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type Stripe from 'stripe';
import { keccak256, parseTransaction, toHex, type Hex } from 'viem';
import v2 from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with { type: 'json' };
import { privateKeyToAccount } from 'viem/accounts';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import {STRIPE_CHECKOUT_OPERATION_HEADER, STRIPE_CHECKOUT_RETRY_HEADER, STRIPE_CHECKOUT_RETRY_SAME_OPERATION} from '../../../../shared/contracts.ts';
import { DMX_MAINNET_COLLECTION } from '../../../../shared/ethereum/dmxSale.ts';
import { DMX_MAINNET_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxMainnetClaimFence.ts';
import { DMX_CLAIM_FENCE } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID, DMX_STRIPE_QUOTE_HEADER, DMX_STRIPE_PRICE_CHANGED,
  dmxStripeNetwork, resolveDmxStripeCheckoutProduct, type DmxStripeAllocationResult } from '../../../../shared/ethereum/dmxStripe.ts';
import { parseDmxStripeOrders } from '../../../../shared/ethereum/dmxStripeOrders.ts';
import type { DmxShipmentPage } from '../../../../shared/ethereum/dmxShipment.ts';
import { buildStripeCheckoutDocument, buildStripeCheckoutSessionMetadata, createStripeCheckoutIdentity,
  type StripeCheckoutProviderRequest } from '../../../../shared/stripeCheckoutSession.ts';
import { resolveStripeWebhookAction, stripeWebhookTransition } from '../../../../shared/stripeWebhook.ts';
import { commerceKeys, D1CommerceRepository } from '../src/commerceRepository.ts';
import { dmxAllocationOrderId, requestDmxStripeAllocation, validateDmxAllocationInput } from '../src/dmxStripeAllocation.ts';
import {recoverDmxCheckout} from '../src/dmxCheckoutAdmission.ts';
import { createDmxAllocationChain, validateDmxAllocationTransaction } from '../src/dmxStripeAllocationChain.ts';
import type { DmxAllocationJob } from '../src/dmxStripeAllocationStore.ts';
import { handleDmxStripeOrders } from '../src/dmxStripeOrders.ts';
import { handleDmxStripeHistory } from '../src/dmxStripeHistory.ts';
import { mergeAnonymousStripeOwnerBatch } from '../src/profileCommerceStore.ts';
import { handleStripeCheckoutSession } from '../src/stripeCheckout.ts';
import {stripeClientForKey} from '../src/stripeCheckout/provider.ts';
import { stripeCheckoutJsonObject } from '../src/stripeCheckout/commerce.ts';
import { processDmxStripeCheckoutFulfillment } from '../src/stripeCheckout/dmxFulfillment.ts';
import { StripeCheckoutFulfillmentPendingError } from '../src/stripeCheckout/errors.ts';
import type { fetchStripeCheckoutLineItems } from '../src/stripeCheckout/service.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import {loadApiWorkerIndex} from './cloudflareWorkersTestLoader.ts';

const DROP = DMX_MAINNET_STRIPE_DROP_ID;
const SUBJECT = 'mainnet-dmx-buyer';
const IDENTITY = createStripeCheckoutIdentity(SUBJECT);
const SESSION = 'cs_live_dmx_mainnet';
const CONTROLLER = `0x${'55'.repeat(20)}`;
const DMX = { chainId: 1 as const, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: CONTROLLER };
const IDS = DMX_MAINNET_CLAIM_FENCE_IDS.slice(0, 2);
const SECRET = `0x${'01'.repeat(32)}` as Hex;
const ACCOUNT = privateKeyToAccount(SECRET);
const HASH = `0x${'88'.repeat(32)}`;
const PROOF = { cardIds: IDS, orderId: dmxAllocationOrderId({ ...DMX, sessionId: SESSION, quantity: IDS.length }), transactionHash: `0x${'77'.repeat(32)}`,
  blockNumber: 50, blockHash: HASH };

function request(path: string, body: unknown) {
  return new Request(`https://api.mons.shop${path}`, { method: 'POST',
    headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' }, body: JSON.stringify(body) });
}

function document() {
  return buildStripeCheckoutDocument({ ...IDENTITY, dmx: DMX, dropId: DROP, sessionId: SESSION,
    quantity: 2, unitAmountCents: 20000, livemode: true, createdAt: 100, updatedAt: 100 });
}

function session() {
  return { id: SESSION, mode: 'payment', status: 'complete', payment_status: 'paid', livemode: true,
    currency: 'usd', amount_subtotal: 40000, amount_total: 44000, automatic_tax: { enabled: true, status: 'complete' },
    metadata: buildStripeCheckoutSessionMetadata({ dropId: DROP, identity: IDENTITY, quantity: 2, dmx: DMX }),
    customer_details: { email: 'buyer@example.com' },
    collected_information: { shipping_details: { name: 'Buyer', address: { line1: '1 Main Street', city: 'Yerevan', country: 'AM' } } },
  } as Stripe.Checkout.Session & { metadata: Record<string, string> };
}

function fixture(context: TestContext) {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const commerce = { repository, nowMs: () => 1000, signal: new AbortController().signal };
  const env = { COMMERCE_DB: harness.db, HELIUS_API_KEY: '', COSIGNER_SECRET: '',
    OPS_DB: {prepare: () => ({first: async () => 0})} as unknown as D1Database,
    ADDRESS_DECRYPTION_SECRET: Buffer.alloc(32, 1).toString('base64'), ALCHEMY_MI_NOTE_API_KEY: 'test-key',
    STRIPE_SECRET_KEY: 'sk_test_separate', STRIPE_RESTRICTED_KEY: '',
    STRIPE_SECRET_KEY_LIVE: 'sk_live_mainnet', STRIPE_RESTRICTED_KEY_LIVE: '',
    ETHEREUM_TAROT_MAINNET_CONTRACT_ADDRESS: DMX.collectionAddress,
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: CONTROLLER, ETHEREUM_DMX_MAINNET_SALE_VERSION: '3', ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET: SECRET,
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: '1', ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '19900',
    ETHEREUM_DMX_MAINNET_MAX_ALLOCATION_FEE_WEI: '1500000000000000',
    DMX_STRIPE_ALLOCATOR: {getByName: (name: string) => {
      assert.equal(name, 'dmx-stripe:1');
      return {checkoutReadiness: async (input: {controllerAddress: string; quantity: number; orderId: string}) => {
        assert.equal(input.controllerAddress, CONTROLLER);
        assert.equal(input.quantity, 2);
        assert.match(input.orderId, /^0x[0-9a-f]{64}$/);
        return {ready: true};
      }};
    }} as unknown as Env['DMX_STRIPE_ALLOCATOR'],
  };
  return { harness, repository, commerce, env };
}

test('mainnet DMX product defaults to USD199 and requires its own collection and live sessions', () => {
  const product = resolveDmxStripeCheckoutProduct(DMX)!;
  assert.equal(product.dropId, DROP);
  assert.equal(product.unitAmountCents, 19900);
  assert.equal(product.enabled, false);
  assert.equal(resolveDmxStripeCheckoutProduct({ ...DMX, collectionAddress: DMX_CLAIM_FENCE.collection }), null);
  assert.equal(resolveDmxStripeCheckoutProduct({ ...DMX, chainId: 11155111 }), null);
  assert.throws(() => buildStripeCheckoutDocument({ ...document(), sessionId: 'cs_test_wrong' }), /identity/);
  assert.throws(() => buildStripeCheckoutDocument({ ...document(), livemode: false }), /identity/);
  assert.throws(() => validateDmxAllocationInput({ ...DMX, sessionId: 'cs_test_wrong', quantity: 2 }), /Invalid/);
  assert.equal(dmxStripeNetwork(11155111).dropId, DMX_STRIPE_DROP_ID);
});

test('mainnet disabled admission and a closed controller never create a Stripe provider session', async context => {
  const f = fixture(context);
  for (const enabled of [undefined, 'false', 'true']) {
    let sessions = 0;
    const result = await handleStripeCheckoutSession(request('/checkout/session', { dropId: DROP, quantity: 2 }), {
      ...f.env, ...(enabled === undefined ? {} : { ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: enabled }),
    }, {}, {
      verifyIdentity: async () => ({ kind: 'anonymous', authSubject: SUBJECT }),
      loadDmxSaleConfig: async () => ({ saleOpen: false, remaining: 499, maxQuantity: 15 }),
      createProviderSession: async () => { sessions++; throw new Error('Closed checkout reached Stripe'); },
    });
    assert.equal(result.response.status, 409);
    assert.equal(sessions, 0);
  }
});

test('new mainnet checkout never contacts Stripe when allocator gas or nonce admission fails', async context => {
  const f = fixture(context);
  let creates = 0;
  for (const [reason, message] of [
    ['funding', 'Card checkout is waiting for Ethereum gas funding.'],
    ['fees', 'DMX allocation fees are temporarily too high.'],
    ['unavailable', 'DMX allocation is temporarily unavailable.'],
  ]) {
    const result = await handleStripeCheckoutSession(request('/checkout/session', {dropId: DROP, quantity: 15}), {
      ...f.env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true', DMX_STRIPE_ALLOCATOR: {getByName: () => ({
        checkoutReadiness: async (input: {quantity: number}) => {assert.equal(input.quantity, 15); return {ready: false, reason};},
      })} as unknown as Env['DMX_STRIPE_ALLOCATOR'],
    }, {}, {
      verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
      loadDmxSaleConfig: async () => ({saleOpen: true, remaining: 499, maxQuantity: 15}),
      createProviderSession: async () => { ++creates; throw new Error('Unfunded checkout reached Stripe'); },
    });
    assert.equal(result.response.status, 503);
    assert.equal(result.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), STRIPE_CHECKOUT_RETRY_SAME_OPERATION);
    assert.deepEqual((await result.response.json() as {error: unknown}).error, {code: 'unavailable', message});
  }
  assert.equal(creates, 0);
});

test('allocator admission reconciles the signed nonce and outstanding fees without reserving a nonce or signing', async () => {
  const {DmxStripeAllocatorObject} = await loadApiWorkerIndex();
  let pending = '1', outstanding = '99', acknowledged = true, checks = 0, changedDuringCheck = false;
  const target = {
    chainId: 1,
    chain: {
      address: () => ACCOUNT.address,
      nonce: async () => ({latest: '0', pending}),
      checkCheckout: async (_input: unknown, amount: string) => {
        assert.equal(amount, '99');
        checks++;
        if (changedDuringCheck) outstanding = '105';
      },
    },
    store: {account: () => ({address: ACCOUNT.address, nextNonce: '1'}), hasUnacknowledgedTransaction: () => !acknowledged,
      outstandingFeeWei: () => outstanding},
  };
  const check = () => Reflect.apply(DmxStripeAllocatorObject.prototype.checkoutReadiness, target,
    [{controllerAddress: CONTROLLER, quantity: 1, orderId: HASH}]);
  assert.deepEqual(await check(), {ready: true});
  acknowledged = false;
  assert.deepEqual(await check(), {ready: false, reason: 'unavailable'});
  acknowledged = true;
  pending = '2';
  assert.deepEqual(await check(), {ready: false, reason: 'unavailable'});
  assert.equal(checks, 1);
  pending = '1';
  changedDuringCheck = true;
  assert.deepEqual(await check(), {ready: false, reason: 'unavailable'});
  assert.equal(checks, 2);
});

test('a persisted live session replays only for the same buyer, operation and redirect, including a completed payment', async context => {
  const f = fixture(context);
  Object.assign(f.env, {ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true'});
  const operationId = crypto.randomUUID();
  const identity = {owner: IDENTITY.owner, ownerKind: 'anonymous' as const, authSubject: SUBJECT};
  const successUrl = 'https://mons.shop/divination_machina_x?stripe_checkout=success&session_id={CHECKOUT_SESSION_ID}';
  const input = {product: resolveDmxStripeCheckoutProduct({...DMX, enabled: 'true'})!, operationId, identity, quantity: 2, successUrl,
    cancelUrl: 'https://mons.shop/divination_machina_x?stripe_checkout=cancel'};
  seedCommerceDocument(f.harness, {key: commerceKeys.stripeCheckout(DROP, SESSION), data: stripeCheckoutJsonObject({...document(), operationId})});
  const existing = {...session(), status: 'open' as Stripe.Checkout.Session.Status, url: 'https://checkout.stripe.com/c/pay/known',
    client_reference_id: `${operationId}:${identity.owner}:${DROP}`, success_url: successUrl, cancel_url: input.cancelUrl};
  const read = async () => ({session: existing, stripe: {} as Stripe});
  const signal = new AbortController().signal;
  assert.equal((await recoverDmxCheckout(f.env, input, signal, read))?.url, existing.url);
  const disabled = {...input, product: {...input.product, enabled: false}};
  await assert.rejects(recoverDmxCheckout(f.env, disabled, signal, read), /unavailable/);
  assert.equal((await recoverDmxCheckout(f.env, {...input, expectedUnitAmountCents: '20000'}, signal, read))?.url, existing.url);
  await assert.rejects(recoverDmxCheckout(f.env, {...input, expectedUnitAmountCents: '19900'}, signal, read), {message: DMX_STRIPE_PRICE_CHANGED});
  assert.equal(await recoverDmxCheckout(f.env, {...input, operationId: crypto.randomUUID()}, signal, read), null);
  assert.equal(await recoverDmxCheckout(f.env, {...input, identity: {...identity, owner: 'anonymous:another'}}, signal, read), null);
  await assert.rejects(recoverDmxCheckout(f.env, {...input, quantity: 1}, signal, read), /different card order/);
  await assert.rejects(recoverDmxCheckout(f.env, {...input, successUrl: successUrl + '&other=1'}, signal, read), /different card order/);
  existing.status = 'complete';
  assert.equal((await recoverDmxCheckout(f.env, disabled, signal, read))?.url, successUrl.replace('{CHECKOUT_SESSION_ID}', SESSION));
  assert.equal((await recoverDmxCheckout(f.env, input, signal, read))?.url, successUrl.replace('{CHECKOUT_SESSION_ID}', SESSION));
  assert.equal((await recoverDmxCheckout(f.env, {...input, expectedUnitAmountCents: '19900'}, signal, read))?.url,
    successUrl.replace('{CHECKOUT_SESSION_ID}', SESSION));
  existing.status = 'expired';
  await assert.rejects(recoverDmxCheckout(f.env, input, signal, read), /expired/);
});

for (const [origin, explicit] of [
  ['http://localhost:5173', true],
  ['http://127.0.0.1:5173', true],
  ['http://localhost:5173', false],
] as const) {
  test(`completed DMX replay on ${origin} uses the ${explicit ? 'requested return URL' : 'origin fallback'}`, async context => {
    const {env, harness} = fixture(context);
    const operationId = crypto.randomUUID();
    const returnUrl = explicit ? `${origin}/${DROP}?dmx_checkout=${operationId}` : undefined;
    const prefix = returnUrl ? `${returnUrl}&` : `${origin}/?`;
    const req = request('/checkout/session', {dropId: DROP, quantity: 2, returnUrl});
    req.headers.set('Origin', origin);
    req.headers.set(STRIPE_CHECKOUT_OPERATION_HEADER, operationId);
    seedCommerceDocument(harness, {key: commerceKeys.stripeCheckout(DROP, SESSION), data: stripeCheckoutJsonObject({...document(), operationId})});
    const stripe = await stripeClientForKey(env.STRIPE_SECRET_KEY_LIVE, 'live');
    context.mock.method(stripe.checkout.sessions, 'retrieve', async () => ({
      ...session(), client_reference_id: `${operationId}:${IDENTITY.owner}:${DROP}`,
      success_url: `${prefix}stripe_checkout=success&session_id={CHECKOUT_SESSION_ID}`,
      cancel_url: `${prefix}stripe_checkout=cancel`,
    }));
    const {response} = await handleStripeCheckoutSession(req, env, {}, {
      verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
      createProviderSession: async () => assert.fail('A completed checkout must not create another session'),
    });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
    assert.deepEqual(await response.json(), {id: SESSION, livemode: true, url: `${prefix}stripe_checkout=success&session_id=${SESSION}`});
  });
}

test('a fresh provider session cannot use an HTTP completion URL even on localhost', async context => {
  const {env} = fixture(context);
  const origin = 'http://localhost:5173';
  const req = request('/checkout/session', {dropId: DROP, quantity: 2, returnUrl: `${origin}/${DROP}`});
  req.headers.set('Origin', origin);
  req.headers.set(STRIPE_CHECKOUT_OPERATION_HEADER, crypto.randomUUID());
  let writes = 0;
  const {response} = await handleStripeCheckoutSession(req, {...env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true'}, {}, {
    verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
    loadDmxSaleConfig: async () => ({saleOpen: true, remaining: 499, maxQuantity: 15}),
    createProviderSession: async ({successUrl}) => ({id: SESSION, livemode: true, url: successUrl.replace('{CHECKOUT_SESSION_ID}', SESSION)}),
    persistCheckout: async () => { writes++; },
  });
  assert.equal(response.status, 502);
  assert.equal(writes, 0);
});

test('mainnet admission preserves the Stripe operation after a failed Commerce write', async context => {
  const f = fixture(context);
  const operationId = crypto.randomUUID();
  const original = {id: SESSION, livemode: true, url: 'https://checkout.stripe.com/c/pay/original'};
  const creates: StripeCheckoutProviderRequest[] = [];
  const retryKeys: (string | null)[] = [];
  const checkout = async (admission: 'enabled' | 'paused' | 'during-check' | 'unavailable' | 'sale' | 'allocator' | 'allocator-rpc' | number, failWrite = false) => {
    let paused = admission === 'paused';
    const env = {...f.env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true',
      DMX_STRIPE_ALLOCATOR: {getByName: () => ({checkoutReadiness: async () => {
        if (admission === 'allocator-rpc') throw new Error('Allocator unavailable');
        if (admission === 'during-check') paused = true;
        return admission === 'allocator' ? {ready: false, reason: 'unavailable'} : {ready: true};
      }})} as unknown as Env['DMX_STRIPE_ALLOCATOR'],
      OPS_DB: {prepare: () => ({first: async () => {
        if (admission === 'unavailable') throw new Error('OPS is temporarily unavailable');
        return paused ? 1 : 0;
      }})} as unknown as D1Database};
    const req = request('/checkout/session', {dropId: DROP, quantity: 2,
      returnUrl: `https://mons.shop/${DROP}?dmx_checkout=${operationId}`});
    req.headers.set(STRIPE_CHECKOUT_OPERATION_HEADER, operationId);
    req.headers.set(DMX_STRIPE_QUOTE_HEADER, '19900');
    const {response} = await handleStripeCheckoutSession(req, env, {}, {
      verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
      loadDmxSaleConfig: async () => {
        if (admission === 'sale') throw new Error('Sale read failed');
        return {saleOpen: true, remaining: 499, maxQuantity: 15};
      },
      createProviderSession: typeof admission === 'number' ? undefined : async input => { creates.push(input); return original; },
      providerFetch: async (_input, init) => {
        retryKeys.push(new Headers(init?.headers).get('idempotency-key'));
        return Response.json({error: {type: 'api_error', message: 'Provider failed'}},
          {status: Number(admission), headers: {'Stripe-Should-Retry': 'false'}});
      },
      ...(failWrite && {persistCheckout: async () => { throw new Error('Commerce write failed'); }}),
    });
    return response;
  };
  const failed = await checkout('enabled', true);
  assert.equal(failed.status, 502);
  assert.equal(failed.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), STRIPE_CHECKOUT_RETRY_SAME_OPERATION);
  assert.equal(creates[0].idempotencyKey, `mons-checkout:${operationId}:${IDENTITY.ownerKind}:${IDENTITY.owner}`);
  assert.equal(await f.repository.getStripeCheckoutOperation(DROP, IDENTITY.owner, operationId), null);
  for (const [admission, status] of [['paused', 409], ['unavailable', 409], ['sale', 502], ['allocator', 503], ['allocator-rpc', 502],
    ['during-check', 409], [429, 502], [503, 502]] as const) {
    const blocked = await checkout(admission);
    assert.equal(blocked.status, status);
    assert.equal(blocked.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), STRIPE_CHECKOUT_RETRY_SAME_OPERATION);
    assert.equal(creates.length, 1);
  }
  assert.deepEqual(retryKeys, [creates[0].idempotencyKey, creates[0].idempotencyKey]);
  const recovered = await checkout('enabled');
  assert.equal(recovered.status, 200);
  assert.deepEqual(await recovered.json(), original);
  assert.equal(creates.length, 2);
  assert.deepEqual(creates[1], creates[0]);
  assert.equal((await f.repository.getStripeCheckoutOperation(DROP, IDENTITY.owner, operationId))?.data.sessionId, SESSION);
});

for (const failure of ['d1', 'admission-paused', 'admission-unavailable', 'stripe-429', 'stripe-503', 'stripe-404', 'expired', 'stale-price'] as const) {
  test(`mainnet checkout replay handles ${failure} without creating a second live session`, async context => {
    const f = fixture(context);
    let failing = false;
    const env = {...f.env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true',
      OPS_DB: {prepare: () => ({first: async () => {
        if (failing && failure === 'admission-unavailable') throw new Error('OPS is temporarily unavailable');
        return failing && failure === 'admission-paused' ? 1 : 0;
      }})} as unknown as D1Database};
    const operationId = crypto.randomUUID();
    const original = {id: SESSION, livemode: true, url: 'https://checkout.stripe.com/c/pay/original'};
    const creates: StripeCheckoutProviderRequest[] = [];
    const checkout = async (quote = '19900') => {
      const req = request('/checkout/session', {dropId: DROP, quantity: 2,
        returnUrl: `https://mons.shop/${DROP}?dmx_checkout=${operationId}`});
      req.headers.set(STRIPE_CHECKOUT_OPERATION_HEADER, operationId);
      req.headers.set(DMX_STRIPE_QUOTE_HEADER, quote);
      const {response} = await handleStripeCheckoutSession(req, env, {}, {
        verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
        loadDmxSaleConfig: async () => ({saleOpen: true, remaining: 499, maxQuantity: 15}),
        createProviderSession: async providerRequest => { creates.push(providerRequest); return original; },
      });
      return response;
    };
    const created = await checkout();
    assert.equal(created.status, 200);
    assert.deepEqual(await created.json(), original);
    assert.equal(creates.length, 1);
    assert.equal(creates[0].operationId, operationId);

    failing = true;
    const stripe = await stripeClientForKey(env.STRIPE_SECRET_KEY_LIVE, 'live');
    const retrieve = context.mock.method(stripe.checkout.sessions, 'retrieve', async (id: string) => {
      assert.equal(id, original.id);
      if (failing && failure.startsWith('stripe-')) {
        const statusCode = Number(failure.slice('stripe-'.length));
        throw Object.assign(new Error('Provider lookup failed'), {
          statusCode, type: statusCode === 404 ? 'StripeInvalidRequestError' : statusCode === 429 ? 'StripeRateLimitError' : 'StripeAPIError',
          ...(statusCode === 404 && {code: 'resource_missing'}),
        });
      }
      const {clientReferenceId, successUrl, cancelUrl, metadata} = creates[0];
      return {...original, mode: 'payment', status: failing && failure === 'expired' ? 'expired' : 'open', payment_status: 'unpaid',
        client_reference_id: clientReferenceId, success_url: successUrl, cancel_url: cancelUrl, metadata};
    });
    const failedBatch = failure === 'd1' ? context.mock.method(env.COMMERCE_DB, 'batch', async () => {
      throw new Error('D1 is temporarily unavailable');
    }) : null;
    const response = await checkout(failure === 'stale-price' ? '20000' : '19900');
    failedBatch?.mock.restore();
    assert.equal(response.ok, false);
    assert.equal(creates.length, 1);
    assert.equal(retrieve.mock.callCount(), failure === 'd1' ? 0 : 1);
    const admission = failure === 'admission-paused' || failure === 'admission-unavailable';
    if (admission || failure === 'd1' || failure === 'stripe-429' || failure === 'stripe-503') {
      assert.equal((await response.json() as {error: {code: string}}).error.code, admission ? 'failed-precondition' : 'unavailable');
      assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), STRIPE_CHECKOUT_RETRY_SAME_OPERATION);
      failing = false;
      const recovered = await checkout();
      assert.equal(recovered.status, 200);
      assert.deepEqual(await recovered.json(), original);
      assert.equal(creates.length, 1);
    } else {
      assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
      if (failure === 'stale-price') assert.equal((await response.json() as {error: {message: string}}).error.message, DMX_STRIPE_PRICE_CHANGED);
      if (failure === 'expired') assert.match((await response.json() as {error: {message: string}}).error.message, /expired/i);
    }
  });
}

test('a missing or mismatched mainnet version denies admission even when the OPS pause is clear', async context => {
  const f = fixture(context);
  let reads = 0;
  let creates = 0;
  for (const version of [undefined, '', '2', '4']) {
    for (const paused of [0, 1]) {
      const {response} = await handleStripeCheckoutSession(request('/checkout/session', {dropId: DROP, quantity: 2}), {
        ...f.env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true', ETHEREUM_DMX_MAINNET_SALE_VERSION: version,
        OPS_DB: {prepare: () => ({first: async () => { reads++; return paused; }})} as unknown as D1Database,
      }, {}, {
        verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
        loadDmxSaleConfig: async () => ({saleOpen: true, remaining: 499, maxQuantity: 15}),
        createProviderSession: async () => { creates++; throw new Error('Unexpected checkout'); },
      });
      assert.equal(response.status, 409);
    }
  }
  assert.equal(reads, 8);
  assert.equal(creates, 0);
});

async function liveCheckout(context: TestContext, {quote, owner = CONTROLLER, predecessor = v2.controller, initial = 499n}: {
  quote?: string; owner?: string; predecessor?: string; initial?: bigint;
}) {
  const f = fixture(context);
  let sessions = 0;
  const values = new Map<string, string>([
    [encodeCall('allocationOperator()', [], []), encodeAbi(['address'], [ACCOUNT.address])],
    [encodeCall('collection()', [], []), encodeAbi(['address'], [DMX.collectionAddress])],
    [encodeCall('owner()', [], []), encodeAbi(['address'], [owner])],
    [encodeCall('predecessor()', [], []), encodeAbi(['address'], [predecessor])],
    [encodeCall('initialCount()', [], []), encodeAbi(['uint256'], [initial])],
    [encodeCall('PRICE()', [], []), encodeAbi(['uint256'], [130000000000000000n])],
    [encodeCall('MAX_QUANTITY()', [], []), encodeAbi(['uint256'], [15n])],
    [encodeCall('remaining()', [], []), encodeAbi(['uint256'], [499n])],
    [encodeCall('saleOpen()', [], []), encodeAbi(['bool'], [true])],
    [encodeCall('mintingPaused()', [], []), encodeAbi(['bool'], [false])],
  ]);
  const checkout = request('/checkout/session', { dropId: DROP, quantity: 2, returnUrl: 'https://mons.shop/divination_machina_x' });
  if (quote) checkout.headers.set(DMX_STRIPE_QUOTE_HEADER, quote);
  const result = await handleStripeCheckoutSession(checkout, { ...f.env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true' }, {}, {
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: SUBJECT }),
    providerFetch: async (_input, init) => {
      const payload = JSON.parse(String(init?.body));
      const reply = (call: { id: number; method: string; params: Array<{ data: string }> }) => {
        const result = call.method === 'eth_chainId' ? '0x1' : call.method === 'eth_getBlockByNumber'
          ? { number: '0x32', hash: HASH } : values.get(call.params[0].data);
        assert.notEqual(result, undefined, call.method);
        return { jsonrpc: '2.0', id: call.id, result };
      };
      return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
    },
    createProviderSession: async (input, mode) => {
      sessions++;
      assert.equal(mode, 'live');
      assert.equal(input.unitAmountCents, 19900);
      assert.equal(input.quantity, 2);
      assert.equal(input.automaticTax, true);
      assert.equal(input.productName, 'Divination Machina X Card');
      assert.equal(input.metadata.chainId, '1');
      assert.equal(input.metadata.dropId, DROP);
      return { id: SESSION, url: 'https://checkout.stripe.com/pay', livemode: true };
    },
  });
  return {f, result, sessions};
}

test('Stripe checkout rejects a V2 fallback or inconsistent V3 handoff before contacting Stripe', async context => {
  for (const input of [{owner: v2.controller}, {predecessor: CONTROLLER}, {initial: 0n}]) {
    const {result, sessions} = await liveCheckout(context, input);
    assert.equal(result.response.status, 409);
    assert.equal(result.response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
    assert.equal(sessions, 0);
  }
});

for (const quote of [undefined, '19900', '20000'] as const) test(`mainnet live checkout ${quote === '20000' ? 'rejects a stale USD200 quote before contacting Stripe' : quote ? 'accepts the displayed USD199 price' : 'accepts a legacy checkout without a quote'}`, async context => {
  const {f, result, sessions} = await liveCheckout(context, {quote});
  if (quote === '20000') {
    assert.equal(result.response.status, 409);
    assert.deepEqual((await result.response.json() as {error: unknown}).error, {code: 'failed-precondition', message: DMX_STRIPE_PRICE_CHANGED});
    assert.equal(sessions, 0);
    return;
  }
  assert.equal(result.response.status, 200);
  assert.equal(sessions, 1);
  assert.deepEqual((await f.repository.get(commerceKeys.stripeCheckout(DROP, SESSION)))?.data.dmx, DMX);
  assert.equal(await f.repository.get(commerceKeys.stripeCheckout(DMX_STRIPE_DROP_ID, SESSION)), null);
});

test('mainnet webhooks require live mode, the mainnet secret scope, and the stored mainnet deployment', () => {
  const product = resolveDmxStripeCheckoutProduct({ ...DMX, enabled: 'true' })!;
  const paid = session();
  const event = { id: 'evt_mainnet', type: 'checkout.session.completed', data: { object: paid } };
  const action = resolveStripeWebhookAction(event, () => product);
  assert.equal(action.kind, 'enqueue');
  if (action.kind !== 'enqueue') throw new Error('Expected enqueue');
  assert.equal(action.expectedSecretScope, 'mainnet');
  assert.equal(action.expectedLivemode, true);
  assert.equal(stripeWebhookTransition(document(), action).outcome, 'queued');
  for (const changed of [{ livemode: false }, { id: 'cs_test_wrong' },
    { metadata: { ...paid.metadata, chainId: '11155111' } },
    { metadata: { ...paid.metadata, collectionAddress: DMX_CLAIM_FENCE.collection } }]) {
    assert.throws(() => resolveStripeWebhookAction({ ...event, data: { object: { ...paid, ...changed } } }, () => product));
  }
  paid.metadata.controllerAddress = `0x${'99'.repeat(20)}`;
  const changed = resolveStripeWebhookAction(event, () => product);
  if (changed.kind !== 'enqueue') throw new Error('Expected enqueue');
  assert.throws(() => stripeWebhookTransition(document(), changed), /deployment/);
});

test('a USD 200 order paid before repricing fulfills at its recorded price after allocator funding', async context => {
  const f = fixture(context);
  const key = commerceKeys.stripeCheckout(DROP, SESSION);
  seedCommerceDocument(f.harness, { key, data: stripeCheckoutJsonObject({ ...document(), status: 'fulfillment_pending' }) });
  let calls = 0;
  let allocation: DmxStripeAllocationResult = { status: 'pending' };
  const args = { commerce: f.commerce, dropId: DROP, sessionId: SESSION, signal: f.commerce.signal,
    apiKeys: ['sk_live_mainnet'], encryptAddress: () => ({ encrypted: 'encrypted-address', hint: 'AM' }),
    requestAllocation: async (input: unknown) => {
      calls++;
      assert.deepEqual(input, { ...DMX, sessionId: SESSION, quantity: 2 });
      return allocation;
    },
    isAlreadyExistsError: () => false, summarizeError: (error: unknown) => String(error),
    fetchSession: async (_id: string, _keys: readonly string[], mode: string) => {
      assert.equal(mode, 'live');
      return { session: session(), stripe: {} as Stripe };
    },
    fetchLineItems: async () => ({ data: [{ quantity: 2, currency: 'usd', price: { unit_amount: 20000 }, amount_subtotal: 40000 }],
      has_more: false } as Awaited<ReturnType<typeof fetchStripeCheckoutLineItems>>),
  };
  await assert.rejects(processDmxStripeCheckoutFulfillment(args), StripeCheckoutFulfillmentPendingError);
  assert.equal(f.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind='delivery_order'").get()!.n, 0);
  allocation = { status: 'ready', ...PROOF };
  const result = await processDmxStripeCheckoutFulfillment(args);
  assert.equal(result.status, 'fulfilled');
  if (result.status !== 'fulfilled' || !result.deliveryId) throw new Error('Expected delivery');
  const order = await f.repository.get(commerceKeys.deliveryOrder(DROP, String(result.deliveryId)));
  assert.deepEqual(order?.data.dmx, { ...DMX, ...PROOF });
  assert.equal(order?.data.receiptsMinted, 0);
  assert.deepEqual(order?.data.receiptTxs, []);
  assert.equal(f.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind='claim_code'").get()!.n, 0);
  assert.equal(f.harness.database.prepare("SELECT count(*) AS n FROM commerce_documents WHERE document_kind='delivery_order'").get()!.n, 1);
  const completedCalls = calls;
  assert.equal((await processDmxStripeCheckoutFulfillment(args)).status, 'ignored');
  assert.equal(calls, completedCalls);
  const verifyIdentity = async () => ({ kind: 'anonymous' as const, authSubject: SUBJECT });
  const checkout = await f.repository.get(key);
  const orders = await handleDmxStripeOrders(request('/checkout/dmx/orders', { chainId: 1, sessionIds: [SESSION] }), f.env, {}, {
    verifyIdentity, fetchSession: async () => assert.fail('Unexpected Stripe lookup'), readPreview: async () => assert.fail('Unexpected preview lookup'),
  });
  const [summary] = parseDmxStripeOrders(await orders.response.json(), 1);
  assert.equal(summary.assignment, 'confirmed');
  assert.deepEqual(summary.revision, { checkout: checkout?.version, delivery: order?.version });
  assert.deepEqual(summary.delivery?.items.map(item => item.refId), IDS);
  const history = await handleDmxStripeHistory(request('/checkout/dmx/history', { chainId: 1 }), f.env, {}, { verifyIdentity });
  assert.deepEqual(await history.response.json(), { orders: [{ ...summary.delivery, orderRevision: summary.revision }], nextCursor: null });
});

test('mainnet customer orders use live provider keys and reject a testnet request scope', async context => {
  const f = fixture(context);
  seedCommerceDocument(f.harness, { key: commerceKeys.stripeCheckout(DROP, SESSION), data: stripeCheckoutJsonObject(document()) });
  let calls = 0;
  const deps = { verifyIdentity: async () => ({ kind: 'anonymous' as const, authSubject: SUBJECT }),
    fetchSession: async (id: string, keys: readonly string[], mode: string) => {
      calls++;
      assert.equal(id, SESSION);
      assert.deepEqual(keys, ['sk_live_mainnet']);
      assert.equal(mode, 'live');
      return { session: { ...session(), status: 'open', payment_status: 'unpaid' } as Stripe.Checkout.Session, stripe: {} as Stripe };
    },
    readPreview: async () => null,
  };
  const result = await handleDmxStripeOrders(request('/checkout/dmx/orders', { chainId: 1, sessionIds: [SESSION] }), f.env, {}, deps);
  assert.equal(result.response.status, 200);
  assert.deepEqual(parseDmxStripeOrders(await result.response.json(), 1), [{ sessionId: SESSION, quantity: 2, state: 'awaiting_payment',
    assignment: 'none', revision: { checkout: 1, delivery: 0 } }]);
  for (const body of [{ sessionIds: [SESSION] }, { chainId: 11155111, sessionIds: [SESSION] },
    { chainId: 1, sessionIds: ['cs_test_other'] }]) {
    assert.equal((await handleDmxStripeOrders(request('/checkout/dmx/orders', body), f.env, {}, deps)).response.status, 400);
  }
  assert.equal(calls, 1);
});

test('mainnet history stays scoped and neither DMX network is merged into a Solana wallet', async context => {
  const f = fixture(context);
  const keys = [commerceKeys.deliveryOrder(DROP, '1'), commerceKeys.deliveryOrder(DMX_STRIPE_DROP_ID, '2'),
    commerceKeys.deliveryOrder('card_nft_binder_devnet', '3')];
  for (const key of keys) seedCommerceDocument(f.harness, { key, data: {
    ...IDENTITY, dropId: key.dropId, deliveryId: Number(key.documentId), source: 'stripe_offchain', status: 'ready_to_ship',
    items: [{ kind: 'dude', refId: IDS[0] }], createdAt: Number(key.documentId),
  } });
  const result = await handleDmxStripeHistory(request('/checkout/dmx/history', { chainId: 1 }), f.env, {}, {
    verifyIdentity: async () => ({ kind: 'anonymous', authSubject: SUBJECT }),
  });
  const page = await result.response.json() as { orders: Array<{ dropId: string }> };
  assert.equal(result.response.status, 200);
  assert.deepEqual(page.orders.map(order => order.dropId), [DROP]);
  assert.equal(await mergeAnonymousStripeOwnerBatch({ common: f.commerce, authSubject: SUBJECT, wallet: 'linked-wallet' }), 1);
  assert.equal((await f.repository.get(keys[0]))?.data.owner, IDENTITY.owner);
  assert.equal((await f.repository.get(keys[1]))?.data.owner, IDENTITY.owner);
  assert.equal((await f.repository.get(keys[2]))?.data.owner, 'linked-wallet');
});

test('mainnet allocation uses its distinct coordinator, signer, chain, and explicit fee cap', async context => {
  const f = fixture(context);
  const input = { ...DMX, sessionId: SESSION, quantity: 2 };
  const routed: string[] = [];
  await requestDmxStripeAllocation({ DMX_STRIPE_ALLOCATOR: { getByName: name => {
    routed.push(name); return { allocate: async () => ({ status: 'pending' as const }) };
  } } }, input);
  await requestDmxStripeAllocation({ DMX_STRIPE_ALLOCATOR: { getByName: name => {
    routed.push(name); return { allocate: async () => ({ status: 'pending' as const }) };
  } } }, { ...input, chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection, sessionId: 'cs_test_separate' });
  assert.deepEqual(routed, ['dmx-stripe:1', 'dmx-stripe:11155111']);
  const job: DmxAllocationJob = { ...input, orderId: dmxAllocationOrderId(input), state: 'pending', signed: null, proof: null,
    broadcastAccepted: false, lastBroadcastAt: null, lastCheckedAt: null, error: null, needsAttention: false, recovery: null };
  let open = true;
  let availableBalance = 10n ** 18n;
  let estimatedData: string | undefined;
  const values = new Map<string, () => string>([
    [encodeCall('collection()', [], []), () => encodeAbi(['address'], [DMX.collectionAddress])],
    [encodeCall('allocationOperator()', [], []), () => encodeAbi(['address'], [ACCOUNT.address])],
    [encodeCall('remaining()', [], []), () => encodeAbi(['uint256'], [499n])],
    [encodeCall('saleOpen()', [], []), () => encodeAbi(['bool'], [open])],
    [encodeCall('allocatedCards(bytes32)', ['bytes32'], [HASH]), () => encodeAbi(['uint256[]'], [[]])],
  ]);
  const providerFetch: typeof fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    const reply = (call: { id: number; method: string; params: Array<{ data: string }> }) => {
      if (call.method === 'eth_estimateGas') estimatedData = call.params[0].data;
      const result = call.method === 'eth_chainId' ? '0x1' : call.method === 'eth_call' ? values.get(call.params[0].data)?.()
        : call.method === 'eth_feeHistory' ? { baseFeePerGas: ['0x3b9aca00', '0x3b9aca00'], reward: [['0x5f5e100']] }
        : call.method === 'eth_getBalance' ? '0x' + availableBalance.toString(16) : call.method === 'eth_estimateGas' ? '0x186a0' : undefined;
      assert.notEqual(result, undefined, call.method);
      return { jsonrpc: '2.0', id: call.id, result };
    };
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  };
  const chain = createDmxAllocationChain({ ...f.env, ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET: `0x${'02'.repeat(32)}` },
    { chainId: 1, fetch: providerFetch });
  assert.equal(chain.address(), ACCOUNT.address.toLowerCase());
  const signed = await chain.prepare(job, '0', '0');
  assert.equal(parseTransaction(signed.rawTransaction as Hex).chainId, 1);
  await validateDmxAllocationTransaction({ ...job, signed });
  await assert.rejects(chain.recover({ ...job, chainId: 11155111 }), /another DMX network/);
  const noCap = createDmxAllocationChain({ ...f.env, ETHEREUM_DMX_MAINNET_MAX_ALLOCATION_FEE_WEI: undefined }, { chainId: 1, fetch: providerFetch });
  await assert.rejects(noCap.prepare(job, '0', '0'), /fees/);
  const probe = {controllerAddress: CONTROLLER, quantity: 15, orderId: HASH};
  const fee = 120_000n * 2_100_000_000n;
  availableBalance = 0n;
  await assert.rejects(noCap.checkCheckout(probe, '0'), /funding/);
  availableBalance = fee;
  await assert.rejects(chain.checkCheckout(probe, '1'), /funding/);
  availableBalance++;
  await chain.checkCheckout(probe, '1');
  assert.equal(estimatedData, encodeCall('allocatePaidOrder(bytes32,uint256)', ['bytes32', 'uint256'], [HASH, 15]));
  await assert.rejects(noCap.checkCheckout(probe, '0'), /fees/);
  open = false;
  await assert.rejects(chain.prepare(job, '1', '0'), /paused/);
});

test('a V2 operation can recover its completed redirect under V3 without reopening or replacing its checkout', async context => {
  const f = fixture(context);
  const operationId = crypto.randomUUID();
  const env = {...f.env, ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true', ETHEREUM_DMX_MAINNET_SALE_ADDRESS: v2.controller,
    ETHEREUM_DMX_MAINNET_SALE_VERSION: '2'};
  const call = async () => {
    const req = request('/checkout/session', {dropId: DROP, quantity: 2, returnUrl: `https://mons.shop/${DROP}?dmx_checkout=${operationId}`});
    req.headers.set(STRIPE_CHECKOUT_OPERATION_HEADER, operationId);
    return (await handleStripeCheckoutSession(req, env, {}, {
      verifyIdentity: async () => ({kind: 'anonymous', authSubject: SUBJECT}),
      loadDmxSaleConfig: async () => ({saleOpen: true, remaining: 100, maxQuantity: 15}),
      createProviderSession: async providerRequest => {
        creates.push(providerRequest);
        return {id: SESSION, livemode: true, url: 'https://checkout.stripe.com/c/pay/original'};
      },
    })).response;
  };
  const creates: StripeCheckoutProviderRequest[] = [];
  env.DMX_STRIPE_ALLOCATOR = {getByName: () => ({checkoutReadiness: async () => ({ready: true})})} as unknown as Env['DMX_STRIPE_ALLOCATOR'];
  assert.equal((await call()).status, 200);
  const stripe = await stripeClientForKey(env.STRIPE_SECRET_KEY_LIVE, 'live');
  const {metadata, clientReferenceId, successUrl, cancelUrl} = creates[0];
  const existing = {id: SESSION, livemode: true, mode: 'payment', metadata, client_reference_id: clientReferenceId,
    success_url: successUrl, cancel_url: cancelUrl, status: 'open', payment_status: 'unpaid', url: 'https://checkout.stripe.com/c/pay/original'};
  context.mock.method(stripe.checkout.sessions, 'retrieve', async () => existing);
  env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED = 'false';
  assert.equal((await call()).status, 409);
  env.ETHEREUM_DMX_MAINNET_SALE_ADDRESS = CONTROLLER;
  env.ETHEREUM_DMX_MAINNET_SALE_VERSION = '3';
  for (const enabled of ['true', 'false']) {
    env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED = enabled;
    const response = await call();
    assert.equal(response.status, 409);
    assert.equal(response.headers.get(STRIPE_CHECKOUT_RETRY_HEADER), null);
  }
  existing.status = 'complete';
  existing.payment_status = 'paid';
  for (const enabled of ['true', 'false']) {
    env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED = enabled;
    assert.deepEqual(await (await call()).json(), {id: SESSION, livemode: true, url: successUrl.replace('{CHECKOUT_SESSION_ID}', SESSION)});
  }
  existing.metadata.controllerAddress = CONTROLLER;
  assert.equal((await call()).status, 409);
  assert.equal(creates.length, 1);
});

test('historical V2 allocation recovery scans its original block range and cannot sign or rebroadcast after handoff', async context => {
  const f = fixture(context);
  const input = {...DMX, controllerAddress: v2.controller, sessionId: SESSION, quantity: IDS.length};
  const orderId = dmxAllocationOrderId(input);
  const job: DmxAllocationJob = {...input, orderId, state: 'pending', signed: null, proof: null, broadcastAccepted: false,
    lastBroadcastAt: null, lastCheckedAt: null, error: null, needsAttention: false, recovery: null};
  const block = v2.deploymentBlock + 100;
  const blockNumber = toHex(block);
  const transactionHash = PROOF.transactionHash;
  const results = new Map([
    [encodeCall('allocatedCards(bytes32)', ['bytes32'], [orderId]), encodeAbi(['uint256[]'], [IDS])],
    ...IDS.map(id => [encodeCall('allocationOrderOf(uint256)', ['uint256'], [id]), encodeAbi(['bytes32'], [orderId])] as [string, string]),
  ]);
  let scanned = false;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    const reply = ({id, method, params}: {id: number; method: string; params: Array<{to: string; data: string}>}) => {
      let result: unknown;
      if (method === 'eth_chainId') result = '0x1';
      else if (method === 'eth_getBlockByNumber') result = {number: blockNumber, hash: HASH};
      else if (method === 'eth_call') {
        assert.equal(params[0].to, v2.controller);
        result = results.get(params[0].data);
      } else if (method === 'eth_getLogs') {
        const topics = [keccak256(toHex('PaidOrderAllocated(bytes32,uint256[])')), orderId];
        assert.deepEqual(params[0], {address: v2.controller, fromBlock: toHex(v2.deploymentBlock), toBlock: blockNumber, topics});
        scanned = true;
        result = [{address: v2.controller, blockHash: HASH, blockNumber, transactionHash, topics, data: encodeAbi(['uint256[]'], [IDS])}];
      }
      assert.notEqual(result, undefined, method);
      return {jsonrpc: '2.0', id, result};
    };
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  };
  const chain = createDmxAllocationChain({...f.env, ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: String(block + 1)}, {chainId: 1, fetch});
  assert.deepEqual(await chain.recover(job), {status: 'allocated', proof: {cardIds: IDS, orderId, transactionHash, blockNumber: block, blockHash: HASH}});
  assert.ok(scanned);
  await assert.rejects(chain.prepare(job, '0', '0'), /no longer active/);
  await assert.rejects(chain.broadcast({...job, signed: {rawTransaction: '', transactionHash, nonce: '0', allocatorAddress: '', maximumFeeWei: '1'}}), /no longer active/);
  await assert.rejects(chain.recover({...job, controllerAddress: `0x${'33'.repeat(20)}`}), /unknown DMX/);
});

test('V2 and V3 deliveries stay in the same guest history and legacy orders use their saved controller for allocation previews', async context => {
  const f = fixture(context);
  const sessions = ['cs_live_v2', 'cs_live_v3', 'cs_live_awaiting_legacy'];
  const verifyIdentity = async () => ({kind: 'anonymous' as const, authSubject: SUBJECT});
  for (const [i, sessionId] of sessions.entries()) {
    const dmx = {...DMX, controllerAddress: i === 1 ? CONTROLLER : v2.controller};
    const deliveryId = i + 100;
    seedCommerceDocument(f.harness, {key: commerceKeys.stripeCheckout(DROP, sessionId), data: stripeCheckoutJsonObject({
      ...document(), dmx, sessionId, paymentStatus: 'paid', ...(i < 2 ? {status: 'fulfilled', deliveryId} : {status: 'processing'}),
    })});
    if (i < 2) seedCommerceDocument(f.harness, {key: commerceKeys.deliveryOrder(DROP, String(deliveryId)), data: {
      ...IDENTITY, dmx: {...dmx, ...PROOF, orderId: dmxAllocationOrderId({...dmx, sessionId, quantity: IDS.length})},
      deliveryId, dropId: DROP, source: 'stripe_offchain', fulfillmentMode: 'dmx_physical',
      status: 'ready_to_ship', stripeCheckoutSessionId: sessionId, createdAt: 100 + i, items: IDS.map(refId => ({kind: 'dude', refId})),
    }});
  }
  const history = await handleDmxStripeHistory(request('/checkout/dmx/history', {chainId: 1}), f.env, {}, {verifyIdentity});
  assert.equal(history.response.status, 200);
  const page = await history.response.json() as DmxShipmentPage;
  assert.deepEqual(page.orders.map(order => order.deliveryId).sort(), [100, 101]);
  const orders = await handleDmxStripeOrders(request('/checkout/dmx/orders', {chainId: 1, sessionIds: sessions}), f.env, {}, {
    verifyIdentity,
    readPreview: async (_env, input) => input.controllerAddress === v2.controller ? IDS : null,
  });
  const result = parseDmxStripeOrders(await orders.response.json(), 1);
  assert.deepEqual(result.map(order => order.state), ['ready_to_ship', 'ready_to_ship', 'allocating']);
  assert.deepEqual(result.map(order => order.assignment), ['confirmed', 'confirmed', 'provisional']);
  for (const order of result.slice(0, 2)) {
    assert.deepEqual(page.orders.find(row => row.stripeCheckoutSessionId === order.sessionId),
      {...order.delivery, orderRevision: order.revision});
  }
  assert.deepEqual(result[2].provisionalCardIds, IDS);
});

test('V3 allocator reservation validates only signed, bounded plain ETH transfers to the mainnet administrator', async () => {
  const {validateV3Funding} = await import('../src/dmxStripeAllocationChain.ts');
  const account = ACCOUNT.address.toLowerCase();
  const terms = {type: 'eip1559' as const, chainId: 1, nonce: 5, maxFeePerGas: 3_000_000_000n, maxPriorityFeePerGas: 100_000_000n,
    gas: 21_000n, value: 15_000_000_000_000_000n, to: v2.controllerOwner as Hex};
  const signed = await ACCOUNT.signTransaction(terms);
  assert.deepEqual(await validateV3Funding(signed, account), {hash: keccak256(signed), nonce: 5, requiredBalance: 35_063_000_000_000_000n});
  for (const changed of [{chainId: 11155111}, {to: CONTROLLER as Hex}, {data: '0x00' as Hex}, {gas: 21_001n},
    {value: 0n}, {value: terms.value + 1n}, {maxFeePerGas: 5_000_000_000n}, {accessList: [{address: ACCOUNT.address, storageKeys: []}]}]) {
    const raw = await ACCOUNT.signTransaction({...terms, ...changed});
    await assert.rejects(validateV3Funding(raw, account), /Invalid signed/);
  }
  await assert.rejects(validateV3Funding(signed, CONTROLLER), /Invalid signed/);
  for (const raw of [null, '0x02', signed + '01', '0x01' + signed.slice(4)]) {
    await assert.rejects(validateV3Funding(raw, account), /Invalid signed/);
  }
});

test('private allocator funding requires settled nonces and leaves its reserve intact', async context => {
  const f = fixture(context);
  let balance = 35_063_000_000_000_000n;
  const counts: Record<string, number> = {latest: 5, pending: 5, finalized: 5};
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const payload = JSON.parse(String(init?.body));
    const reply = ({id, method, params}: {id: number; method: string; params: string[]}) => {
      if (method !== 'eth_chainId') assert.equal(params[0].toLowerCase(), ACCOUNT.address.toLowerCase());
      const result = method === 'eth_chainId' ? '0x1' : method === 'eth_getTransactionCount' ? toHex(counts[params[1]])
        : method === 'eth_getBalance' ? toHex(balance) : undefined;
      assert.notEqual(result, undefined);
      return {jsonrpc: '2.0', id, result};
    };
    return Response.json(Array.isArray(payload) ? payload.map(reply) : reply(payload));
  };
  const chain = createDmxAllocationChain(f.env, {chainId: 1, fetch});
  await chain.checkV3Funding(5, balance);
  await assert.rejects(chain.checkV3Funding(5, balance + 1n), /Insufficient/);
  for (const tag of Object.keys(counts)) {
    counts[tag]++;
    await assert.rejects(chain.checkV3Funding(5, balance), /not settled/);
    counts[tag]--;
  }
  balance = 0n;
  await assert.rejects(chain.checkV3Funding(5, 1n), /Insufficient/);
});
