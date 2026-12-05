import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { unstable_splitSqlQuery } from 'wrangler';
import { createD1MaintenanceRunner } from '../scripts/shared/d1MaintenanceRunner.ts';
import {
  assertOpsD1Integrity,
  OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS,
  readRemoteOpsD1Integrity,
  type OpsD1IntegrityInput,
} from '../scripts/shared/opsD1Maintenance.ts';
import {
  parseRevealSubmissionsControl,
  parseRevealSubmissionsControlArgs,
  runRevealSubmissionsControl,
  type RevealSubmissionsControlDependencies,
} from '../scripts/ops/revealSubmissionsControl.ts';

const migrationsDirectory = new URL('../cloud/workers/api/ops-migrations/', import.meta.url);
const migrationNames = readdirSync(migrationsDirectory).filter((name) => name.endsWith('.sql')).sort();
const schemaSql = migrationNames.map((name) => readFileSync(
  new URL(name, migrationsDirectory),
  'utf8',
)).join('\n');

function database(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  return db;
}

test('pause-removal migration preserves the ready-notification cursor exactly', () => {
  const db = new DatabaseSync(':memory:');
  try {
    for (const name of ['0001_current_schema.sql', '0002_reveal_submission_write_fence.sql']) {
      db.exec(readFileSync(
        new URL(`../cloud/workers/api/ops-migrations/${name}`, import.meta.url),
        'utf8',
      ));
    }
    db.exec(`UPDATE worker_controls
      SET
        paused = 1,
        cursor_path = 'drops/card_nft_2/deliveryOrders/7',
        revision = 9,
        updated_at_ms = 2_000,
        cursor_updated_at_ms = 2_000`);
    db.exec(readFileSync(
      new URL('../cloud/workers/api/ops-migrations/0003_remove_ready_notification_pause.sql', import.meta.url),
      'utf8',
    ));
    assert.deepEqual(queryRows(db, 'SELECT * FROM worker_controls'), [{
      control_key: 'ready_notifications',
      cursor_path: 'drops/card_nft_2/deliveryOrders/7',
      revision: 9,
      created_at_ms: 0,
      updated_at_ms: 2_000,
      cursor_updated_at_ms: 2_000,
    }]);
    assert.equal(queryRows(db, `SELECT name FROM pragma_table_info('worker_controls')
      WHERE name = 'paused'`).length, 0);
  } finally {
    db.close();
  }
});

test('cursor repair migration recreates only a missing singleton', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schemaSql);
    const preserved = queryRows(db, 'SELECT * FROM worker_controls');
    db.exec('DELETE FROM worker_controls');
    db.exec(readFileSync(
      new URL('../cloud/workers/api/ops-migrations/0004_repair_ready_notification_cursor.sql', import.meta.url),
      'utf8',
    ));
    assert.deepEqual(queryRows(db, 'SELECT * FROM worker_controls'), [controlRow()]);
    db.exec(readFileSync(
      new URL('../cloud/workers/api/ops-migrations/0004_repair_ready_notification_cursor.sql', import.meta.url),
      'utf8',
    ));
    assert.deepEqual(queryRows(db, 'SELECT * FROM worker_controls'), [controlRow()]);
    assert.equal(preserved.length, 1);
  } finally {
    db.close();
  }
});

function queryRows(db: DatabaseSync, sql: string) {
  return db.prepare(sql).all().map((row) => ({ ...row }));
}

function controlRow(overrides: Record<string, unknown> = {}) {
  return {
    control_key: 'ready_notifications',
    cursor_path: null,
    revision: 1,
    created_at_ms: 0,
    updated_at_ms: 0,
    cursor_updated_at_ms: null,
    ...overrides,
  };
}

function expiryCleanupQueryPlans(
  db: DatabaseSync,
): OpsD1IntegrityInput['expiryCleanupQueryPlans'] {
  return {
    passkeySessions: queryRows(db, OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.passkeySessions.sql),
    passkeyChallenges: queryRows(db, OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.passkeyChallenges.sql),
    passkeyTransfers: queryRows(db, OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.passkeyTransfers.sql),
    dmxGuestSessions: queryRows(db, OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.dmxGuestSessions.sql),
    anonymousAuthSessions: queryRows(
      db,
      OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.anonymousAuthSessions.sql,
    ),
    miNoteAuthSessions: queryRows(db, OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.miNoteAuthSessions.sql),
    miNoteAuthChallenges: queryRows(db, OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.miNoteAuthChallenges.sql),
    staffAuthSessions: queryRows(
      db,
      OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.staffAuthSessions.sql,
    ),
    staffAuthChallenges: queryRows(
      db,
      OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.staffAuthChallenges.sql,
    ),
    rateLimitBuckets: queryRows(
      db,
      OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS.rateLimitBuckets.sql,
    ),
  };
}

function integrityInput(
  overrides: Partial<OpsD1IntegrityInput> = {},
  prepareDatabase?: (db: DatabaseSync) => void,
): OpsD1IntegrityInput {
  const db = database();
  try {
    prepareDatabase?.(db);
    return {
      miNoteAuthSessionExpiryIndexColumns: queryRows(db, 'PRAGMA index_info(mi_note_auth_sessions_expires_at_ms)'),
      miNoteAuthChallengeExpiryIndexColumns: queryRows(db, 'PRAGMA index_info(mi_note_auth_challenges_expires_at_ms)'),
      anonymousAuthSessionColumns: queryRows(db, 'PRAGMA table_info(anonymous_auth_sessions)'),
      anonymousAuthSessionCounts: queryRows(db, 'SELECT COUNT(*) AS anonymous_auth_session_count FROM anonymous_auth_sessions'),
      anonymousAuthSessionExpiryIndexColumns: queryRows(db, 'PRAGMA index_info(anonymous_auth_sessions_expires_at_ms)'),
      expiryCleanupQueryPlans: expiryCleanupQueryPlans(db),
      rateLimitBucketExpiryIndexColumns: queryRows(db, 'PRAGMA index_info(rate_limit_buckets_expires_at_ms)'),
      foreignKeyCheck: queryRows(db, 'PRAGMA foreign_key_check'),
      migrations: migrationNames.map((name) => ({ name })),
      profileAddressColumns: queryRows(db, 'PRAGMA table_info(profile_addresses)'),
      profileCounts: queryRows(db, `SELECT
        (SELECT COUNT(*) FROM profiles) AS profile_count,
        (SELECT COUNT(*) FROM profile_addresses) AS profile_address_count`),
      profileColumns: queryRows(db, 'PRAGMA table_info(profiles)'),
      quickCheck: queryRows(db, 'PRAGMA quick_check'),
      rateLimitBucketColumns: queryRows(db, 'PRAGMA table_info(rate_limit_buckets)'),
      revealSubmissionColumns: queryRows(db, 'PRAGMA table_info(reveal_submissions)'),
      revealSubmissionStatusIndexColumns: queryRows(
        db,
        'PRAGMA index_info(reveal_submissions_status_created_at_ms)',
      ),
      revealSubmissionCounts: queryRows(
        db,
        'SELECT COUNT(*) AS reveal_submission_count FROM reveal_submissions',
      ),
      revealSubmissionStorageControl: queryRows(db, 'SELECT * FROM reveal_submission_storage_control'),
      revealSubmissionStorageControlColumns: queryRows(db, 'PRAGMA table_info(reveal_submission_storage_control)'),
      schema: queryRows(db, `SELECT name, type, tbl_name, sql
        FROM sqlite_schema
        WHERE name NOT LIKE 'sqlite_%' AND name NOT GLOB '_cf_*'
        ORDER BY name`),
      staffAuthChallengeExpiryIndexColumns: queryRows(
        db,
        'PRAGMA index_info(staff_auth_challenges_expires_at_ms)',
      ),
      staffAuthSessionExpiryIndexColumns: queryRows(
        db,
        'PRAGMA index_info(staff_auth_sessions_expires_at_ms)',
      ),
      tableList: queryRows(db, `SELECT name, type, strict
        FROM pragma_table_list
        WHERE schema = 'main' AND name NOT LIKE 'sqlite_%'
          AND name NOT GLOB '_cf_*' AND name <> 'd1_migrations'
        ORDER BY name`),
      authWalletBindingColumns: queryRows(db, 'PRAGMA table_info(auth_wallet_bindings)'),
      authWalletBindingCounts: queryRows(db, 'SELECT COUNT(*) AS auth_wallet_binding_count FROM auth_wallet_bindings'),
      workerControlColumns: queryRows(db, 'PRAGMA table_info(worker_controls)'),
      tarotClaimCodeColumns: queryRows(db, 'PRAGMA table_info(tarot_claim_codes)'),
      dmxRetiredSepoliaDeploymentColumns: queryRows(db, 'PRAGMA table_info(dmx_retired_sepolia_deployments)'),
      ...overrides,
    };
  } finally {
    db.close();
  }
}

test('Ops integrity reads all checks in one command without changing the report', () => {
  const db = database();
  try {
    const expected = integrityInput();
    db.exec('CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL)');
    for (const { name } of expected.migrations) {
      db.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(String(name));
    }
    let calls = 0;
    const runner = createD1MaintenanceRunner('ops', (_file, args) => {
      calls += 1;
      assert.equal(args.includes('--file'), false);
      const statements = unstable_splitSqlQuery(args[args.indexOf('--command') + 1]);
      assert.equal(statements.length, 37);
      return JSON.stringify(statements.map((sql) => ({ success: true, results: queryRows(db, sql) })));
    });
    assert.deepEqual(readRemoteOpsD1Integrity(runner.queryBatch), assertOpsD1Integrity(expected));
    assert.equal(calls, 1);
  } finally {
    db.close();
  }
});

test('Ops baseline creates the exact current schema and active controls', () => {
  const db = database();
  try {
    assert.deepEqual(queryRows(db, 'SELECT * FROM worker_controls'), [controlRow()]);
    assert.deepEqual(queryRows(db, 'SELECT * FROM reveal_submission_storage_control'), [{
      singleton: 1,
      paused: 0,
      revision: 1,
      created_at_ms: 0,
      updated_at_ms: 0,
    }]);
    assert.doesNotThrow(() => assertOpsD1Integrity(integrityInput()));
  } finally {
    db.close();
  }
});

test('Ops integrity rejects Ethereum migration and schema drift', () => {
  const healthy = integrityInput();
  assert.throws(() => assertOpsD1Integrity({
    ...healthy,
    migrations: healthy.migrations.filter((row) => row.name !== '0008_ethereum_profiles.sql'),
  }), /migrations/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({}, (db) => {
    db.exec('DROP INDEX ethereum_auth_sessions_expiry');
  })), /schema/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({}, (db) => {
    db.exec('ALTER TABLE ethereum_profiles ADD COLUMN unexpected TEXT');
  })), /schema/);
  assert.throws(() => assertOpsD1Integrity({
    ...healthy,
    tableList: healthy.tableList.map((row) =>
      row.name === 'ethereum_profiles' ? { ...row, strict: 0 } : row),
  }), /strict flag/);
});

test('Ops manifest validation preserves exact schema identity and strict tables', () => {
  const input = integrityInput();
  const first = input.schema[0];
  const cases: Record<string, OpsD1IntegrityInput['schema']> = {
    missing: input.schema.slice(1),
    extra: [...input.schema, { ...first, name: 'unexpected_schema_object' }],
    duplicate: [first, ...input.schema.slice(0, -1)],
    unknown: [{ ...first, name: 'unexpected_schema_object' }, ...input.schema.slice(1)],
    type: [{ ...first, type: 'view' }, ...input.schema.slice(1)],
    tableName: [{ ...first, tbl_name: 'unexpected_table' }, ...input.schema.slice(1)],
    sql: [{ ...first, sql: `CREATE TABLE ${String(first.name)} (unexpected INTEGER)` }, ...input.schema.slice(1)],
  };
  for (const [name, schema] of Object.entries(cases)) {
    assert.throws(() => assertOpsD1Integrity({ ...input, schema }), /schema/, name);
  }
  assert.throws(() => assertOpsD1Integrity({
    ...input,
    tableList: input.tableList.map((row, index) => index === 0 ? { ...row, strict: 0 } : row),
  }), /strict flag/);
});

test('Ops integrity requires the immutable DMX Sepolia retirement schema and credential guards', () => {
  const input = integrityInput();
  for (const name of ['dmx_retired_sepolia_deployments', 'dmx_retired_sepolia_deployments_insert_guard',
    'dmx_retired_sepolia_deployments_update_guard', 'dmx_retired_sepolia_deployments_delete_guard',
    'tarot_claim_codes_retired_insert_guard', 'tarot_claim_codes_retired_update_guard']) {
    assert.throws(() => assertOpsD1Integrity({ ...input, schema: input.schema.filter(row => row.name !== name) }), /schema/, name);
  }
  assert.throws(() => assertOpsD1Integrity({ ...input,
    dmxRetiredSepoliaDeploymentColumns: input.dmxRetiredSepoliaDeploymentColumns.map(row =>
      row.name === 'retired_at_ms' ? { ...row, type: 'TEXT' } : row),
  }), /dmx_retired_sepolia_deployments columns/);
  assert.throws(() => assertOpsD1Integrity({ ...input,
    schema: input.schema.map(row => row.name === 'tarot_claim_codes_retired_update_guard'
      ? { ...row, sql: String(row.sql).replace('OLD.chain_id', 'NEW.chain_id') } : row),
  }), /schema/);
});

test('Ops manifest validation requires the complete latest migration set', () => {
  const input = integrityInput();
  const cases: Record<string, OpsD1IntegrityInput['migrations']> = {
    empty: [],
    historical: input.migrations.slice(0, -1),
    future: [...input.migrations, { name: '9999_future.sql' }],
    duplicate: [input.migrations[0], ...input.migrations.slice(0, -1)],
  };
  for (const [name, migrations] of Object.entries(cases)) {
    assert.throws(() => assertOpsD1Integrity({ ...input, migrations }), /migrations/, name);
  }
  assert.deepEqual(assertOpsD1Integrity({ ...input, migrations: input.migrations.toReversed() }),
    assertOpsD1Integrity(input));
});

test('anonymous-auth subject lookup uses the UNIQUE auto-index', () => {
  const db = database();
  try {
    assert.deepEqual(queryRows(db, `SELECT name
      FROM sqlite_schema
      WHERE name = 'anonymous_auth_sessions_auth_subject'`), []);
    const subjectIndexes = queryRows(db, `SELECT
      index_list.name,
      index_list.[unique],
      index_list.origin,
      index_info.seqno,
      index_info.name AS column_name
      FROM pragma_index_list('anonymous_auth_sessions') AS index_list
      JOIN pragma_index_info(index_list.name) AS index_info
      WHERE index_info.name = 'auth_subject'`);
    assert.equal(subjectIndexes.length, 1);
    assert.match(String(subjectIndexes[0].name), /^sqlite_autoindex_anonymous_auth_sessions_/);
    assert.equal(subjectIndexes[0].unique, 1);
    assert.equal(subjectIndexes[0].origin, 'u');
    assert.equal(subjectIndexes[0].seqno, 0);
    assert.equal(subjectIndexes[0].column_name, 'auth_subject');
    const plan = queryRows(db, `EXPLAIN QUERY PLAN
      SELECT session_id
      FROM anonymous_auth_sessions
      WHERE auth_subject = 'anon:10000000-0000-4000-8000-000000000001'`);
    assert.ok(plan.some((row) =>
      /^SEARCH anonymous_auth_sessions USING INDEX sqlite_autoindex_anonymous_auth_sessions_\d+ \(auth_subject=\?\)$/.test(String(row.detail))));
  } finally {
    db.close();
  }
});

test('expiry cleanup scans use covering indexes without temporary sorting', () => {
  const db = database();
  try {
    const plans = expiryCleanupQueryPlans(db);
    for (const key of Object.keys(OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS) as Array<
      keyof typeof OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS
    >) {
      const { indexName } = OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS[key];
      const plan = plans[key];
      assert.match(
        OPS_D1_EXPIRY_CLEANUP_QUERY_PLAN_SPECS[key].sql,
        /^EXPLAIN QUERY PLAN DELETE FROM /,
      );
      assert.ok(plan.some((row) =>
        String(row.detail).includes(`USING COVERING INDEX ${indexName}`)));
      assert.ok(plan.every((row) => !String(row.detail).includes('USE TEMP B-TREE')));
    }
  } finally {
    db.close();
  }
});

test('Ops baseline guards singleton controls and immutable records', () => {
  const db = database();
  try {
    assert.throws(() => db.exec('DELETE FROM reveal_submission_storage_control'));
    assert.throws(() => db.exec(`UPDATE reveal_submission_storage_control
      SET created_at_ms = 1, updated_at_ms = 1, revision = revision + 1`));
  } finally {
    db.close();
  }
});

test('Ops baseline enforces rate-limit, profile, and control invariants', () => {
  const db = database();
  const insertBucket = db.prepare(`INSERT INTO rate_limit_buckets (
    scope, subject_hash, schema_version, cluster, owner_wallet, receipt_asset_id,
    window_started_at_ms, expires_at_ms, request_count, updated_at_ms
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`);
  try {
    insertBucket.run('caller', 'a'.repeat(64), 2, null, null, null, 1_000, 601_000, 1, 1_000);
    insertBucket.run('asset', 'b'.repeat(64), 2, 'mainnet-beta', 'owner', 'asset', 2_000, 602_000, 1, 2_000);
    assert.throws(() =>
      insertBucket.run('caller', 'A'.repeat(64), 2, null, null, null, 3_000, 603_000, 1, 3_000));
    assert.throws(() =>
      insertBucket.run('asset', 'c'.repeat(64), 2, null, null, null, 3_000, 603_000, 1, 3_000));
    assert.throws(() =>
      insertBucket.run('caller', 'd'.repeat(64), 2, 'devnet', 'owner', 'asset', 3_000, 603_000, 1, 3_000));
    assert.throws(() =>
      insertBucket.run('caller', 'e'.repeat(64), 2, null, null, null, 3_000, 603_001, 1, 3_000));
    assert.throws(() => db.exec(`INSERT INTO worker_controls VALUES (
      'other', NULL, 1, 0, 0, NULL
    )`));
    assert.throws(() => db.exec(`UPDATE worker_controls SET paused = 'false'`));
    db.exec(`INSERT INTO profiles VALUES (
      '11111111111111111111111111111111', NULL, 1, 1
    )`);
    db.exec(`INSERT INTO profile_addresses VALUES (
      '11111111111111111111111111111111',
      'AbCdEfGhIjKlMnOpQrSt',
      'cipher', 'US', 'US', 'hint', NULL, NULL, 1, 1
    )`);
    assert.doesNotThrow(() => db.exec(`INSERT INTO profile_addresses VALUES (
      '11111111111111111111111111111111',
      'AbCdEfGhIjKlMnOpQrSt',
      'cipher', 'US', 'US', 'hint', NULL, NULL, 2, 2
    )`));
    assert.throws(() => db.exec(`INSERT INTO profile_addresses VALUES (
      '11111111111111111111111111111111',
      'AbCdEfGhIjKlMnOpQrSt',
      'changed', 'US', 'US', 'hint', NULL, NULL, 2, 2
    )`));
    assert.throws(() => db.exec(`UPDATE profile_addresses SET encrypted = 'changed'`));
    assert.throws(() => db.exec(`DELETE FROM profile_addresses`));
    assert.throws(() => db.exec(`DELETE FROM profiles`));
  } finally {
    db.close();
  }
});

test('Ops integrity rejects ledger, schema, and foreign-key drift', () => {
  const healthy = integrityInput();
  assert.throws(
    () => assertOpsD1Integrity(integrityInput({ migrations: [] })),
    /migrations/,
  );
  assert.throws(
    () => assertOpsD1Integrity(integrityInput({ schema: [] })),
    /schema/,
  );
  assert.throws(
    () => assertOpsD1Integrity(integrityInput({
      foreignKeyCheck: [{ table: 'profile_addresses' }],
    })),
    /foreign_key_check/,
  );
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    schema: healthy.schema.map((row) => row.name === 'worker_controls'
      ? { ...row, sql: String(row.sql).replace('BETWEEN 1 AND 1500', 'BETWEEN 1 AND 1501') }
      : row),
  })), /schema/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    schema: healthy.schema.map((row) => row.name === 'reveal_submission_insert_pause_guard'
      ? { ...row, sql: String(row.sql).replace('reveal submissions are paused', 'reveal  submissions are paused') }
      : row),
  })), /schema/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    tableList: healthy.tableList.map((row) =>
      row.name === 'worker_controls' ? { ...row, strict: 0 } : row),
  })), /strict flag/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    workerControlColumns: healthy.workerControlColumns.map((row) =>
      row.name === 'cursor_path' ? { ...row, type: 'INTEGER' } : row),
  })), /worker_controls columns/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    rateLimitBucketColumns: healthy.rateLimitBucketColumns.map((row) =>
      row.name === 'subject_hash' ? { ...row, pk: 1 } : row),
  })), /primary-key position/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    anonymousAuthSessionExpiryIndexColumns: [
      { seqno: 0, cid: 6, name: 'expires_at_ms' },
    ],
  })), /anonymous-auth expiry index columns/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    staffAuthSessionExpiryIndexColumns: [
      { seqno: 0, cid: 6, name: 'expires_at_ms' },
      { seqno: 1, cid: 1, name: 'secret_hash' },
    ],
  })), /staff-auth session expiry index columns/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    staffAuthChallengeExpiryIndexColumns: [
      { seqno: 0, cid: 4, name: 'expires_at_ms' },
      { seqno: 1, cid: 1, name: 'wallet' },
    ],
  })), /staff-auth challenge expiry index columns/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    rateLimitBucketExpiryIndexColumns: [{ seqno: 0, cid: 9, name: 'updated_at_ms' }],
  })), /rate-limit bucket expiry index columns/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    expiryCleanupQueryPlans: {
      ...healthy.expiryCleanupQueryPlans,
      anonymousAuthSessions: [{ detail: 'SCAN anonymous_auth_sessions' }],
    },
  })), /does not use anonymous_auth_sessions_expires_at_ms/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({
    expiryCleanupQueryPlans: {
      ...healthy.expiryCleanupQueryPlans,
      rateLimitBuckets: [
        ...healthy.expiryCleanupQueryPlans.rateLimitBuckets,
        { detail: 'USE TEMP B-TREE FOR ORDER BY' },
      ],
    },
  })), /uses a temporary B-tree/);
  assert.throws(() => assertOpsD1Integrity(integrityInput({ quickCheck: [] })), /quick_check/);
});

test('Ops integrity does not depend on the historical notification cursor row', () => {
  const report = assertOpsD1Integrity(integrityInput({}, (db) => {
    db.exec('DELETE FROM worker_controls');
  }));
  assert.equal(Object.hasOwn(report, 'readyNotificationCursor'), false);
});

test('reveal-submission controls expose status, pause, and resume only', async () => {
  assert.deepEqual(parseRevealSubmissionsControlArgs(['status']), {
    command: 'status',
    write: false,
  });
  assert.deepEqual(parseRevealSubmissionsControlArgs(['pause', '--write']), {
    command: 'pause',
    write: true,
  });
  assert.deepEqual(parseRevealSubmissionsControlArgs(['resume', '--write']), {
    command: 'resume',
    write: true,
  });
  assert.throws(() => parseRevealSubmissionsControlArgs(['replace', '--write']), /Expected status/);
  assert.throws(() => parseRevealSubmissionsControlArgs(['status', '--write']), /read-only/);

  const baseControl = parseRevealSubmissionsControl({
    singleton: 1,
    paused: 0,
    revision: 4,
    updated_at_ms: 1_000,
  });
  const calls: unknown[] = [];
  const dependencies: RevealSubmissionsControlDependencies = {
    nowMs: () => 2_000,
    readControl: () => baseControl,
    readSubmissionCount: () => 17,
    setPaused: (paused, revision, nowMs) => {
      calls.push([paused, revision, nowMs]);
      return {
        ...baseControl,
        paused,
        revision: revision + 1,
        updatedAtMs: nowMs,
      };
    },
  };
  assert.deepEqual(await runRevealSubmissionsControl(
    { command: 'status', write: false },
    dependencies,
  ), {
    control: baseControl,
    submissionCount: 17,
  });
  assert.equal((await runRevealSubmissionsControl(
    { command: 'pause', write: true },
    dependencies,
  )).control.paused, true);
  assert.equal((await runRevealSubmissionsControl(
    { command: 'resume', write: true },
    dependencies,
  )).control.paused, false);
  assert.deepEqual(calls, [
    [true, 4, 2_000],
    [false, 4, 2_000],
  ]);
});
