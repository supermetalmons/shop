import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { checkCommerceReadiness } from '../../scripts/ops/checkCommerceReadiness.ts';
import { COMMERCE_STORAGE_CONTROLS } from '../../scripts/shared/commerceStateControl.ts';
import { inventoryDropConfigs } from '../../scripts/shared/dudeInventoryMaintenance.ts';
import { readCommerceMigrations, replayCommerceMigrations } from '../../scripts/shared/commerceMigrationReplay.ts';
import { checkCommerceDeploymentSchema, commerceReleaseAction } from '../../scripts/shared/currentCommerceSchema.ts';
import { sequentialD1QueryBatch } from '../../scripts/shared/commerceD1Audit.ts';
import { getPreorderConfig } from '../../shared/preorders.ts';
import { commerceTestLease, commerceTestNow, commerceTestQuery, createCurrentCommerceDatabase } from '../helpers/commerceDatabase.ts';

const generation = '00000000-0000-4000-8000-000000001099';

function fixture(t: TestContext) {
  const database = createCurrentCommerceDatabase(t);
  const configs = inventoryDropConfigs();
  commerceTestLease(database, () => {
    const insert = database.prepare(`INSERT INTO commerce_inventory_drops
      (drop_id, generation, ready, drop_family, items_per_box, max_dude_id, initialized_at_ms)
      VALUES (?, ?, 0, ?, ?, ?, 1000)`);
    for (const config of configs) insert.run(config.dropId, generation, config.dropFamily, config.itemsPerBox, config.maxDudeId);
    const names = ['commerce_inventory_initialization_insert_guard', 'commerce_inventory_initialization_apply'];
    const triggers = names.map(name => String(database.prepare('SELECT sql FROM sqlite_schema WHERE name=?').get(name)!.sql));
    for (const name of names) database.exec(`DROP TRIGGER ${name}`);
    try {
      const preorder = getPreorderConfig('mi_note_cards_devnet')!;
      for (const config of configs.filter(value => value.inventoryManifest)) database.prepare(`INSERT INTO commerce_inventory_initializations (
        drop_id, generation, lease_token, authority_revision, manifest_sha256, catalog_sha256, preorder_snapshot_sha256,
        source_preorder_id, source_cluster, source_collection, drop_family, items_per_box, pack_count, max_dude_id,
        excluded_card_ids_json, eligible_card_ids_json, created_at_ms, completed_at_ms
      ) VALUES (?, ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 1000, 1000)`).run(
        config.dropId, generation, generation, config.inventoryManifest!.sha256, '0'.repeat(64), '0'.repeat(64),
        preorder.preorderId, preorder.cluster, preorder.collection, config.dropFamily, config.itemsPerBox,
        config.inventoryManifest!.cardIds.length / config.itemsPerBox, config.maxDudeId, JSON.stringify(config.inventoryManifest!.cardIds));
    } finally {
      for (const trigger of triggers) database.exec(trigger);
    }
    database.exec(`INSERT INTO commerce_available_dudes (drop_id, dude_id, pool_position)
      SELECT drop_id, value, key FROM commerce_inventory_initializations, json_each(eligible_card_ids_json)`);
    database.exec("UPDATE commerce_inventory_drops SET ready=1; UPDATE commerce_authority_control SET dude_inventory_mode='rows'");
  });
  const queries: string[] = [];
  const execute = commerceTestQuery(database);
  checkCommerceDeploymentSchema(sequentialD1QueryBatch(execute))!.begin(execute)();
  const query = (sql: string) => { queries.push(sql); return execute(sql); };
  return { database, configs, query, queries };
}

test('readiness accepts initialized paused and active Commerce without scanning business rows', async t => {
  const { database, configs, query, queries } = fixture(t);
  const paused = await checkCommerceReadiness(query);
  assert.equal(paused.authorityState, 'paused');
  assert.equal(paused.inventoryDrops, configs.length);
  assert.equal(paused.inventoryMode, 'rows');
  assert.deepEqual(Object.values(paused.controls), Array(4).fill('table'));
  const businessTables = ['commerce_documents', 'commerce_available_dudes', 'commerce_inventory_words', 'commerce_notification_outbox',
    'commerce_delivery_recovery', 'commerce_pack_status_outbox', 'commerce_stripe_checkout_state',
    'commerce_receipt_claim_failure_outbox', 'stripe_order_disputes'];
  for (const table of businessTables) {
    const pattern = new RegExp(`\\b(?:FROM|JOIN)\\s+${table}\\b`, 'i');
    assert.match(`SELECT * FROM ${table}`, pattern);
    for (const sql of queries) assert.doesNotMatch(sql, pattern);
  }
  for (const sql of queries) assert.doesNotMatch(sql, /quick_check|integrity_check|foreign_key_check/i);
  for (const table of ['d1_migrations', 'commerce_preorder_cards', 'commerce_inventory_drops']) {
    const sql = queries.find(statement => statement.includes(`FROM ${table}`));
    assert.match(sql ?? '', /LIMIT \d+$/);
  }
  assert.equal(queries.length, 7);
  assert.equal(queries.filter(sql => sql.includes('FROM commerce_runtime_authority')).length, 1);
  commerceTestLease(database, () => database.exec(`UPDATE commerce_authority_control SET authority_state='d1',
    revision=revision+1, paused_at_ms=NULL, updated_at_ms=${commerceTestNow}`));
  assert.equal((await checkCommerceReadiness(query)).authorityState, 'd1');
});

test('readiness batches the authority, storage controls and inventory after schema verification', async t => {
  const { query } = fixture(t);
  const expected = await checkCommerceReadiness(query);
  const batches: string[][] = [];
  const singles: string[] = [];
  const executeBatch = sequentialD1QueryBatch(query);
  const actual = await checkCommerceReadiness(sql => {
    singles.push(sql);
    return query(sql);
  }, { queryBatch: statements => {
    batches.push(Object.keys(statements));
    return executeBatch(statements);
  } });
  assert.deepEqual(actual, expected);
  assert.deepEqual(batches, [
    ['migrations', 'catalog', 'tables'],
    ['audit', 'preorderCards', 'authority', 'inventory'],
  ]);
  assert.deepEqual(singles, []);
});

test('a missing or stale audit requires verification on every release until the current ledger passes', async t => {
  const { database, query } = fixture(t);
  const batch = sequentialD1QueryBatch(query);
  assert.equal(commerceReleaseAction(false, batch), 'ready');
  assert.equal(commerceReleaseAction(true, batch), 'audit');
  database.exec('DELETE FROM commerce_migration_audit');
  assert.equal(commerceReleaseAction(false, batch), 'audit');
  for (let i = 0; i < 2; i++) await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  assert.equal(database.prepare('SELECT * FROM commerce_migration_audit').get(), undefined);
  const target = checkCommerceDeploymentSchema(sequentialD1QueryBatch(query))!;
  target.begin(query)();
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
  database.exec('UPDATE d1_migrations SET id = id + 1 WHERE id = (SELECT MAX(id) FROM d1_migrations)');
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  assert.throws(() => target.begin(query), /history changed/);
  checkCommerceDeploymentSchema(sequentialD1QueryBatch(query))!.begin(query)();
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
});

test('a superseded audit cannot clear a later pending attempt or replace its success', async t => {
  const { query } = fixture(t);
  const target = checkCommerceDeploymentSchema(sequentialD1QueryBatch(query))!;
  const completeFirst = target.begin(query);
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  const completeSecond = target.begin(query);
  assert.throws(completeFirst, /newer audit started/);
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  completeSecond();
  assert.throws(completeFirst, /newer audit started/);
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
});

test('a migration between the two readiness batches blocks publication', async t => {
  const { database, query } = fixture(t);
  await assert.rejects(checkCommerceReadiness(query, { queryBatch: statements => {
    if ('audit' in statements) database.exec("INSERT INTO d1_migrations(name) VALUES ('9999_new.sql')");
    return sequentialD1QueryBatch(query)(statements);
  } }), /history changed/);
});

test('readiness only signals pending migrations for an exact historical checkpoint', async t => {
  const applied = readCommerceMigrations().slice(0, -1);
  const database = replayCommerceMigrations(applied);
  t.after(() => database.close());
  const query = commerceTestQuery(database);
  await assert.rejects(checkCommerceReadiness(query), /no such table: d1_migrations/);
  database.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  await assert.rejects(checkCommerceReadiness(query), /schema baseline is invalid/);
  const insert = database.prepare('INSERT INTO d1_migrations(name) VALUES (?)');
  for (const migration of applied) insert.run(migration.name);
  database.exec('CREATE TABLE _cf_metadata (key TEXT PRIMARY KEY, value TEXT)');
  await assert.rejects(checkCommerceReadiness(query), /requires the latest migration/);
  database.exec('CREATE UNIQUE INDEX unrecorded_index ON commerce_documents(document_kind)');
  await assert.rejects(checkCommerceReadiness(query), {
    message: `Commerce D1 schema unrecorded_index is invalid at ${applied.at(-1)!.name}.`,
  });
  database.exec(`DROP INDEX unrecorded_index;
    CREATE TRIGGER unrecorded_trigger BEFORE INSERT ON commerce_documents BEGIN SELECT 1; END`);
  await assert.rejects(checkCommerceReadiness(query), /Commerce D1 trigger inventory is invalid/);
  database.exec('DROP TRIGGER unrecorded_trigger');
  const batch = sequentialD1QueryBatch(query);
  for (const full of [false, true]) {
    assert.equal(commerceReleaseAction(full, batch), 'migrate');
    let calls = 0;
    assert.throws(() => commerceReleaseAction(full, statements => {
      if (++calls === 2) insert.run('9999_unexpected.sql');
      return batch(statements);
    }), /history changed/);
    database.exec("DELETE FROM d1_migrations WHERE name = '9999_unexpected.sql'");
  }
  await assert.rejects(checkCommerceReadiness(sql => sql.includes('FROM commerce_preorder_cards')
    ? query(sql).slice(1) : query(sql)), /preorder catalog is invalid/);
  database.exec('DELETE FROM d1_migrations WHERE id = 3');
  await assert.rejects(checkCommerceReadiness(query), /schema baseline is invalid/);
});

test('readiness rejects migration ledger drift and altered schema before reading controls', async t => {
  const { database, query, queries } = fixture(t);
  const migration = readCommerceMigrations().at(-1)!;
  database.prepare('DELETE FROM d1_migrations WHERE name=?').run(migration.name);
  await assert.rejects(checkCommerceReadiness(query), /schema .* invalid|(?:strict table|trigger) inventory is invalid/);
  database.prepare('INSERT INTO d1_migrations(name) VALUES (?)').run(migration.name);
  database.exec('DROP INDEX commerce_notification_outbox_family_due');
  await assert.rejects(checkCommerceReadiness(query), /schema .* invalid/);
  for (const sql of queries) assert.doesNotMatch(sql, /FROM commerce_(runtime_authority|inventory_drops)/);
});

test('readiness rejects strict table and preorder catalog drift', async t => {
  const { database, query } = fixture(t);
  await assert.rejects(checkCommerceReadiness(sql => sql.includes('FROM pragma_table_list')
    ? query(sql).map(row => ({ ...row, strict: 0 })) : query(sql)), /strict table inventory is invalid/);
  database.exec('DELETE FROM commerce_preorder_cards WHERE card_id = (SELECT MAX(card_id) FROM commerce_preorder_cards)');
  await assert.rejects(checkCommerceReadiness(query), /preorder catalog is invalid/);
});

test('readiness rejects an unavailable storage authority and a substituted readiness view', async t => {
  const { database, query } = fixture(t);
  for (const table of COMMERCE_STORAGE_CONTROLS) {
    const trigger = query(`SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND tbl_name = '${table}'
      AND sql LIKE '%BEFORE DELETE%'`)[0];
    database.exec('SAVEPOINT invalid_control');
    try {
      database.exec(`DROP TRIGGER ${trigger.name}; DELETE FROM ${table}; ${trigger.sql}`);
      await assert.rejects(checkCommerceReadiness(query), /ready storage/);
    } finally { database.exec('ROLLBACK TO invalid_control; RELEASE invalid_control'); }
  }
  database.exec('DROP VIEW commerce_runtime_authority; CREATE VIEW commerce_runtime_authority AS SELECT * FROM commerce_authority_control');
  await assert.rejects(checkCommerceReadiness(query), /schema commerce_runtime_authority is invalid/);
});

test('readiness rejects uninitialized or mismatched inventory headers and authority mode', async t => {
  const { query } = fixture(t);
  for (const patch of [null, { ready: 0 }, { generation: 'invalid' }, { items_per_box: 999 }, { initialized_at_ms: -1 },
    { available_count: null }, { assigned_count: 100_000 }]) {
    await assert.rejects(checkCommerceReadiness(sql => {
      const rows = query(sql);
      return sql.includes('FROM commerce_inventory_drops AS inventory') ? patch === null ? rows.slice(1)
        : rows.map((row, index) => index ? row : { ...row, ...patch }) : rows;
    }), /inventory|Inventory/);
  }
  await assert.rejects(checkCommerceReadiness(sql => {
    const rows = query(sql);
    return sql.includes('FROM commerce_runtime_authority')
      ? rows.map(row => ({ ...row, dude_inventory_mode: 'legacy' })) : rows;
  }), /initialized figure inventory/);
});

test('readiness verifies manifest metadata without reading individual available cards', async t => {
  const { query } = fixture(t);
  for (const patch of [{ manifest_sha256: '0'.repeat(64) }, { initialization_generation: 'another' },
    { eligible_card_ids_json: '[]' }, { completed_at_ms: null }]) {
    await assert.rejects(checkCommerceReadiness(sql => {
      const rows = query(sql);
      return sql.includes('FROM commerce_inventory_drops AS inventory')
        ? rows.map(row => row.manifest_sha256 == null ? row : { ...row, ...patch }) : rows;
    }), /manifest header is invalid/);
  }
});

test('readiness propagates remote query failures', async () => {
  await assert.rejects(checkCommerceReadiness(() => { throw new Error('D1 unavailable'); }), /D1 unavailable/);
});
