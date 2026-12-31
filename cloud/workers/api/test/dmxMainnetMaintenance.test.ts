import assert from 'node:assert/strict';
import test from 'node:test';
import v3 from '../../../../releases/dmx-sale-mainnet-v3/deployment.json' with { type: 'json' };
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.ts';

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
