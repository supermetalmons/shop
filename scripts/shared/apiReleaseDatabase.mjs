import assert from 'node:assert/strict';
import { readdirSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { readD1Migrations } from './d1MigrationReplay.ts';

const api = 'cloud/workers/api';
const roles = { data: 'DATA_DB', ops: 'OPS_DB', commerce: 'COMMERCE_DB' };
const manifest = role => `scripts/generated/${role}SchemaManifest.json`;
const json = path => JSON.parse(readFileSync(path, 'utf8'));

function source(root, path) {
  const file = resolve(root, path);
  const segments = relative(root, file).split(sep);
  if (isAbsolute(path) || segments.some(part => !part || part.startsWith('.')) || realpathSync(file) !== file) {
    throw new Error(`Unexpected database release input: ${path}`);
  }
  return file;
}

export function verifyApiReleaseDatabase(root, output) {
  const apiRoot = realpathSync(join(root, api));
  const { accountId, apiWorkerName, databases } = json(join(apiRoot, 'resources.json'));
  assert.deepEqual(Object.keys(databases).sort(), Object.keys(roles).sort(), 'Unexpected shop D1 inventory.');
  const { settings } = json(join(output, 'config.json'));
  const worker = json(join(output, 'workers/default/worker.config.json'));
  assert.match(accountId, /^[0-9a-f]{32}$/i);
  assert.match(apiWorkerName, /^[a-z0-9][a-z0-9-]*$/);
  assert.equal(settings.accountId, accountId, 'API build and database release accounts differ.');
  assert.equal(worker.name, apiWorkerName, 'Unexpected Worker in database release.');
  const bindings = Object.fromEntries(Object.entries(worker.env).filter(([, value]) => value.type === 'd1')
    .map(([binding, { id, name }]) => [binding, { id, name }]));
  const expected = Object.fromEntries(Object.entries(roles).map(([role, binding]) => {
    const { id, name, migrationsDir } = databases[role];
    const folder = source(apiRoot, migrationsDir);
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.endsWith('.sql') && !entry.isFile()) throw new Error(`Unexpected database release input: ${entry.name}`);
    }
    const migrations = readD1Migrations(folder, role).map(({ name, checksum }) => ({ name, checksum }));
    assert.deepEqual(migrations, json(join(root, manifest(role))).migrations,
      `${role} migrations differ from the generated schema manifest.`);
    assert.match(id, /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);
    assert.ok(typeof name === 'string' && name.length > 0, `Missing D1 name for ${binding}.`);
    return [binding, { id, name }];
  }));
  assert.equal(new Set(Object.values(expected).map(({ id }) => id.toLowerCase())).size, Object.keys(roles).length,
    'The API release requires three distinct database IDs.');
  assert.deepEqual(bindings, expected, 'API build and database release bindings differ.');
}
