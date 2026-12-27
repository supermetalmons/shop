import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { readApiHarnessConfig, readApiIdentity, readApiWorkerConfig } from '../../../scripts/shared/workerConfig.ts';

test('alternate checkouts read their own Worker configuration and D1 migration directories', async t => {
  const project = mkdtempSync(join(tmpdir(), 'shop-alt-config-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const api = join(project, 'cloud/workers/api');
  mkdirSync(api, { recursive: true });
  writeFileSync(join(project, 'package.json'), '{"type":"module"}');
  const id = '11111111-1111-4111-8111-111111111111';
  writeFileSync(join(api, 'cloudflare.config.ts'), `export default {
    worker: { name: 'alternate-api', compatibilityDate: '2026-08-08',
      env: { OPS_DB: { type: 'd1', id: '${id}', name: 'alternate-ops' } } },
  };`);
  const raw = await readApiWorkerConfig(project);
  assert.equal(raw.name, 'alternate-api');
  assert.deepEqual(raw.d1_databases, [{ binding: 'OPS_DB', database_id: id, database_name: 'alternate-ops' }]);

  for (const migrationsDir of ['ops-history', 'updated-ops-history']) {
    writeFileSync(join(api, 'resources.json'), JSON.stringify({ databases: { ops: { id, migrationsDir } } }));
    const harness = await readApiHarnessConfig(project);
    assert.deepEqual(harness.d1_databases, [{ ...raw.d1_databases[0], remote: false, migrations_dir: join(api, migrationsDir) }]);
  }
  writeFileSync(join(api, 'resources.json'), '{"databases":{}}');
  await assert.rejects(readApiHarnessConfig(project), /Missing migration directory for OPS_DB/);
});

test('identity detects malformed inventory and reads the legacy JSONC only when the inventory is absent', async t => {
  const project = mkdtempSync(join(tmpdir(), 'shop-identity-'));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  const api = join(project, 'cloud/workers/api');
  mkdirSync(api, { recursive: true });
  const accountId = 'c'.repeat(32);
  writeFileSync(join(api, 'wrangler.jsonc'), `{ /* legacy */ "account_id":"${accountId}", "name":"legacy-api" }`);
  assert.deepEqual(await readApiIdentity(project), { accountId, apiWorkerName: 'legacy-api' });
  writeFileSync(join(api, 'resources.json'), JSON.stringify({ accountId: 'invalid', apiWorkerName: 'current-api' }));
  await assert.rejects(readApiIdentity(project));
  writeFileSync(join(api, 'resources.json'), JSON.stringify({ accountId, apiWorkerName: 'current-api' }));
  assert.deepEqual(await readApiIdentity(project), { accountId, apiWorkerName: 'current-api' });
});
