import assert from 'node:assert/strict';
import test from 'node:test';
import { readDatabaseSchemaManifest } from '../../../../scripts/shared/databaseSchemaManifest.ts';
import { captureD1SchemaObjects } from '../../../../scripts/shared/d1SchemaManifest.ts';
import { createDataTestDatabase, createOpsTestDatabase } from './d1TestDatabase.ts';

for (const [role, create] of [['ops', createOpsTestDatabase], ['data', createDataTestDatabase]] as const) {
  test(`${role} fixtures isolate writes and match the latest schema`, () => {
    const manifest = readDatabaseSchemaManifest(role);
    const current = manifest.checkpoints[manifest.migrations.at(-1)!.name].objects;
    for (let copy = 0; copy < 3; copy++) {
      using database = create();
      assert.equal(database.prepare('PRAGMA foreign_keys').get()?.foreign_keys, 1);
      if (role === 'ops') assert.equal(database.prepare('SELECT total_changes() AS count').get()?.count, 0);
      assert.deepEqual(captureD1SchemaObjects(database), current);
      database.exec('CREATE TABLE sentinel (id INTEGER PRIMARY KEY)');
    }
  });
}

test('Ops fixtures replay migration hooks independently of the current schema cache', () => {
  const versions: number[] = [];
  using historical = createOpsTestDatabase(2, (_database, version) => versions.push(version));
  assert.deepEqual(versions, [1, 2]);
  const manifest = readDatabaseSchemaManifest('ops');
  assert.deepEqual(captureD1SchemaObjects(historical), manifest.checkpoints[manifest.migrations[1].name].objects);

  using seeded = createOpsTestDatabase(undefined, (database, version) => {
    if (version === 1) database.exec('CREATE TABLE sentinel (id INTEGER PRIMARY KEY)');
  });
  assert.ok(seeded.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sentinel'").get());
  using current = createOpsTestDatabase();
  assert.equal(current.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'sentinel'").get(), undefined);
});
