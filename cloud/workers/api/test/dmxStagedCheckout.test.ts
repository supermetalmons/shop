import assert from 'node:assert/strict';
import test, {type TestContext} from 'node:test';
import type Stripe from 'stripe';
import v3 from '../../../../releases/dmx-sale-mainnet-v3/deployment.json' with { type: 'json' };
import { createStripeCheckoutIdentity } from '../../../../shared/checkoutIdentity.ts';
import { DMX_MAINNET_COLLECTION } from '../../../../shared/ethereum/dmxSale.ts';
import { DMX_MAINNET_STRIPE_DROP_ID } from '../../../../shared/ethereum/dmxStripe.ts';
import { buildStripeCheckoutDocument, buildStripeCheckoutSessionMetadata, normalizeStripeCheckoutReturnUrl,
  STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES } from '../../../../shared/stripeCheckoutSession.ts';
import { commerceKeys } from '../src/commerceRepository.ts';
import { checkDmxStagedCheckout } from '../src/dmxStagedCheckout.ts';
import { dmxStripeAllocatorName } from '../src/dmxStripeAllocation.ts';
import { stripeCheckoutJsonObject } from '../src/stripeCheckout/commerce.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.ts';

const input = {operationId: '6552c12c-8ba6-46a4-8e43-94921b58f11f', subject: 'anon:8141f0c5-cbe7-4124-9c96-4f9fad4f85aa',
  action: 'expire', sessionId: 'cs_live_staging'};
const dropId = DMX_MAINNET_STRIPE_DROP_ID;
const identity = createStripeCheckoutIdentity(input.subject);
const dmx = {chainId: 1 as const, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: '0x' + '2'.repeat(40)};
const returnUrl = `https://mons.shop/${dropId}?dmx_checkout=${input.operationId}&dmx_smoke=1`;

function fixture(t: TestContext) {
  const harness = createCommerceD1Harness();
  t.after(() => harness.database.close());
  const env = {COMMERCE_DB: harness.db, ETHEREUM_DMX_MAINNET_SALE_ADDRESS: dmx.controllerAddress,
    STRIPE_SECRET_KEY_LIVE: 'sk_live_fixture', STRIPE_RESTRICTED_KEY_LIVE: ''};
  const document = stripeCheckoutJsonObject(buildStripeCheckoutDocument({...identity, dmx, dropId, sessionId: input.sessionId,
    operationId: input.operationId, unitAmountCents: 19900, livemode: true, quantity: 1, createdAt: 100, updatedAt: 100}));
  let version = 0;
  const save = () => seedCommerceDocument(harness, {key: commerceKeys.stripeCheckout(dropId, input.sessionId), data: document, version: ++version});
  save();
  const session = {id: input.sessionId, status: 'open', payment_status: 'unpaid', livemode: true, mode: 'payment',
    currency: 'usd', amount_subtotal: 19900, automatic_tax: {enabled: true},
    metadata: buildStripeCheckoutSessionMetadata({identity, dropId, quantity: 1, dmx}),
    client_reference_id: `${input.operationId}:${identity.owner}:${dropId}`,
    success_url: normalizeStripeCheckoutReturnUrl({rawReturnUrl: returnUrl, status: 'success'}),
    cancel_url: normalizeStripeCheckoutReturnUrl({rawReturnUrl: returnUrl, status: 'cancel'}),
    shipping_address_collection: {allowed_countries: [...STRIPE_CHECKOUT_BINDER_SHIPPING_COUNTRIES]}} as Stripe.Checkout.Session;
  const line = {quantity: 1, price: {unit_amount: 19900, currency: 'usd', tax_behavior: 'exclusive'}};
  const calls: string[] = [];
  const run = (request: unknown = input) => checkDmxStagedCheckout(env, request, {
    async fetchSession(id, keys, mode) {
      calls.push('read');
      assert.equal(id, input.sessionId); assert.deepEqual(keys, [env.STRIPE_SECRET_KEY_LIVE]); assert.equal(mode, 'live');
      const stripe = {checkout: {sessions: {expire: async (sessionId: string, _: unknown, options: Stripe.RequestOptions) => {
        calls.push('expire'); assert.equal(sessionId, input.sessionId); assert.equal(options.idempotencyKey, 'dmx-staged-expire:' + input.operationId);
        session.status = 'expired'; return session;
      }}}} as Stripe;
      return {stripe, session};
    },
    async fetchLines() {
      calls.push('lines');
      return {has_more: false, data: [line]} as Awaited<ReturnType<typeof import('../src/stripeCheckout/service.ts').fetchStripeCheckoutLineItems>>;
    },
  });
  return {run, calls, session, document, save, line};
}

test('the private RPC expires the specific unpaid live smoke and verifies the existing expiry on retry', async t => {
  const f = fixture(t);
  const result = await f.run();
  assert.deepEqual(result, {ok: true, status: 'expired', paymentStatus: 'unpaid', unitAmountCents: 19900, automaticTax: true,
    returnVerified: true, shippingVerified: true});
  assert.deepEqual(await f.run({...input, action: 'inspect'}), result);
  assert.deepEqual(await f.run(), result);
  assert.deepEqual(f.calls, ['read', 'lines', 'expire', 'read', 'lines', 'read', 'lines']);
});

test('guest, network, provider identity, smoke marker and payment status gate the expiry', async t => {
  for (const change of ['document', 'guest', 'network', 'paid', 'marker', 'reference', 'fulfillment', 'metadata'] as const) {
    const f = fixture(t);
    if (change === 'document') {f.document.operationId = 'another'; f.save();}
    if (change === 'network') f.session.livemode = false;
    if (change === 'paid') f.session.payment_status = 'paid';
    if (change === 'marker') f.session.success_url = f.session.success_url!.replace('&dmx_smoke=1', '');
    if (change === 'reference') f.session.client_reference_id = 'another';
    if (change === 'fulfillment') {f.document.deliveryId = 8; f.save();}
    if (change === 'metadata') f.session.metadata!.chainId = '11155111';
    const result = await f.run(change === 'guest' ? {...input, subject: 'anon:' + input.operationId} : input);
    assert.equal(result.ok, false);
    assert.ok(!f.calls.includes('expire'));
  }
});

test('an owned unpaid smoke with invalid payment terms is expired and fails acceptance', async t => {
  for (const change of ['price', 'tax', 'behavior', 'shipping']) {
    const f = fixture(t);
    if (change === 'price') f.line.price.unit_amount = 100;
    if (change === 'tax') f.session.automatic_tax.enabled = false;
    if (change === 'behavior') f.line.price.tax_behavior = 'inclusive';
    if (change === 'shipping') f.session.shipping_address_collection!.allowed_countries.pop();
    assert.deepEqual(await f.run(), {ok: false, reason: 'checkout-settings-mismatch'});
    assert.deepEqual(f.calls, ['read', 'lines', 'expire']);
  }
});

test('a fully consistent historical USD 200 session cannot verify the new checkout price', async t => {
  const f = fixture(t);
  f.line.price.unit_amount = 20000;
  f.session.status = 'expired';
  f.session.amount_subtotal = 20000;
  f.document.unitAmountCents = 20000;
  f.save();
  assert.deepEqual(await f.run({...input, action: 'inspect'}), {ok: false, reason: 'checkout-settings-mismatch'});
  assert.deepEqual(f.calls, ['read', 'lines']);
});

test('private staged readiness probes one card on the configured mainnet controller without scheduling an allocation', async () => {
  const {DmxMainnetMaintenance} = await loadCloudflareWorkersModule(() => import('../src/dmxMainnetMaintenance.ts'));
  const received: string[] = [];
  const instance = new DmxMainnetMaintenance({} as ExecutionContext, {
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: dmx.controllerAddress,
    DMX_STRIPE_ALLOCATOR: { getByName: (name: string) => {
      assert.equal(name, dmxStripeAllocatorName(1));
      return {checkoutReadiness: async (request: {controllerAddress: string; quantity: number; orderId: string}) => {
        assert.equal(request.controllerAddress, dmx.controllerAddress);
        assert.equal(request.quantity, 1);
        assert.match(request.orderId, /^0x[0-9a-f]{64}$/);
        received.push(request.orderId);
        return {ready: false, reason: 'funding'};
      }};
    }},
  } as Env);
  assert.deepEqual(await instance.stagedCheckoutReadiness(), {ready: false, reason: 'funding'});
  assert.deepEqual(await instance.stagedCheckoutReadiness(), {ready: false, reason: 'funding'});
  assert.equal(new Set(received).size, 2);
});

test('V3 readiness reports the deployed controller and effective Stripe admission', async () => {
  const {DmxMainnetMaintenance} = await loadCloudflareWorkersModule(() => import('../src/dmxMainnetMaintenance.ts'));
  let paused = 0;
  const env = {
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: v3.controller, ETHEREUM_DMX_MAINNET_SALE_VERSION: '3',
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: String(v3.deploymentBlock),
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: v3.deploymentBlockHash,
    ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true', ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '19900',
    OPS_DB: {prepare: () => ({first: async () => paused})},
  } as unknown as Env;
  const rpc = new DmxMainnetMaintenance({} as ExecutionContext, env);
  assert.deepEqual(await rpc.v3Readiness(), {
    controllerAddress: v3.controller, version: '3', deploymentBlock: v3.deploymentBlock,
    deploymentBlockHash: v3.deploymentBlockHash, stripeEnabled: true, stripeUnitAmountCents: 19900,
  });
  paused = 1;
  assert.equal((await rpc.v3Readiness()).stripeEnabled, false);
  paused = 0;
  env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED = 'false';
  assert.equal((await rpc.v3Readiness()).stripeEnabled, false);
});
