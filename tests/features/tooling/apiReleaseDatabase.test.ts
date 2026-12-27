import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { verifyApiReleaseDatabase } from '../../../scripts/shared/apiReleaseDatabase.mjs';

test('database release gates use their own inventory, migrations and manifests', t => {
  const fixture = mkdtempSync(join(tmpdir(), 'mons-gate-identity-'));
  t.after(() => rmSync(fixture, { recursive: true, force: true }));
  const root = join(fixture, 'checkout');
  function write(file: string, content: string) {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, content);
  }
  const accountId = 'a'.repeat(32);
  const api = 'cloud/workers/api';
  const makeResource = (n: number) => ({ id: `00000000-0000-4000-8000-00000000000${n}`, name: `test-${n}`, migrationsDir: `db-${n}` });
  const databases = { data: makeResource(1), ops: makeResource(2), commerce: makeResource(3) };
  const inventory = { accountId, apiWorkerName: 'shop-test', databases };
  const resources = `${api}/resources.json`;
  write(join(root, resources), JSON.stringify(inventory));
  const migration = '0001_create_table.sql';
  for (const [role, db] of Object.entries(databases)) {
    const sql = `CREATE TABLE ${role}(id INTEGER PRIMARY KEY);`;
    write(join(root, api, db.migrationsDir, migration), sql);
    write(join(root, 'scripts/generated', `${role}SchemaManifest.json`), JSON.stringify({
      migrations: [{ name: migration, checksum: createHash('sha256').update(sql).digest('hex') }],
    }));
  }
  const opsFile = join(api, databases.ops.migrationsDir, migration);
  const worker = { name: inventory.apiWorkerName, env: {
    DATA_DB: { type: 'd1', ...databases.data }, OPS_DB: { type: 'd1', ...databases.ops }, COMMERCE_DB: { type: 'd1', ...databases.commerce },
  }};
  const output = join(fixture, 'output');
  const workerConfig = join(output, 'workers/default/worker.config.json');
  write(join(output, 'config.json'), JSON.stringify({ settings: { accountId } }));
  write(workerConfig, JSON.stringify(worker));
  verifyApiReleaseDatabase(root, output);

  const sql = 'CREATE TABLE ops(id INTEGER PRIMARY KEY);';
  write(join(root, opsFile), 'SELECT 1');
  assert.throws(() => verifyApiReleaseDatabase(root, output), /differ from the generated schema manifest/);
  write(join(root, opsFile), sql);
  write(join(root, api, databases.ops.migrationsDir, '0002_unrecorded.sql'), sql);
  assert.throws(() => verifyApiReleaseDatabase(root, output), /differ from the generated schema manifest/);
  rmSync(join(root, api, databases.ops.migrationsDir, '0002_unrecorded.sql'));

  worker.env.OPS_DB.id = 'ffffffff-ffff-4fff-8fff-ffffffffffff';
  write(workerConfig, JSON.stringify(worker));
  assert.throws(() => verifyApiReleaseDatabase(root, output), /bindings differ/);
  write(join(root, resources), JSON.stringify({ ...inventory, databases: { ...databases, ops: { ...databases.ops, id: databases.data.id } } }));
  assert.throws(() => verifyApiReleaseDatabase(root, output), /distinct database IDs/);
  write(join(root, resources), JSON.stringify(inventory));
  write(join(output, 'config.json'), JSON.stringify({ settings: { accountId: 'b'.repeat(32) } }));
  assert.throws(() => verifyApiReleaseDatabase(root, output), /accounts differ/);
  write(join(output, 'config.json'), JSON.stringify({ settings: { accountId } }));

  const external = join(fixture, 'external.sql');
  write(external, sql);
  rmSync(join(root, opsFile));
  symlinkSync(external, join(root, opsFile));
  assert.throws(() => verifyApiReleaseDatabase(root, output), /Unexpected database release input/);
});
