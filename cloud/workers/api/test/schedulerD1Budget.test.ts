import assert from 'node:assert/strict';
import test from 'node:test';
import { ETHEREUM_REVEAL_CATALOG_VERSION, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { SCHEDULED_JOB_EVENT, scheduledJobGroups } from '../../../../shared/scheduledJobs.ts';
import { runScheduledReconciliations } from '../src/workerScheduled.ts';
import vars from '../vars.json' with { type: 'json' };
import { createCommerceD1Harness, d1Database, type CommerceD1CallObservation } from './commerceD1Harness.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';
import { unusedEthereumRevealBindings } from './unusedEthereumRevealBindings.ts';

test('idle scheduler consolidates Commerce reads while preserving recovery and 111k event scanning', async t => {
  const calls: { database: string; statements: string[] }[] = [];
  const observe = (database: string) => (call: CommerceD1CallObservation) => {
    const statements = call.method === 'batch' ? call.statements : [call];
    calls.push({ database, statements: statements.map(statement => statement.sql) });
  };
  const commerce = createCommerceD1Harness({ observeCall: observe('Commerce') });
  const ops = createOpsTestDatabase();
  t.after(() => { commerce.database.close(); ops.close(); });
  const reveal = unusedEthereumRevealBindings();
  const watched: string[] = [];
  t.mock.method(reveal.ETHEREUM_REVEAL, 'getByName', (name: string) => ({
    async watchdog(deployment: EthereumRevealDeployment) {
      assert.equal(name, `${deployment.chainId}:${deployment.contractAddress}`);
      watched.push(deployment.deploymentId);
    },
  }));
  const contract = `0x${'11'.repeat(20)}`;
  const env: Partial<Env> = {
    ...reveal, ...vars,
    COMMERCE_DB: commerce.db, OPS_DB: d1Database(ops, undefined, undefined, observe('Ops')),
    ETHEREUM_111K_CHAIN_ID: '31337', ETHEREUM_111K_CONTRACT_ADDRESS: contract,
    ETHEREUM_111K_DEPLOYMENT_BLOCK: '2', ETHEREUM_111K_RPC_URL: 'http://127.0.0.1:8545/',
  };
  commerce.database.prepare(`UPDATE ethereum_111k_control SET paused = 0, paused_at_ms = NULL,
    revision = revision + 1, chain_id = 31337, contract_address = ?, updated_at_ms = ?`).run(contract, Date.now());
  const jobs: Record<string, unknown>[] = [];
  const stripeCompletions: Record<string, unknown>[] = [];
  t.mock.method(console, 'log', (entry: Record<string, unknown>) => {
    if (entry.event === SCHEDULED_JOB_EVENT) jobs.push(entry);
    if (entry.event === 'stripe_fulfillment_reconciliation_completed') stripeCompletions.push(entry);
  });
  let head = 256;
  const scans: Array<{ address: string; fromBlock: string; toBlock: string }> = [];
  t.mock.method(globalThis, 'fetch', async (url: Parameters<typeof fetch>[0], init?: RequestInit) => {
    assert.equal(String(url), env.ETHEREUM_111K_RPC_URL);
    const { method, params, id } = JSON.parse(String(init?.body));
    if (method === 'eth_getLogs') scans.push(params[0]);
    const result = method === 'eth_chainId' ? '0x7a69' : method === 'eth_blockNumber' ? `0x${head.toString(16)}`
      : method === 'eth_getLogs' ? [] : assert.fail(`Unexpected RPC ${method}`);
    return Response.json({ jsonrpc: '2.0', id, result });
  });

  const register = ops.prepare(`INSERT INTO ethereum_reveal_deployments
    (deployment_id, drop_id, chain_id, contract_address, metadata_base_uri, deployment_block, catalog_version, template_json,
      template_sha256, state, revision, created_at_ms, updated_at_ms, provisioned_at_ms, activated_at_ms)
    VALUES (?,?,?,?,?,2,?,?,?,'active',3,1,1,1,1)`);
  const template = JSON.stringify({ name: '{{tokenId}}', description: '', image: 'https://cdn.lil.org/nft/111k/placeholder.png', attributes: [] });
  for (const [fromBlock, registered] of [['0x2', false], ['0xc0', true]] as const) {
    if (registered) {
      register.run('test-mainnet', '111k', 1, `0x${'22'.repeat(20)}`, 'https://cdn.mons.shop/111k/test-mainnet/',
        ETHEREUM_REVEAL_CATALOG_VERSION, template, 'a'.repeat(64));
      register.run('test-sepolia', '111k_devnet', 11155111, `0x${'33'.repeat(20)}`, 'https://cdn.mons.shop/111k-sepolia/test-sepolia/',
        ETHEREUM_REVEAL_CATALOG_VERSION, template, 'b'.repeat(64));
    }
    calls.length = jobs.length = scans.length = stripeCompletions.length = 0;
    await runScheduledReconciliations(env as Env, AbortSignal.timeout(10_000));
    assert.deepEqual(jobs.map(entry => entry.job).sort(), Object.keys(scheduledJobGroups).sort());
    assert.ok(jobs.every(entry => entry.outcome === 'succeeded' && entry.failed === 0));
    assert.deepEqual(stripeCompletions, [{
      event: 'stripe_fulfillment_reconciliation_completed', candidates: 0, enqueued: 0, failed: 0,
    }]);
    const paged = jobs.filter(entry => entry.stopReason === 'drained');
    assert.equal(paged.length, 6);
    assert.ok(paged.every(entry => entry.inspected === 0 && entry.hasMore === false));
    assert.equal(scans.length, 1);
    assert.equal(scans[0].address, contract);
    assert.equal(scans[0].fromBlock, fromBlock);
    assert.equal(scans[0].toBlock, `0x${head.toString(16)}`);
    const cursor = commerce.database.prepare('SELECT next_block, scan_end_block FROM ethereum_reconciliation_cursor').get();
    assert.deepEqual({ ...cursor }, { next_block: head + 1, scan_end_block: null });
    assert.deepEqual(watched.sort(), registered ? ['test-mainnet', 'test-sepolia'] : []);
    const updated = ops.prepare('SELECT deployment_id FROM ethereum_reveal_deployments WHERE updated_at_ms > 1 ORDER BY deployment_id').all();
    assert.deepEqual(updated.map(row => row.deployment_id), watched);
    const statements = calls.flatMap(call => call.statements);
    assert.ok(statements.every(sql => !sql.includes('commerce_preorder_')));
    assert.equal(statements.filter(sql => sql.includes('FROM passkey_nfc_claims')).length, 2);
    assert.ok(statements.some(sql => sql.includes('FROM passkey_transfer_intents') && sql.includes('reconcile_at_ms')));
    assert.ok(statements.some(sql => sql.includes('FROM ethereum_reveal_deployments')));
    const count = (database: string) => calls.filter(call => call.database === database).length;
    const totals = `${calls.length} direct D1 calls (${count('Commerce')} Commerce, ${count('Ops')} Ops), ${statements.length} SQL statements`;
    t.diagnostic(totals);
    assert.ok(calls.length <= 22 + watched.length, totals);
    head += 25;
  }
});
