import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import v2 from '../../../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE} from '../../../../shared/ethereum/dmxStripe.ts';
import {readDmxStripeDrainPage} from '../src/dmxStripeDrain.ts';
import {loadCloudflareWorkersModule} from './cloudflareWorkersTestLoader.ts';

test('private drain inspection is disabled during checkout admission and only reports configured controls', async () => {
  const {DmxMainnetMaintenance} = await loadCloudflareWorkersModule(() => import('../src/dmxMainnetMaintenance.ts'));
  let paused = 0;
  const env = {
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: v2.controller, ETHEREUM_DMX_MAINNET_SALE_VERSION: '2',
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK: String(v2.deploymentBlock),
    ETHEREUM_DMX_MAINNET_SALE_DEPLOYMENT_BLOCK_HASH: v2.deploymentBlockHash,
    ETHEREUM_DMX_MAINNET_STRIPE_ENABLED: 'true', ETHEREUM_DMX_MAINNET_STRIPE_UNIT_AMOUNT_CENTS: '19900',
    DMX_STRIPE_ALLOCATOR: {getByName: (name: string) => {
      assert.equal(name, 'dmx-stripe:1');
      return {drainSnapshot: async () => ({unresolved: 5})};
    }},
  } as Env;
  Object.assign(env, { OPS_DB: {prepare: () => ({first: async () => paused})} });
  const rpc = new DmxMainnetMaintenance({} as ExecutionContext, env);
  assert.deepEqual(await rpc.v3Readiness(), {
    controllerAddress: v2.controller, version: '2', deploymentBlock: v2.deploymentBlock,
    deploymentBlockHash: v2.deploymentBlockHash, stripeEnabled: true, stripeUnitAmountCents: 19900,
  });
  await assert.rejects(rpc.v2DrainSessions(null), /Disable Stripe/);
  await assert.rejects(rpc.v2DrainSnapshot(), /Disable Stripe/);
  paused = 1;
  assert.equal((await rpc.v3Readiness()).stripeEnabled, false);
  assert.deepEqual(await rpc.v2DrainSnapshot(), {unresolved:5});
  paused = 0;
  env.ETHEREUM_DMX_MAINNET_STRIPE_ENABLED = 'false';
  assert.deepEqual(await rpc.v2DrainSnapshot(), {unresolved: 5});
});

test('Stripe drain pages filter unrelated sessions, preserve async payment status and reject cross-controller records', async () => {
  const env = {STRIPE_SECRET_KEY_LIVE: 'sk_live_test'};
  const metadata = {dropId: DMX_MAINNET_STRIPE_DROP_ID, controllerAddress: v2.controller, collectionAddress: v2.collection,
    chainId: '1', quantity: '2', fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE};
  const item = {id: 'cs_live_legacy', metadata, livemode: true, currency: 'usd', amount_subtotal: 40000,
    status: 'complete', payment_status: 'unpaid', mode: 'payment', customer_details: {email: 'private@example.org'}};
  const get = async () => ({checkout: {sessions: {list: async (query: Stripe.Checkout.SessionListParams) => {
    assert.equal(query.starting_after, 'cs_live_cursor');
    assert.equal(query.limit, 100);
    return {has_more: true, data: [item, {id: 'cs_live_next', metadata: {dropId: 'unrelated'}}]};
  }}}}) as unknown as Stripe;
  assert.deepEqual(await readDmxStripeDrainPage(env, 'cs_live_cursor', get), {
    sessions: [{sessionId: 'cs_live_legacy', status: 'complete', paymentStatus: 'unpaid', quantity: 2, subtotal: 40000}],
    nextCursor: 'cs_live_next',
  });
  metadata.controllerAddress = `0x${'11'.repeat(20)}`;
  await assert.rejects(readDmxStripeDrainPage(env, 'cs_live_cursor', get), /Cannot verify/);
  await assert.rejects(readDmxStripeDrainPage(env, 'cs_test_cursor', get), /cursor/);
  await assert.rejects(readDmxStripeDrainPage({}, null, get), /unavailable/);
});
