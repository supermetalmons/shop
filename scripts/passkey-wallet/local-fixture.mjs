import { readApiHarnessConfig } from '../shared/workerConfig.ts';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, Response as WorkerResponse } from 'miniflare';
import { createPublicClient, encodeDeployData, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { mainnet, sepolia } from 'viem/chains';
import { unstable_splitSqlQuery } from 'wrangler';
import { startAnvil } from '../../cloud/workers/api/runtime-test/anvil.ts';
import { tarotCodeHashInput } from '../../shared/ethereum/tarot.ts';
import { PASSKEY_SAFE_CONTRACTS } from '../../shared/passkeySafe.ts';

export async function localFixture({chainId = sepolia.id} = {}) {
  assert.ok(chainId === mainnet.id || chainId === sepolia.id, 'Unsupported local fixture chain');
  const chain = chainId === mainnet.id ? mainnet : sepolia;
  const testnet = chainId === sepolia.id;
  const anvil = await startAnvil({ chainId, hardfork: 'osaka' });
  let worker;
  let timer;
  let scheduler;
  const close = async () => {
    clearInterval(timer);
    clearInterval(scheduler);
    try {
      await worker?.dispose();
    } finally {
      await anvil.stop();
    }
  };
  try {
    const remote = createPublicClient({
      chain: sepolia,
      transport: http(process.env.ETHEREUM_TAROT_RPC_URL || 'https://ethereum-sepolia-rpc.publicnode.com')
    });
    assert.equal(await remote.getChainId(), sepolia.id);
    const signerSingleton = await remote.readContract({
      address: PASSKEY_SAFE_CONTRACTS.signerFactory,
      abi: parseAbi(['function SINGLETON() view returns (address)']),
      functionName: 'SINGLETON'
    });
    for (const address of [
      ...Object.values(PASSKEY_SAFE_CONTRACTS),
      signerSingleton,
      sepolia.contracts.multicall3.address
    ]) {
      const code = await remote.getCode({ address });
      assert.ok(code && code !== '0x', 'Safe deployment missing on Sepolia');
      await anvil.rpc('anvil_setCode', [address, code]);
    }
    const local = createPublicClient({ chain, transport: http(anvil.rpcUrl) });
    const [admin, recipient] = await anvil.rpc('eth_accounts');
    const authorization = generatePrivateKey();
    const relayer = generatePrivateKey();
    const sponsor = testnet ? generatePrivateKey() : relayer;
    for (const key of new Set([sponsor, relayer]))
      await anvil.rpc('anvil_setBalance', [privateKeyToAccount(key).address, '0xde0b6b3a7640000']);
    const deploy = async (name, args = []) => {
      const artifact = JSON.parse(await readFile(resolve('onchain/ethereum/out', name + '.sol', name + '.json')));
      const data = encodeDeployData({ abi: artifact.abi, bytecode: artifact.bytecode.object, args });
      const tx = { from: admin, data };
      const gas = await anvil.rpc('eth_estimateGas', [tx]);
      const hash = await anvil.rpc('eth_sendTransaction', [{ ...tx, gas }]);
      const receipt = await local.waitForTransactionReceipt({ hash, pollingInterval: 50, timeout: 10_000 });
      assert.equal(receipt.status, 'success');
      return receipt.contractAddress;
    };
    const renderer = await deploy('DMXOffchainRenderer');
    const collection = await deploy('TarotCards', [admin, privateKeyToAccount(authorization).address, renderer]);
    await anvil.rpc('anvil_mine', ['0x5']);
    const suffix = testnet ? 'SEPOLIA' : 'MAINNET';
    const vars = {
      [`ETHEREUM_TAROT_${suffix}_CONTRACT_ADDRESS`]: collection,
      [`ETHEREUM_TAROT_${suffix}_DEPLOYMENT_BLOCK`]: '1',
      [`ETHEREUM_TAROT_${suffix}_ENABLED`]: 'true',
      [`ETHEREUM_TAROT_${suffix}_SPONSORSHIP_ENABLED`]: 'true',
      [`ETHEREUM_${suffix}_PASSKEYS_ENABLED`]: 'true',
      ALCHEMY_MI_NOTE_API_KEY: 'local-test-only',
      [`ETHEREUM_TAROT_${suffix}_SIGNER_SECRET`]: authorization,
      [`ETHEREUM_TAROT_${suffix}_RELAYER_SECRET`]: relayer,
      ...(testnet ? {PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET:sponsor} : {}),
      [`ETHEREUM_TAROT_${suffix}_MAX_CLAIM_FEE_WEI`]: '1500000000000000'
    };
    const wrangler = await readApiHarnessConfig();
    const bundle = await build({
      stdin: {
        contents: `import api from './index.ts';
          import { reconcilePasskeyMints } from './passkeyWallet.ts';
          export * from './index.ts';
          export default { ...api, scheduled: (_, env) => reconcilePasskeyMints(env, AbortSignal.timeout(30_000)) };`,
        resolveDir: resolve('cloud/workers/api/src'),
      },
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: 'es2022',
      external: ['cloudflare:*', 'node:*'],
      alias: { crypto: 'node:crypto' },
      conditions: ['workerd', 'worker', 'browser']
    });
    const name = 'passkey-browser';
    const env = Object.fromEntries(Object.entries(vars).map(([key, value]) => [key, { type: 'text', value }]));
    for (const binding of ['OPS_DB', 'COMMERCE_DB']) env[binding] = { type: 'd1', id: binding };
    for (const limit of wrangler.ratelimits)
      env[limit.name] = { type: 'rate-limit', namespace: limit.namespace_id, simple: limit.simple };
    const exports = {};
    for (const binding of wrangler.durable_objects.bindings.filter((entry) =>
      ['PASSKEY_SAFE_SPONSOR', 'TAROT_CLAIM_RELAYER'].includes(entry.name)
    )) {
      exports[binding.class_name] = { type: 'durable-object', storage: 'sqlite' };
      env[binding.name] = { type: 'durable-object', worker: name, exportName: binding.class_name };
    }
    worker = new Miniflare({
      workers: [
        {
          config: {
            name,
            compatibilityDate: wrangler.compatibility_date,
            compatibilityFlags: wrangler.compatibility_flags,
            manifest: {
              mainModule: 'worker.mjs',
              modulesRoot: resolve('.'),
              modules: { 'worker.mjs': { type: 'esm', contents: bundle.outputFiles[0].text } }
            },
            env,
            exports
          },
          dev: {
            outboundService: {
              type: 'fetcher',
              handler: async (request) => {
                assert.equal(new URL(request.url).hostname, testnet ? 'eth-sepolia.g.alchemy.com' : 'eth-mainnet.g.alchemy.com');
                const upstream = await fetch(anvil.rpcUrl, {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: await request.text()
                });
                return new WorkerResponse(await upstream.text(), {
                  status: upstream.status,
                  headers: { 'Content-Type': 'application/json' }
                });
              }
            }
          }
        }
      ]
    });
    const ops = await worker.getD1Database('OPS_DB', name);
    for (const file of [
      '0001_current_schema.sql',
      '0014_tarot_claim_codes.sql',
      ...(!testnet ? ['0015_dmx_mainnet_claim_staging.sql','0016_dmx_mainnet_bound_claim_codes.sql','0020_dmx_mainnet_paid_claim_activations.sql'] : []),
      '0017_dmx_sepolia_retirement.sql',
      '0024_passkey_wallets.sql',
      '0025_passkey_wallet_claim_inventory.sql',
      '0026_passkey_recovery.sql',
      '0027_passkey_v1_cutover.sql',
      '0028_passkey_nfc_mint_intents.sql',
      '0029_recheck_passkey_transfer_failures.sql',
      '0030_passkey_private_preflight.sql',
      '0031_passkey_historical_refusals.sql',
      '0032_keep_historical_passkey_authorization.sql',
      '0033_passkey_historical_admission.sql',
      '0034_passkey_operation_indexes.sql',
      '0035_track_legacy_mint_writes.sql',
      '0036_passkey_challenge_network.sql',
      '0037_passkey_mainnet_mint_observer.sql'
    ]) {
      const sql = await readFile(resolve('cloud/workers/api/ops-migrations', file), 'utf8');
      await ops.batch(unstable_splitSqlQuery(sql).map((statement) => ops.prepare(statement)));
    }
    const commerce = await worker.getD1Database('COMMERCE_DB', name);
    await commerce
      .prepare(
        'CREATE TABLE commerce_authority_control(singleton INTEGER PRIMARY KEY, authority_state TEXT, revision INTEGER, documents_revision INTEGER)'
      )
      .run();
    await commerce.prepare("INSERT INTO commerce_authority_control VALUES(1,'d1',1,0)").run();
    const batchId = randomUUID();
    if (!testnet) {
      const now = Date.now();
      await ops.prepare(`INSERT INTO dmx_mainnet_claim_batches VALUES(? ,1,'dmx-mainnet-v1','bound',?,777,?,?,?,?)`)
        .bind(batchId,collection,createHash('sha256').update('local-passkey-fixture').digest('hex'),now,now,now).run();
    }
    const links = [];
    for (const tokenId of [6, 7]) {
      const code = randomUUID();
      const hash = createHash('sha256')
        .update(tarotCodeHashInput({ chainId, contractAddress: collection, tokenId, code }))
        .digest('hex');
      if (testnet) await ops.prepare('INSERT INTO tarot_claim_codes VALUES(?,?,?,?,?,NULL)')
        .bind(chainId, collection, tokenId, hash, Date.now()).run();
      else await ops.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES(?,1,?,?,?,?,NULL)')
        .bind(batchId,collection,tokenId,hash,Date.now()).run();
      links.push({
        tokenId,
        code,
        url: 'https://mons.shop/nfc?' + new URLSearchParams({ code, tokenId: String(tokenId), testnet: String(testnet) })
      });
    }
    timer = setInterval(() => {
      void anvil.rpc('anvil_mine', ['0x8']).catch(() => {});
    }, 1100);
    const api = await worker.getWorker(name);
    scheduler = setInterval(() => {
      void api.scheduled().catch(error => console.error('Local mint reconciliation failed', error.message));
    }, 5000);
    return { worker, chainId, links, collection, recipient, rpc: anvil.rpc, close };
  } catch (error) {
    await close();
    throw error;
  }
}
