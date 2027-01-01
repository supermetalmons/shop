import assert from 'node:assert/strict';
import type { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { unstable_splitSqlQuery } from 'wrangler';
import { parseBootstrapCommerceArgs, runBootstrapCommerce } from '../../../scripts/ops/bootstrapCommerce.ts';
import { checkCommerceD1 } from '../../../scripts/ops/checkCommerceD1.ts';
import { buildCommerceD1PlanFromDocuments, buildCommerceD1WipeSql, verifyCommerceD1Wipe } from '../../../scripts/ops/wipeDrop.ts';
import { sequentialD1QueryBatch } from '../../../scripts/shared/commerceD1Audit.ts';
import { readCommerceMigrations, replayCommerceMigrations } from '../../../scripts/shared/commerceMigrationReplay.ts';
import { COMMERCE_STORAGE_CONTROLS } from '../../../scripts/shared/commerceStateControl.ts';
import { commerceReleaseAction } from '../../../scripts/shared/currentCommerceSchema.ts';
import { DEPLOYMENT_DROPS } from '../../../shared/deploymentRegistry.ts';
import { bootstrapTestCommerce, commerceTestConfig, commerceTestLease, commerceTestNow,
  commerceTestQuery, createCurrentCommerceDatabase } from '../../helpers/commerceDatabase.ts';

const args = ['--expected-revision', '2', '--write'];

function snapshot(query: ReturnType<typeof commerceTestQuery>) {
  return Object.fromEntries(query("SELECT name, sql FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .map(({ name, sql }) => [String(name), query(`SELECT * FROM ${name} ORDER BY ${/WITHOUT ROWID/i.test(String(sql)) ? '1, 2' : 'rowid'}`)]));
}

test('bootstrap requires an explicit write and positive expected revision', () => {
  assert.deepEqual(parseBootstrapCommerceArgs(args), { expectedRevision: 2, write: true });
  for (const invalid of [[], ['--write'], ['--expected-revision', '2'], ['--expected-revision', '0', '--write'],
    [...args, '--write'], [...args, '--expected-revision', '2'], [...args, '--worker-deployed']]) {
    assert.throws(() => parseBootstrapCommerceArgs(invalid));
  }
});

test('fresh replay bootstraps ordinary registry inventory and passes deployment checks while remaining paused', async (t) => {
  const frozen = Object.entries(DEPLOYMENT_DROPS).filter(([, drop]) => drop.inventoryManifest);
  for (const [id] of frozen) delete DEPLOYMENT_DROPS[id];
  t.after(() => { for (const [id, drop] of frozen) DEPLOYMENT_DROPS[id] = drop; });
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  const before = query('SELECT * FROM commerce_authority_control');
  const controls = COMMERCE_STORAGE_CONTROLS.map(table => query(`SELECT * FROM ${table}`));
  const result = await runBootstrapCommerce(args, { query });
  assert.deepEqual(COMMERCE_STORAGE_CONTROLS.map(table => query(`SELECT * FROM ${table}`)), controls);
  assert.equal(result.authorityState, 'paused');
  assert.equal(result.inventoryMode, 'rows');
  assert.equal(query('SELECT COUNT(*) AS count FROM commerce_documents')[0].count, 0);
  assert.equal(query('SELECT COUNT(*) AS count FROM commerce_authority_control_lease')[0].count, 0);
  const authority = query('SELECT * FROM commerce_authority_control')[0];
  assert.equal(authority.revision, before[0].revision);
  assert.equal(authority.documents_revision, 0);
  for (const table of COMMERCE_STORAGE_CONTROLS) {
    const row = query(`SELECT * FROM ${table}`)[0];
    assert.equal(row.storage_mode, 'table');
    assert.equal(row.preparation_state, 'ready');
    assert.equal(row.source_documents_revision, 0);
  }
  assert.equal(checkCommerceD1(query, { forDeployment: true }).authorityState, 'paused');
  const initialized = snapshot(query);
  await runBootstrapCommerce(args, { query });
  assert.deepEqual(snapshot(query), initialized);
});

test('empty bootstrap rejects frozen-manifest inventory before any database mutation', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  const before = snapshot(query);
  await assert.rejects(runBootstrapCommerce(args, {
    query: (sql) => { assert.match(sql, /^(SELECT|PRAGMA)/); return query(sql); },
    configs: [{ ...commerceTestConfig, dropFamily: 'mi_note_cards', itemsPerBox: 2, maxDudeId: 1430,
      inventoryManifest: { sha256: 'a'.repeat(64), cardIds: [2, 3, 1401, 1430] } }],
  }), /cannot reconstruct frozen-manifest inventory/);
  assert.deepEqual(snapshot(query), before);
  assert.equal(query('SELECT COUNT(*) AS count FROM commerce_authority_control_lease')[0].count, 0);
});

test('bootstrap checks database integrity before acquiring the maintenance lease', async t => {
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  for (const pragma of ['quick_check', 'foreign_key_check']) {
    await assert.rejects(runBootstrapCommerce(args, { configs: [commerceTestConfig], query: sql => {
      assert.match(sql, /^(SELECT|PRAGMA)/);
      return sql === `PRAGMA ${pragma}` ? [{ error: 'corrupt' }] : query(sql);
    } }), /Commerce D1 (quick|foreign-key) check failed/);
  }
});

test('bootstrap rejects stale schema, missing drain and wrong authority revision before writes', async (t) => {
  for (const condition of ['schema', 'drain', 'revision'] as const) {
    const database = createCurrentCommerceDatabase(t, condition !== 'drain');
    if (condition === 'schema') database.exec('DELETE FROM d1_migrations WHERE id = (SELECT MAX(id) FROM d1_migrations)');
    const query = commerceTestQuery(database);
    const before = snapshot(query);
    await assert.rejects(runBootstrapCommerce(condition === 'revision' ? ['--expected-revision', '3', '--write'] : args,
      { query, configs: [commerceTestConfig] }), condition === 'schema' ? /latest migration/ : /pause\/drain/);
    assert.deepEqual(snapshot(query), before);
  }
});

test('bootstrap rejects history and all nonempty business or maintenance tables before acquiring a lease', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  const before = snapshot(query);
  const tables = ['commerce_documents', 'commerce_document_path_revisions', 'commerce_delivery_owner_revisions',
    'commerce_commit_guards', 'commerce_wipe_guards', 'commerce_delivery_recovery', 'commerce_notification_outbox',
    'commerce_notification_outbox_pending_owners', 'commerce_notification_outbox_stripe_due', 'commerce_pack_status_outbox',
    'commerce_preorder_claims', 'commerce_preorder_orders', 'commerce_stripe_checkout_state', 'stripe_order_disputes'];
  for (const table of tables) {
    await assert.rejects(runBootstrapCommerce(args, { configs: [commerceTestConfig], query: (sql) => {
      assert.doesNotMatch(sql, /^(?:INSERT|UPDATE|DELETE)/);
      return query(sql).map((row) => row.table_name === table ? { ...row, count: 1 } : row);
    } }), /refuses business data/);
  }
  database.exec('UPDATE commerce_authority_control SET documents_revision = 1');
  await assert.rejects(bootstrapTestCommerce(database), /no business history/);
  database.exec('UPDATE commerce_authority_control SET documents_revision = 0');
  assert.deepEqual(snapshot(query), before);
});

test('all committed initialization mutations reconcile lost acknowledgements without duplication', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const normal = commerceTestQuery(database);
  let uncertain = 0;
  const config = { ...commerceTestConfig, maxDudeId: 3006 };
  const result = await runBootstrapCommerce(args, { configs: [config], query: (sql) => {
    const rows = normal(sql);
    if (/^(?:INSERT INTO commerce_inventory_drops|INSERT INTO commerce_available_dudes|UPDATE commerce_inventory_drops|UPDATE commerce_authority_control SET dude_inventory_mode)/.test(sql)) {
      uncertain += 1;
      throw new Error('lost acknowledgement');
    }
    return rows;
  } });
  assert.equal(uncertain, 7);
  assert.equal(result.inventoryMode, 'rows');
  assert.equal(normal('SELECT COUNT(*) AS count FROM commerce_available_dudes')[0].count, 3006);
  const before = snapshot(normal);
  await bootstrapTestCommerce(database, [config]);
  assert.deepEqual(snapshot(normal), before);
});

test('interrupted inventory initialization resumes its generation and exact existing rows', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const normal = commerceTestQuery(database);
  const config = { ...commerceTestConfig, maxDudeId: 2006 };
  let chunks = 0;
  await assert.rejects(runBootstrapCommerce(args, { configs: [config], query: (sql) => {
    if (sql.startsWith('INSERT INTO commerce_available_dudes') && ++chunks === 2) throw new Error('offline');
    return normal(sql);
  } }), /offline/);
  const saved = normal('SELECT * FROM commerce_available_dudes ORDER BY dude_id');
  const generation = normal('SELECT generation FROM commerce_inventory_drops')[0].generation;
  assert.equal(saved.length, 1000);
  await bootstrapTestCommerce(database, [config]);
  assert.equal(normal('SELECT generation FROM commerce_inventory_drops')[0].generation, generation);
  assert.deepEqual(normal('SELECT * FROM commerce_available_dudes ORDER BY dude_id LIMIT 1000'), saved);
  assert.equal(normal('SELECT COUNT(*) AS count FROM commerce_available_dudes')[0].count, 2006);
});

test('bootstrap refuses mismatched or spent ready inventory without replenishing it', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  await bootstrapTestCommerce(database);
  const query = commerceTestQuery(database);
  await assert.rejects(bootstrapTestCommerce(database, [{ ...commerceTestConfig, maxDudeId: 4 }]), /differs from the registry/);
  commerceTestLease(database, () => database.exec("DELETE FROM commerce_available_dudes WHERE dude_id = 2"));
  const before = snapshot(query);
  await assert.rejects(bootstrapTestCommerce(database), /configured full range/);
  assert.deepEqual(snapshot(query), before);
});

test('bootstrap rejects malformed partial inventory and unknown configured drops', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  commerceTestLease(database, () => database.exec(`INSERT INTO commerce_inventory_drops VALUES
    ('drop', '00000000-0000-4000-8000-000000000001', 0, 'poncho_drifella', 1, 3, ${commerceTestNow});
    INSERT INTO commerce_available_dudes VALUES ('drop', 1, 2)`));
  await assert.rejects(bootstrapTestCommerce(database), /configured full range/);
  await assert.rejects(bootstrapTestCommerce(database, [{ ...commerceTestConfig, dropId: 'other' }]), /unconfigured inventory/);
  assert.equal(query('SELECT COUNT(*) AS count FROM commerce_available_dudes')[0].count, 1);
});

test('overlapping or expired lease ownership cannot authorize bootstrap writes', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  database.exec(`INSERT INTO commerce_authority_control_lease VALUES
    (1, '00000000-0000-4000-8000-000000000099', ${commerceTestNow}, ${commerceTestNow} + 60000)`);
  await assert.rejects(bootstrapTestCommerce(database), /already running/);
  assert.equal(query('SELECT lease_token FROM commerce_authority_control_lease')[0].lease_token, '00000000-0000-4000-8000-000000000099');
  database.exec('DELETE FROM commerce_authority_control_lease');
  let expired = false;
  await assert.rejects(runBootstrapCommerce(args, { configs: [commerceTestConfig], query: (sql) => {
    if (!expired && sql.startsWith('INSERT INTO commerce_available_dudes')) {
      expired = true;
      database.exec(`UPDATE commerce_authority_control_lease SET acquired_at_ms = ${commerceTestNow} - 2000, expires_at_ms = ${commerceTestNow} - 1000`);
    }
    return query(sql);
  } }), /configured full range/);
  assert.equal(query('SELECT COUNT(*) AS count FROM commerce_available_dudes')[0].count, 0);
  assert.equal(query('SELECT ready FROM commerce_inventory_drops')[0].ready, 0);
  assert.equal(query('SELECT dude_inventory_mode FROM commerce_authority_control')[0].dude_inventory_mode, 'legacy');
});

test('unconfirmed inventory activation leaves initialization resumable', async (t) => {
  const database = createCurrentCommerceDatabase(t);
  const normal = commerceTestQuery(database);
  await assert.rejects(runBootstrapCommerce(args, { configs: [commerceTestConfig], query: (sql) =>
    sql.startsWith('UPDATE commerce_authority_control SET dude_inventory_mode') ? [] : normal(sql) }), /not confirmed/);
  assert.equal(normal('SELECT dude_inventory_mode FROM commerce_authority_control')[0].dude_inventory_mode, 'legacy');
  assert.equal(normal('SELECT authority_state FROM commerce_authority_control')[0].authority_state, 'paused');
  await bootstrapTestCommerce(database);
});

const migrations = readCommerceMigrations();
const cutover = migrations.find(({ name }) => name === '0063_retire_storage_cutovers.sql')!;

function beforeCutover(t: test.TestContext) {
  const database = replayCommerceMigrations(migrations.slice(0, migrations.indexOf(cutover)));
  t.after(() => database.close());
  return database;
}

function retireCutovers(database: DatabaseSync) {
  database.exec('BEGIN');
  try {
    for (const statement of unstable_splitSqlQuery(cutover.sql)) database.prepare(statement).run();
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

function drain(database: DatabaseSync) {
  commerceTestLease(database, () => database.exec(`UPDATE commerce_authority_control
    SET paused_at_ms = ${commerceTestNow}, updated_at_ms = ${commerceTestNow}`));
}

function prepareStorage(database: DatabaseSync, steps: number, populated = false) {
  drain(database);
  commerceTestLease(database, () => {
    database.exec("UPDATE commerce_authority_control SET dude_inventory_mode = 'rows'");
    for (const [index, table] of COMMERCE_STORAGE_CONTROLS.entries()) {
      const revision = populated ? index + 1 : 0;
      if (steps-- === 0) break;
      database.exec(`UPDATE commerce_authority_control SET documents_revision = ${revision};
        UPDATE ${table} SET preparation_state = 'preparing', source_documents_revision = ${revision}`);
      if (steps-- === 0) break;
      database.exec(`UPDATE ${table} SET preparation_state = 'ready', prepared_at_ms = ${index + 10}`);
      if (steps-- === 0) break;
      database.exec(`UPDATE ${table} SET storage_mode = 'table'`);
    }
  });
}

test('release preflight directs interrupted wipes to 0062 tooling and waits for verified cleanup', t => {
  const database = beforeCutover(t);
  database.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  const insert = database.prepare('INSERT INTO d1_migrations (name) VALUES (?)');
  for (const migration of migrations.slice(0, migrations.indexOf(cutover))) insert.run(migration.name);
  let seconds = 1;
  database.function('strftime', { varargs: true }, () => String(seconds));
  prepareStorage(database, 12);
  seconds = 67;
  const query = commerceTestQuery(database);
  const plan = buildCommerceD1PlanFromDocuments({
    authority: { state: 'paused', revision: 2, documentsRevision: 0, pausedAtMs: 1_000, databaseNowMs: 67_000 },
    dropId: 'target', inventory: { mode: 'rows', metadata: null, availableCount: 0 },
    assignmentDocuments: [], claimDocuments: [], targetDocuments: [], deliveryRecoveryRecords: [],
    notificationOutboxCount: 0, packStatusOutboxCount: 0, stripeCheckoutStateCount: 0,
  });
  const guard = 'wipe:target:00000000-0000-4000-8000-000000000062';
  commerceTestLease(database, () => database.exec(buildCommerceD1WipeSql(plan, guard, 67_000)));
  const before = snapshot(query);
  const readOnly = sequentialD1QueryBatch(sql => {
    assert.match(sql, /^SELECT\b/);
    assert.doesNotMatch(sql, /FROM commerce_documents\b/);
    return query(sql);
  });
  for (const full of [false, true]) {
    assert.throws(() => commerceReleaseAction(full, readOnly), /wipe-drop.*0062.*commerce_operations\.md/);
  }
  assert.throws(() => retireCutovers(database), /commerce_requires_ready_storage_or_empty_bootstrap/);
  assert.deepEqual(snapshot(query), before);
  commerceTestLease(database, () => verifyCommerceD1Wipe('target', plan, `${guard}:`, query));
  assert.equal(commerceReleaseAction(true, readOnly), 'migrate');
  retireCutovers(database);
  assert.equal(query('SELECT authority_state FROM commerce_runtime_authority')[0].authority_state, 'paused');
});

test('0063 preserves active and paused stores and freezes all four activation records', t => {
  for (const active of [true, false]) {
    const database = beforeCutover(t);
    prepareStorage(database, 12, true);
    database.exec(`INSERT INTO commerce_document_path_revisions VALUES ('old', 4);
      UPDATE commerce_authority_control SET documents_revision = 5`);
    if (active) commerceTestLease(database, () => database.exec(`UPDATE commerce_authority_control
      SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL, updated_at_ms = ${commerceTestNow}`));
    const query = commerceTestQuery(database);
    const before = snapshot(query);
    retireCutovers(database);
    assert.deepEqual(snapshot(query), before);
    assert.deepEqual(query('SELECT * FROM commerce_runtime_authority'), query(`SELECT singleton, authority_state, revision,
      documents_revision, dude_inventory_mode FROM commerce_authority_control`));
    commerceTestLease(database, () => {
      for (const table of COMMERCE_STORAGE_CONTROLS) {
        assert.throws(() => database.exec(`UPDATE ${table} SET prepared_at_ms = 0`), /read-only/);
        assert.throws(() => database.exec(`DELETE FROM ${table}`), /cannot be deleted/);
        assert.throws(() => database.exec(`INSERT OR REPLACE INTO ${table} (singleton) VALUES (1)`), /cannot be inserted/);
      }
    });
    assert.deepEqual(snapshot(query), before);
  }
});

test('0063 completes every interrupted empty activation step without replacing preparation timestamps', t => {
  for (let steps = 0; steps < COMMERCE_STORAGE_CONTROLS.length * 3; steps++) {
    const database = beforeCutover(t);
    prepareStorage(database, steps);
    const query = commerceTestQuery(database);
    const before = snapshot(query);
    retireCutovers(database);
    assert.deepEqual(query('SELECT * FROM commerce_authority_control'), before.commerce_authority_control);
    for (const table of COMMERCE_STORAGE_CONTROLS) {
      const [row] = query(`SELECT * FROM ${table}`);
      assert.equal(row.storage_mode, 'table');
      assert.equal(row.preparation_state, 'ready');
      assert.equal(row.source_documents_revision, 0);
      assert.ok(Number.isSafeInteger(row.prepared_at_ms));
      if (before[table][0].prepared_at_ms !== null) assert.equal(row.prepared_at_ms, before[table][0].prepared_at_ms);
    }
  }
});

test('0063 leaves interrupted, unspent inventory intact and keeps the inventory resume fence', t => {
  const database = beforeCutover(t);
  drain(database);
  commerceTestLease(database, () => database.exec(`INSERT INTO commerce_inventory_drops VALUES
    ('drop', '00000000-0000-4000-8000-000000000001', 0, 'poncho_drifella', 1, 3, ${commerceTestNow});
    INSERT INTO commerce_available_dudes VALUES ('drop', 1, 0)`));
  const query = commerceTestQuery(database);
  const inventory = query('SELECT * FROM commerce_available_dudes');
  retireCutovers(database);
  assert.deepEqual(query('SELECT * FROM commerce_available_dudes'), inventory);
  assert.equal(query('SELECT dude_inventory_mode FROM commerce_runtime_authority')[0].dude_inventory_mode, 'legacy');
  commerceTestLease(database, () => assert.throws(() => database.exec(`UPDATE commerce_authority_control
    SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL, updated_at_ms = ${commerceTestNow}`),
  /inventory initialization is incomplete/));
});

test('0063 rejects missing or invalid controls, history, incomplete populated cutovers and active maintenance atomically', t => {
  for (const condition of ['missing', 'invalid', 'future', 'history', 'mixed', 'lease', 'restarted', 'out-of-order']) {
    const database = beforeCutover(t);
    if (condition === 'missing') database.exec('DROP TRIGGER commerce_pack_status_control_delete_guard; DELETE FROM commerce_pack_status_outbox_control');
    if (condition === 'invalid') {
      prepareStorage(database, 1);
      commerceTestLease(database, () => database.exec("UPDATE commerce_notification_outbox_control SET prepared_at_ms = 1"));
    }
    if (condition === 'future') {
      prepareStorage(database, 12, true);
      database.exec('UPDATE commerce_authority_control SET documents_revision = 3');
    }
    if (condition === 'history') database.exec("INSERT INTO commerce_document_path_revisions VALUES ('old', 1)");
    if (condition === 'mixed') prepareStorage(database, 5, true);
    if (condition === 'lease') {
      prepareStorage(database, 12, true);
      database.exec(`INSERT INTO commerce_authority_control_lease VALUES
        (1, '00000000-0000-4000-8000-000000000099', ${commerceTestNow}, ${commerceTestNow} + 60000)`);
    }
    if (condition === 'restarted') database.exec('UPDATE commerce_authority_control SET revision = 4');
    if (condition === 'out-of-order') {
      prepareStorage(database, 0);
      commerceTestLease(database, () => database.exec(`UPDATE commerce_delivery_recovery_control
        SET preparation_state = 'preparing', source_documents_revision = 0`));
    }
    const query = commerceTestQuery(database);
    const before = snapshot(query);
    assert.throws(() => retireCutovers(database), /commerce_requires_ready_storage_or_empty_bootstrap/, condition);
    assert.deepEqual(snapshot(query), before);
    assert.deepEqual(query("SELECT name FROM sqlite_schema WHERE name = 'commerce_runtime_authority'"), []);
  }
});

test('runtime and bootstrap refuse a missing compatibility record before writing', async t => {
  const database = createCurrentCommerceDatabase(t);
  const query = commerceTestQuery(database);
  const [trigger] = query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_notification_outbox_control_delete_guard'");
  database.exec(`DROP TRIGGER commerce_notification_outbox_control_delete_guard; DELETE FROM commerce_notification_outbox_control; ${trigger.sql}`);
  assert.deepEqual(query('SELECT * FROM commerce_runtime_authority'), []);
  await assert.rejects(runBootstrapCommerce(args, { configs: [commerceTestConfig], query: sql => {
    assert.match(sql, /^(SELECT|PRAGMA)/);
    return query(sql);
  } }), /requires ready Commerce storage/);
});
