import assert from 'node:assert/strict';
import { mkdtempDisposableSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import type { TestContext } from 'node:test';
import type { Miniflare } from 'miniflare';
import { createTestHarness, unstable_splitSqlQuery } from 'wrangler';
import { COMMERCE_STORAGE_CONTROLS, type CommerceStorageControl } from '../../../../scripts/shared/commerceStateControl.ts';
import { readCommerceMigrations } from '../../../../scripts/shared/commerceMigrationReplay.ts';
import { readCommerceSchemaManifest } from '../../../../scripts/shared/commerceSchemaManifest.ts';
import { readD1Migrations } from '../../../../scripts/shared/d1MigrationReplay.ts';
import { DATABASE_SCHEMA_TARGETS, readDatabaseSchemaManifest } from '../../../../scripts/shared/databaseSchemaManifest.ts';
import { readApiHarnessConfig } from '../../../../scripts/shared/workerConfig.ts';

export async function createD1RuntimeServer(commerceMigrations?: string) {
  const production = await readApiHarnessConfig();
  const config = {
    ...production,
    main: resolve('cloud/workers/api/src/index.ts'),
    routes: undefined,
    d1_databases: production.d1_databases.map(database => database.binding === 'COMMERCE_DB' && commerceMigrations
      ? { ...database, migrations_dir: commerceMigrations } : database),
  };
  delete config.secrets;
  delete config.services;
  return createTestHarness({ root: resolve('.'), workers: [{ config }] });
}

export function stageCommerceMigrations(context: TestContext, initialVersion: number) {
  const migrations = readCommerceMigrations();
  const directory = mkdtempDisposableSync(join(tmpdir(), 'mons-commerce-migrations-'));
  context.after(() => directory.remove());
  let staged = 0;
  function stageThrough(version = migrations.length) {
    assert.ok(Number.isInteger(version) && version > staged && version <= migrations.length);
    for (const { name, sql } of migrations.slice(staged, version)) {
      writeFileSync(join(directory.path, name), sql, { flag: 'wx' });
    }
    staged = version;
    return migrations[version - 1];
  }
  stageThrough(initialVersion);
  return { directory: directory.path, stageThrough };
}

export function activateHistoricalStorage(db: D1Database, controls: readonly CommerceStorageControl[] = COMMERCE_STORAGE_CONTROLS) {
  return controls.flatMap(table => [
    db.prepare(`UPDATE ${table} SET preparation_state = 'preparing',
      source_documents_revision = (SELECT documents_revision FROM commerce_authority_control WHERE singleton = 1)`),
    db.prepare(`UPDATE ${table} SET preparation_state = 'ready', prepared_at_ms = 0`),
    db.prepare(`UPDATE ${table} SET storage_mode = 'table'`),
  ]);
}

export async function assertRuntimeMigrations(db: D1Database, schema: 'data' | 'ops' | 'commerce', through?: number) {
  const { migrations } = schema === 'commerce' ? readCommerceSchemaManifest() : readDatabaseSchemaManifest(schema);
  const { results } = await db.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>();
  assert.deepEqual(results.map(row => row.name), migrations.slice(0, through).map(migration => migration.name));
}

export async function migrateMiniflareOps(runtime: Miniflare) {
  const db = await runtime.getD1Database('OPS_DB');
  const { migrationsDirectory, label } = DATABASE_SCHEMA_TARGETS.ops;
  for (const { sql } of readD1Migrations(migrationsDirectory, label)) {
    await db.batch(unstable_splitSqlQuery(sql).map(statement => db.prepare(statement)));
  }
  return db;
}
