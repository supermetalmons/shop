import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { build } from 'esbuild';
import { Miniflare, Response as WorkerResponse } from 'miniflare';
import { createPublicClient, encodeDeployData, http, parseAbi } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { sepolia } from 'viem/chains';
import { unstable_splitSqlQuery } from 'wrangler';
import { startAnvil } from '../../cloud/workers/api/runtime-test/anvil.ts';
import { tarotCodeHashInput } from '../../shared/ethereum/tarot.ts';
import { PASSKEY_SAFE_CONTRACTS } from '../../shared/passkeySafe.ts';

export async function localFixture() {
  const anvil = await startAnvil({ chainId: sepolia.id, hardfork: 'osaka' });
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
    const local = createPublicClient({ chain: sepolia, transport: http(anvil.rpcUrl) });
    const [admin, recipient] = await anvil.rpc('eth_accounts');
    const authorization = generatePrivateKey();
    const sponsor = generatePrivateKey();
    const relayer = generatePrivateKey();
    for (const key of [sponsor, relayer])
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
    const vars = {
      ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: collection,
      ETHEREUM_TAROT_SEPOLIA_DEPLOYMENT_BLOCK: '1',
      ETHEREUM_TAROT_SEPOLIA_ENABLED: 'true',
      ETHEREUM_TAROT_SEPOLIA_SPONSORSHIP_ENABLED: 'true',
      ETHEREUM_SEPOLIA_PASSKEYS_ENABLED: 'true',
      ALCHEMY_MI_NOTE_API_KEY: 'local-test-only',
      ETHEREUM_TAROT_SEPOLIA_SIGNER_SECRET: authorization,
      ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET: relayer,
      PASSKEY_SAFE_SEPOLIA_SPONSOR_SECRET: sponsor,
      ETHEREUM_TAROT_SEPOLIA_MAX_CLAIM_FEE_WEI: '1500000000000000'
    };
    const wrangler = JSON.parse(await readFile('cloud/workers/api/wrangler.jsonc'));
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
                assert.equal(new URL(request.url).hostname, 'eth-sepolia.g.alchemy.com');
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
      '0035_track_legacy_mint_writes.sql'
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
    const links = [];
    for (const tokenId of [6, 7]) {
      const code = randomUUID();
      const hash = createHash('sha256')
        .update(tarotCodeHashInput({ chainId: sepolia.id, contractAddress: collection, tokenId, code }))
        .digest('hex');
      await ops
        .prepare('INSERT INTO tarot_claim_codes VALUES(?,?,?,?,?,NULL)')
        .bind(sepolia.id, collection, tokenId, hash, Date.now())
        .run();
      links.push({
        tokenId,
        code,
        url: 'https://mons.shop/nfc?' + new URLSearchParams({ code, tokenId: String(tokenId), testnet: 'true' })
      });
    }
    timer = setInterval(() => {
      void anvil.rpc('anvil_mine', ['0x8']).catch(() => {});
    }, 1100);
    const api = await worker.getWorker(name);
    scheduler = setInterval(() => {
      void api.scheduled().catch(error => console.error('Local mint reconciliation failed', error.message));
    }, 5000);
    return { worker, links, collection, recipient, rpc: anvil.rpc, close };
  } catch (error) {
    await close();
    throw error;
  }
}
