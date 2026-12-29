import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { reconcileEthereumReveals } from '../src/ethereumRevealReconciliation.ts';
import { isSupportedRevealDeployment } from '../src/ethereumRevealCatalog.ts';
import { bundledRevealOrigin } from '../src/ethereumRevealCollectionBlocks.ts';
import { getRevealCatalogDescriptor, getSupportedRevealCatalogVersions } from '../../../../shared/ethereum/revealCatalogRegistry.ts';
import { parseEthereumRevealDeployment, type EthereumRevealDeployment } from '../../../../shared/ethereum/revealDeployment.ts';
import { scheduledRevealWatchdog, type ScheduledRevealWatchdog } from '../../../../shared/scheduledJobs.ts';
import type { ReconciliationResult } from '../src/reconciliationResult.ts';
import { d1Database } from './commerceD1Harness.ts';
import { createOpsTestDatabase } from './d1TestDatabase.ts';

function fixture(count: number, failId?: string, failUpdate?: string,
  proof?: (deployment: EthereumRevealDeployment) => ScheduledRevealWatchdog | undefined) {
  const rows = Array.from({ length: count }, (_, index) => ({
    deployment_id: `test-${index.toString().padStart(3, '0')}`, drop_id: '111k_devnet', chain_id: 11155111,
    contract_address: `0x${(index + 1).toString(16).padStart(40, '0')}`,
    metadata_base_uri: `https://cdn.mons.shop/111k-sepolia/test-${index.toString().padStart(3, '0')}/`,
    deployment_block: 100, catalog_version: '111k-v5',
    template_json: JSON.stringify({ name: '{{tokenId}}', description: '', image: 'https://cdn.lil.org/nft/111k/placeholder.png', attributes: [] }),
    template_sha256: 'a'.repeat(64), state: 'active', revision: 3, created_at_ms: index,
    updated_at_ms: index, provisioned_at_ms: 1, activated_at_ms: 2, last_error: null,
    retired_at_ms: null as number | null, replacement_deployment_id: null as string | null,
    origin_manifest_sha256: null as string | null, origin_collection_blocks_sha256: null as string | null,
    effective_package_sha256: null as string | null, effective_catalog_sha256: null as string | null, catalog_revision: 0,
    effective_catalog_version: null as string | null, catalog_update_id: null as string | null,
    catalog_update_started_at_ms: null as number | null,
  }));
  const visited: string[] = [];
  const names: string[] = [];
  let concurrency = 0;
  let peak = 0;
  const env = {
    OPS_DB: { prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async all<T>() {
              using db = new DatabaseSync(':memory:');
              const columns = Object.keys(rows[0]);
              db.exec('CREATE TABLE ethereum_reveal_deployments (' + columns.join(',') + ')');
              const insert = db.prepare('INSERT INTO ethereum_reveal_deployments VALUES (' + columns.map(() => '?').join(',') + ')');
              for (const row of rows) insert.run(...Object.values(row));
              assert.ok(values.length === 1 && typeof values[0] === 'string');
              return { results: db.prepare(sql).all(values[0]) as T[] };
            },
            async run() {
              assert.match(sql, /SET updated_at_ms=MAX\(updated_at_ms,\?\)\s+WHERE deployment_id=\? AND retired_at_ms IS NULL/);
              assert.equal(typeof values[0], 'number');
              if (values[1] === failUpdate) throw new Error('Cannot update this deployment.');
              const row = rows.find(value => value.deployment_id === values[1]);
              assert.ok(row);
              if (row.retired_at_ms === null) row.updated_at_ms = Math.max(row.updated_at_ms, Number(values[0]));
            },
          };
        },
      };
    } },
    ETHEREUM_REVEAL: { getByName(name: string) {
      names.push(name);
      return { async watchdog(deployment: EthereumRevealDeployment): Promise<void | ScheduledRevealWatchdog> {
        concurrency++;
        peak = Math.max(peak, concurrency);
        visited.push(deployment.deploymentId);
        try {
          await new Promise<void>(resolve => setImmediate(resolve));
          if (deployment.deploymentId === failId) throw new Error('RPC unavailable');
          return proof?.(deployment);
        } finally { concurrency--; }
      } };
    } },
  };
  return { env, visited, names, rows, peak: () => peak };
}

test('watchdog rotates a bounded page so later deployments are not starved', async () => {
  const { env, visited, names, rows, peak } = fixture(105);
  const first = await reconcileEthereumReveals(env, new AbortController().signal);
  assert.deepEqual(first, { attempted: 100, completed: 100, deferred: 0, skipped: 0, failed: 0, hasMore: true, stopReason: 'item-limit' });
  assert.equal(visited.length, 100);
  assert.ok(rows.slice(0, 100).every(row => row.updated_at_ms > 105));
  assert.equal(rows[104].updated_at_ms, 104);
  await reconcileEthereumReveals(env, new AbortController().signal);
  assert.equal(new Set(visited).size, 105);
  assert.deepEqual(visited.slice(100, 105), ['test-100', 'test-101', 'test-102', 'test-103', 'test-104']);
  assert.equal(names[0], `11155111:0x${'1'.padStart(40, '0')}`);
  assert.equal(peak(), 4);
});

test('watchdog excludes explicitly retired deployments even when their catalog is current', async () => {
  const { env, visited, rows } = fixture(130);
  for (const row of rows.slice(0, 125)) {
    row.state = 'paused';
    row.retired_at_ms = 100;
    row.replacement_deployment_id = 'test-129';
  }
  const retired = structuredClone(rows.slice(0, 125));
  const result = await reconcileEthereumReveals(env, new AbortController().signal);
  assert.equal(result.attempted, 5);
  assert.deepEqual(visited, ['test-125', 'test-126', 'test-127', 'test-128', 'test-129']);
  assert.deepEqual(rows.slice(0, 125), retired);
});

test('watchdog keeps normal recovery and publication running during an online catalog update', async () => {
  const { env, visited, rows } = fixture(1);
  rows[0].catalog_update_id = 'catalog-online';
  rows[0].catalog_update_started_at_ms = 1;
  const result = await reconcileEthereumReveals(env, new AbortController().signal);
  assert.equal(result.completed, 1);
  assert.deepEqual(visited, ['test-000']);
  assert.equal(rows[0].state, 'active');
});

test('watchdog serves newly activated packages outside the Worker catalog list and skips unregistered versions', async () => {
  const { env, visited, rows } = fixture(4);
  for (const row of rows) Object.assign(row, { effective_catalog_version: '111k-v999999', effective_catalog_sha256: 'b'.repeat(64), catalog_revision: 1 });
  rows[1].effective_package_sha256 = rows[2].effective_package_sha256 = rows[3].effective_package_sha256 = 'a'.repeat(64);
  rows[2].retired_at_ms = 100;
  rows[3].catalog_version = '111k-v4';
  assert.equal((await reconcileEthereumReveals(env, new AbortController().signal)).completed, 1);
  assert.deepEqual(visited, ['test-001']);
});

test('watchdog excludes conflicting pinned origins and effective manifests before counting a page', async () => {
  const { env, visited, rows } = fixture(126);
  const origin = bundledRevealOrigin('111k-v5')!;
  const effective = bundledRevealOrigin('111k-v6')!;
  for (const row of rows) Object.assign(row, {
    origin_manifest_sha256: origin.manifestSha256, origin_collection_blocks_sha256: origin.collectionBlocksSha256,
    effective_catalog_version: effective.catalogVersion, effective_catalog_sha256: effective.manifestSha256, catalog_revision: 1,
  });
  for (const [index, row] of rows.slice(0, 120).entries()) {
    if (index % 4 === 0) row.catalog_version = '111k-v4';
    if (index % 4 === 1) row.origin_manifest_sha256 = 'a'.repeat(64);
    if (index % 4 === 2) row.origin_collection_blocks_sha256 = 'b'.repeat(64);
    if (index % 4 === 3) row.effective_catalog_sha256 = 'c'.repeat(64);
    if (index % 8 < 3) row.effective_package_sha256 = 'd'.repeat(64);
  }
  Object.assign(rows[120], { effective_catalog_version: null, effective_catalog_sha256: null, catalog_revision: 0 });
  Object.assign(rows[121], { catalog_version: '111k-v4', origin_manifest_sha256: null, origin_collection_blocks_sha256: null });
  Object.assign(rows[122], { effective_catalog_version: '111k-v999999', effective_catalog_sha256: 'e'.repeat(64),
    effective_package_sha256: 'f'.repeat(64) });
  const invalid = structuredClone(rows.slice(0, 120));
  const expected = rows.map(parseEthereumRevealDeployment).filter(isSupportedRevealDeployment).map(row => row.deploymentId);
  assert.deepEqual(expected, ['test-120', 'test-121', 'test-122', 'test-123', 'test-124', 'test-125']);
  const result = await reconcileEthereumReveals(env, new AbortController().signal);
  assert.deepEqual(visited, expected);
  assert.deepEqual(rows.slice(0, 120), invalid);
  assert.deepEqual(result, { attempted: 6, completed: 6, deferred: 0, skipped: 0, failed: 0 });
});

test('migrated Ops SQL filters by packaged origin or legacy effective catalog before limiting the watchdog page', async () => {
  using db = createOpsTestDatabase();
  const { env, rows, visited } = fixture(106);
  const insert = db.prepare(`INSERT INTO ethereum_reveal_deployments(deployment_id,drop_id,chain_id,contract_address,
    metadata_base_uri,deployment_block,catalog_version,origin_manifest_sha256,origin_collection_blocks_sha256,
    template_json,template_sha256,state,revision,created_at_ms,updated_at_ms,provisioned_at_ms,activated_at_ms)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'active',3,?,?,1,2)`);
  const claim = db.prepare(`UPDATE ethereum_reveal_deployments SET catalog_update_id='batch',catalog_update_started_at_ms=4,
    revision=4 WHERE deployment_id=?`);
  const activate = db.prepare(`UPDATE ethereum_reveal_deployments SET effective_catalog_version=?, effective_catalog_sha256=?,
    effective_package_sha256=?, catalog_revision=1, revision=5 WHERE deployment_id=?`);
  const release = db.prepare(`UPDATE ethereum_reveal_deployments SET catalog_update_id=NULL,catalog_update_started_at_ms=NULL,
    revision=6 WHERE deployment_id=?`);
  for (const target of ['111k-v6', '111k-v999999']) {
    db.prepare('INSERT INTO ethereum_reveal_catalog_versions VALUES(?,?,?)')
      .run(target, getRevealCatalogDescriptor(target)?.manifestSha256 ?? 'b'.repeat(64),
        bundledRevealOrigin(target)?.collectionBlocksSha256 ?? 'c'.repeat(64));
  }
  for (const [index, row] of rows.entries()) {
    const origin = index < 100 || index === 101 ? '111k-v4' : '111k-v5';
    const pin = bundledRevealOrigin(origin);
    insert.run(row.deployment_id, row.drop_id, row.chain_id, row.contract_address, row.metadata_base_uri,
      row.deployment_block, origin, pin?.manifestSha256 ?? null, pin?.collectionBlocksSha256 ?? null,
      row.template_json, row.template_sha256, index, index);
    if (index === 103) continue;
    const target = index === 100 || index === 102 ? '111k-v999999' : '111k-v6';
    const packaged = index !== 101 && index !== 102 && index !== 104;
    claim.run(row.deployment_id);
    activate.run(target, getRevealCatalogDescriptor(target)?.manifestSha256 ?? 'b'.repeat(64),
      packaged ? 'a'.repeat(64) : null, row.deployment_id);
    release.run(row.deployment_id);
  }
  db.exec(`UPDATE ethereum_reveal_deployments SET state='paused',revision=7 WHERE deployment_id='test-104';
    UPDATE ethereum_reveal_deployments SET retired_at_ms=8,replacement_deployment_id='test-105',revision=8
    WHERE deployment_id='test-104'`);
  const expected = db.prepare('SELECT * FROM ethereum_reveal_deployments ORDER BY updated_at_ms').all()
    .map(parseEthereumRevealDeployment).filter(row => row.retiredAtMs == null && isSupportedRevealDeployment(row))
    .map(row => row.deploymentId);
  assert.deepEqual(expected, ['test-100', 'test-101', 'test-103', 'test-105']);
  const result = await reconcileEthereumReveals({ ...env, OPS_DB: d1Database(db) }, new AbortController().signal);
  assert.deepEqual(visited, expected);
  assert.equal(result.completed, expected.length);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM ethereum_reveal_deployments WHERE updated_at_ms<>created_at_ms').get()!.n, expected.length);
});

test('watchdog serves deployments on each installed catalog', async () => {
  const versions = getSupportedRevealCatalogVersions();
  const { env, visited, rows } = fixture(versions.length);
  rows.forEach((row, index) => { row.catalog_version = versions[index]; });
  for (let offset = 0; offset < rows.length; offset += 100) {
    await reconcileEthereumReveals(env, new AbortController().signal);
  }
  assert.deepEqual(new Set(visited), new Set(rows.map(row => row.deployment_id)));
});

for (const catalogVersion of ['111k-v1', '111k-v2', '111k-v3']) test(`watchdog excludes retired catalog ${catalogVersion} before its bounded page without changing historical rows`, async () => {
  const { env, visited, rows } = fixture(130);
  for (const row of rows.slice(0, 125)) row.catalog_version = catalogVersion;
  const historical = structuredClone(rows.slice(0, 125));
  const summary = await reconcileEthereumReveals(env, new AbortController().signal);
  assert.deepEqual(summary, { attempted: 5, completed: 5, deferred: 0, skipped: 0, failed: 0 });
  assert.deepEqual(visited, ['test-125', 'test-126', 'test-127', 'test-128', 'test-129']);
  assert.deepEqual(rows.slice(0, 125), historical);
});

test('one failed deployment rotates and does not prevent subsequent watchdog groups', async () => {
  const { env, visited, rows } = fixture(105, 'test-000');
  let summary: ReconciliationResult | undefined;
  await assert.rejects(reconcileEthereumReveals(env, new AbortController().signal, { onResult: value => { summary = value; } }), /needs retry/);
  assert.equal(visited.length, 100);
  assert.ok(visited.includes('test-099'));
  assert.ok(rows[0].updated_at_ms > 105);
  assert.equal(summary?.attempted, 100);
  assert.equal(summary?.completed, 99);
  assert.equal(summary?.failed, 1);
  await assert.rejects(reconcileEthereumReveals(env, new AbortController().signal), /needs retry/);
  assert.equal(new Set(visited).size, 105);
});

test('a failed timestamp update only affects its own deployment', async () => {
  const { env, visited, rows } = fixture(6, undefined, 'test-001');
  let summary: ReconciliationResult | undefined;
  await assert.rejects(reconcileEthereumReveals(env, new AbortController().signal, {
    onResult: value => { summary = value; },
  }), /needs retry/);
  assert.equal(visited.length, 6);
  assert.equal(rows[1].updated_at_ms, 1);
  assert.ok(rows.every((row, index) => index === 1 || row.updated_at_ms > 6));
  assert.deepEqual(summary, { attempted: 6, completed: 5, failed: 1, skipped: 0, deferred: 0 });
});

test('watchdog rotation skips malformed deployments and preserves concurrent changes', async () => {
  const { env, rows, visited } = fixture(3);
  rows[0].template_json = '{}';
  const running = reconcileEthereumReveals(env, new AbortController().signal);
  rows[1].retired_at_ms = 100;
  rows[2].updated_at_ms = Number.MAX_SAFE_INTEGER;
  await assert.rejects(running, /needs retry/);
  assert.deepEqual(visited, ['test-001', 'test-002']);
  assert.equal(rows[0].updated_at_ms, 0);
  assert.equal(rows[1].updated_at_ms, 1);
  assert.equal(rows[2].updated_at_ms, Number.MAX_SAFE_INTEGER);
});

test('watchdog honors cancellation before starting work and reports an empty summary', async () => {
  const { env, visited } = fixture(8);
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  let summary: ReconciliationResult | undefined;
  await assert.rejects(reconcileEthereumReveals(env, controller.signal, { onResult: value => { summary = value; } }), /cancelled/);
  assert.deepEqual(visited, []);
  assert.deepEqual(summary, { attempted: 0, completed: 0, deferred: 0, skipped: 0, failed: 0 });
});

for (const stalled of [1, 4]) test(`watchdog yields to later deployments when ${stalled} of 4 calls stall`, async () => {
  const { env, visited } = fixture(5);
  const controller = new AbortController();
  const blocked = Promise.withResolvers<void>();
  let summary: ReconciliationResult | undefined;
  env.ETHEREUM_REVEAL.getByName = () => ({
    async watchdog(deployment) {
      visited.push(deployment.deploymentId);
      if (visited.length <= stalled) await blocked.promise;
    },
  });
  setImmediate(() => controller.abort(new Error('deadline')));
  await assert.rejects(reconcileEthereumReveals(env, controller.signal, {
    onResult: value => { summary = value; },
  }), /deadline/);
  blocked.resolve();
  assert.deepEqual(visited, ['test-000', 'test-001', 'test-002', 'test-003']);
  assert.deepEqual(summary, { attempted: 4, completed: 4 - stalled, failed: stalled, skipped: 0, deferred: 0 });
  await reconcileEthereumReveals(env, new AbortController().signal);
  assert.equal(visited[4], 'test-004');
});

test('scheduled proof is emitted only for successful, active and idle watchdogs matching the selected package', async t => {
  const logs: unknown[] = [];
  t.mock.method(console, 'log', (entry: unknown) => logs.push(entry));
  const { env, rows } = fixture(9, 'test-007', 'test-008', deployment => {
    if (deployment.deploymentId === 'test-005') return;
    return { ...scheduledRevealWatchdog({ ...deployment, state: 'active', lastError: null, catalogUpdateId: null,
      effectivePackageSha256: deployment.deploymentId === 'test-006' ? 'd'.repeat(64) : 'c'.repeat(64) })!,
    privateIdentity: 'DO-NOT-PUBLISH' };
  });
  const target = getRevealCatalogDescriptor('111k-v22')!;
  for (const row of rows) Object.assign(row, { effective_catalog_version: target.catalogVersion, effective_catalog_sha256: target.manifestSha256,
    effective_package_sha256: 'c'.repeat(64), catalog_revision: 1 });
  rows[1].state = 'paused';
  rows[2].catalog_update_id = 'in-progress';
  rows[2].catalog_update_started_at_ms = 123;
  Object.assign(rows[3], { last_error: 'metadata-conflict' });
  rows[4].effective_package_sha256 = null;
  await assert.rejects(reconcileEthereumReveals(env, new AbortController().signal), /needs retry/);
  assert.deepEqual(logs, [{
    event: 'scheduled_reconciliation_job_reveal_watchdog', outcome: 'succeeded', deploymentId: 'test-000',
    registryRevision: 3, catalogRevision: 1, catalogVersion: '111k-v22',
    manifestSha256: target.manifestSha256, packageSha256: 'c'.repeat(64),
  }]);
});
