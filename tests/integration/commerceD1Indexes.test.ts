import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import { sqlSchemaFingerprint } from '../../scripts/shared/sqlSchemaFingerprint.ts';
import { MAX_FULFILLMENT_ORDER_DROPS } from '../../shared/fulfillmentOrdersPagination.ts';
import {
  adminIrlRedeemWorkflowStatusQuery,
  deliveryOrdersByOwnerQuery,
  deliveryRecoveryPageQuery,
  dueReadyNotificationsQuery,
  dueStripeTerminalNotificationsQuery,
  fulfillmentFigureInputsQuery,
  fulfillmentOrdersQuery,
  legacyClaimAssignmentsQuery,
  manualReviewCheckoutsQuery,
  pendingReadyNotificationsQuery,
  shipmentHistoryPageQuery,
  shipmentPresenceQuery,
  staleStripeFulfillmentsQuery,
  type CommerceSqlQuery,
} from '../../cloud/workers/api/src/commerceQueries.ts';

const schemaSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0001_current_schema.sql', import.meta.url),
  'utf8',
);
const leaseMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0002_authority_control_lease.sql', import.meta.url),
  'utf8',
);
const wipeReadinessMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0003_wipe_readiness_guard.sql', import.meta.url),
  'utf8',
);
const readyNotificationOwnerIndexesMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0004_ready_notification_owner_indexes.sql', import.meta.url),
  'utf8',
);
const deliveryOwnerQueryRevisionsMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0005_delivery_owner_query_revisions.sql', import.meta.url),
  'utf8',
);
const documentPathRevisionsMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0006_document_path_revisions.sql', import.meta.url),
  'utf8',
);
const stripeTerminalNotificationsMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0007_stripe_terminal_notifications.sql', import.meta.url),
  'utf8',
);
const adminIrlRedeemWorkflowOperationMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0008_admin_irl_redeem_workflow_operation.sql', import.meta.url),
  'utf8',
);
const readyNotificationDueIndexMigrationSql = readFileSync(
  new URL('../../cloud/workers/api/commerce-migrations/0009_ready_notification_due_index.sql', import.meta.url),
  'utf8',
);
const authorityLeaseToken = '123e4567-e89b-42d3-a456-426614174000';
const d1NowMsSql = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
const deliveryOwnerRevisionTriggers = [
  'commerce_delivery_owner_revision_arrival',
  'commerce_delivery_owner_revision_delete',
  'commerce_delivery_owner_revision_delete_guard',
  'commerce_delivery_owner_revision_departure',
  'commerce_delivery_owner_revision_insert',
  'commerce_delivery_owner_revision_insert_guard',
  'commerce_delivery_owner_revision_path',
  'commerce_delivery_owner_revision_update_guard',
] as const;
const documentPathRevisionTriggers = [
  'commerce_document_path_revision_delete',
  'commerce_document_path_revision_delete_guard',
  'commerce_document_path_revision_insert',
  'commerce_document_path_revision_insert_guard',
  'commerce_document_path_revision_path_departure',
  'commerce_document_path_revision_update',
  'commerce_document_path_revision_update_guard',
] as const;

function databaseBeforeDeliveryOwnerRevisions(): DatabaseSync {
  const db = new DatabaseSync(':memory:');
  db.exec(schemaSql);
  db.exec(leaseMigrationSql);
  db.exec(wipeReadinessMigrationSql);
  db.exec(readyNotificationOwnerIndexesMigrationSql);
  return db;
}

function databaseBeforeDocumentPathRevisions(): DatabaseSync {
  const db = databaseBeforeDeliveryOwnerRevisions();
  db.exec(deliveryOwnerQueryRevisionsMigrationSql);
  return db;
}

function databaseBeforeWorkflowOperationIndex(): DatabaseSync {
  const db = databaseBeforeDocumentPathRevisions();
  db.exec(documentPathRevisionsMigrationSql);
  db.exec(stripeTerminalNotificationsMigrationSql);
  return db;
}

function database(): DatabaseSync {
  const db = databaseBeforeWorkflowOperationIndex();
  db.exec(adminIrlRedeemWorkflowOperationMigrationSql);
  db.exec(readyNotificationDueIndexMigrationSql);
  resumeCommerceAfterMigration(db);
  return db;
}

function insertTestDocument(db: DatabaseSync, args: {
  data?: Record<string, unknown>;
  documentId: string;
  dropId: string | null;
  kind: 'admin_irl_redeem_request' | 'claim_code' | 'delivery_order' | 'stripe_checkout';
  path: string;
}): void {
  db.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json,
    version, create_time, update_time, processed_at_seconds, processed_at_nanos
  ) VALUES (?, ?, ?, ?, ?, 1, 'created', 'updated', NULL, NULL)`).run(
    args.path,
    args.kind,
    args.dropId,
    args.documentId,
    JSON.stringify(args.data || {}),
  );
}

function runDocumentEpoch(db: DatabaseSync, operation: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    operation();
    db.exec(`UPDATE commerce_authority_control SET
      documents_revision = documents_revision + 1,
      updated_at_ms = updated_at_ms + 1
      WHERE singleton = 1`);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function runMigration(db: DatabaseSync, migrationSql: string): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    db.exec(migrationSql);
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }
}

function documentPathMigrationObjects(db: DatabaseSync): string[] {
  return db.prepare(`SELECT name FROM sqlite_schema
    WHERE name LIKE 'commerce_document_path_revision%'
    ORDER BY name`).all().map((row) => String(row.name));
}

function insertAuthorityLease(db: DatabaseSync): void {
  db.prepare(`INSERT INTO commerce_authority_control_lease (
    singleton, lease_token, acquired_at_ms, expires_at_ms
  ) VALUES (1, ?, ${d1NowMsSql}, ${d1NowMsSql} + 60000)`).run(authorityLeaseToken);
}

function pauseCommerceForMigration(db: DatabaseSync, ready: boolean): void {
  insertAuthorityLease(db);
  db.exec(`UPDATE commerce_authority_control SET
    authority_state = 'paused', revision = revision + 1, paused_at_ms = NULL,
    updated_at_ms = ${d1NowMsSql} WHERE singleton = 1`);
  if (ready) {
    db.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
  }
  db.exec('DELETE FROM commerce_authority_control_lease');
}

function resumeCommerceAfterMigration(db: DatabaseSync): void {
  insertAuthorityLease(db);
  db.exec(`UPDATE commerce_authority_control SET
    paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
    WHERE singleton = 1 AND authority_state = 'paused' AND paused_at_ms IS NULL`);
  db.exec(`UPDATE commerce_authority_control SET
    authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
    updated_at_ms = ${d1NowMsSql} WHERE singleton = 1`);
  db.exec('DELETE FROM commerce_authority_control_lease');
}

function deliveryOwnerRevisions(db: DatabaseSync): Array<{ owner: string; revision: number }> {
  return db.prepare(`SELECT owner, revision FROM commerce_delivery_owner_revisions
    ORDER BY owner`).all().map((row) => ({
      owner: String(row.owner),
      revision: Number(row.revision),
    }));
}

function documentPathRevisions(db: DatabaseSync): Array<{ documentPath: string; revision: number }> {
  return db.prepare(`SELECT document_path, revision FROM commerce_document_path_revisions
    ORDER BY document_path`).all().map((row) => ({
      documentPath: String(row.document_path),
      revision: Number(row.revision),
    }));
}

function documentPathRevisionHealth(db: DatabaseSync): Record<string, unknown> {
  return { ...db.prepare(`SELECT
    (SELECT COUNT(*) FROM commerce_document_path_revisions) AS count,
    (SELECT COUNT(*) FROM commerce_document_path_revisions
      WHERE revision NOT BETWEEN 1 AND 9007199254740991) AS invalid_count,
    (SELECT COUNT(*) FROM commerce_document_path_revisions
      WHERE revision > (
        SELECT documents_revision FROM commerce_authority_control WHERE singleton = 1
      )) AS future_count,
    (SELECT COUNT(*)
      FROM commerce_documents AS document
      LEFT JOIN commerce_document_path_revisions AS path_revision
        ON path_revision.document_path = document.document_path
      WHERE path_revision.document_path IS NULL) AS missing_live_count`).get()! };
}

function indexColumns(db: DatabaseSync, name: string): string[] {
  return db.prepare(`PRAGMA index_info(${name})`).all().map((row) => String(row.name));
}

function planDetails(db: DatabaseSync, query: CommerceSqlQuery): string {
  return db.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.bindings).map((row) => String(row.detail)).join('\n');
}

test('Commerce migrations through the ready due index preserve the authority and guard schema', () => {
  const db = database();
  try {
    const authority = { ...db.prepare('SELECT * FROM commerce_authority_control').get()! };
    const { updated_at_ms: updatedAtMs, ...authorityState } = authority;
    assert.deepEqual(authorityState, {
      singleton: 1,
      authority_state: 'd1',
      revision: 3,
      documents_revision: 0,
      paused_at_ms: null,
    });
    assert.equal(Number.isSafeInteger(updatedAtMs), true);
    assert.deepEqual(
      db.prepare(`SELECT name FROM pragma_table_list
        WHERE schema = 'main' AND name NOT LIKE 'sqlite_%'
        ORDER BY name`).all().map((row) => String(row.name)),
      [
        'commerce_authority_control',
        'commerce_authority_control_lease',
        'commerce_commit_guards',
        'commerce_delivery_owner_revisions',
        'commerce_document_path_revisions',
        'commerce_documents',
        'commerce_wipe_guards',
      ],
    );
    assert.deepEqual(
      db.prepare(`SELECT name FROM sqlite_schema
        WHERE type = 'trigger' AND name LIKE 'commerce_%'
        ORDER BY name`).all().map((row) => String(row.name)),
      [
        'commerce_authority_delete_guard',
        'commerce_authority_revision_guard',
        'commerce_authority_transition_guard',
        'commerce_authority_update_guard',
        'commerce_commit_guard_validate',
        ...deliveryOwnerRevisionTriggers,
        ...documentPathRevisionTriggers,
        'commerce_documents_delete_authority_guard',
        'commerce_documents_identity_insert_guard',
        'commerce_documents_identity_update_guard',
        'commerce_documents_insert_authority_guard',
        'commerce_documents_update_authority_guard',
        'commerce_documents_version_update_guard',
        'commerce_wipe_guard_validate',
      ],
    );
    assert.deepEqual(
      db.prepare("SELECT name FROM pragma_table_info('commerce_commit_guards') ORDER BY cid")
        .all().map((row) => String(row.name)),
      [
        'guard_id',
        'expectations_json',
        'expected_documents_revision',
        'created_at_ms',
        'delivery_owner_expectations_json',
      ],
    );
    assert.deepEqual(
      db.prepare("SELECT name FROM pragma_table_info('commerce_delivery_owner_revisions') ORDER BY cid")
        .all().map((row) => String(row.name)),
      ['owner', 'revision'],
    );
    assert.equal(db.prepare(`SELECT strict FROM pragma_table_list
      WHERE schema = 'main' AND name = 'commerce_delivery_owner_revisions'`).get()!.strict, 1);
    assert.deepEqual(
      db.prepare("SELECT name FROM pragma_table_info('commerce_document_path_revisions') ORDER BY cid")
        .all().map((row) => String(row.name)),
      ['document_path', 'revision'],
    );
    assert.equal(db.prepare(`SELECT strict FROM pragma_table_list
      WHERE schema = 'main' AND name = 'commerce_document_path_revisions'`).get()!.strict, 1);
  } finally {
    db.close();
  }
});

test('Delivery-owner migration preserves legacy guards and starts existing owners at epoch zero', () => {
  const db = databaseBeforeDeliveryOwnerRevisions();
  try {
    const documentPath = 'drops/drop/deliveryOrders/1';
    const currentExpectations = JSON.stringify([{ path: documentPath, version: 1 }]);
    runDocumentEpoch(db, () => {
      insertTestDocument(db, {
        data: { owner: 'existing-owner', status: 'ready_to_ship' },
        documentId: '1',
        dropId: 'drop',
        kind: 'delivery_order',
        path: documentPath,
      });
    });
    db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('before-migration', ?, 1, 1)`).run(currentExpectations);
    db.exec(deliveryOwnerQueryRevisionsMigrationSql);

    assert.deepEqual(deliveryOwnerRevisions(db), []);
    assert.equal(db.prepare(`SELECT delivery_owner_expectations_json
      FROM commerce_commit_guards WHERE guard_id = 'before-migration'`).get()!.delivery_owner_expectations_json, '[]');
    assert.doesNotThrow(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('after-migration', ?, 1, 2)`).run(currentExpectations));
    assert.equal(db.prepare(`SELECT delivery_owner_expectations_json
      FROM commerce_commit_guards WHERE guard_id = 'after-migration'`).get()!.delivery_owner_expectations_json, '[]');
    assert.throws(
      () => db.prepare(`INSERT INTO commerce_commit_guards (
        guard_id, expectations_json, expected_documents_revision, created_at_ms
      ) VALUES ('stale-path', ?, 1, 3)`).run(JSON.stringify([{ path: documentPath, version: 0 }])),
      /commerce transaction conflict/,
    );
    assert.throws(
      () => db.prepare(`INSERT INTO commerce_commit_guards (
        guard_id, expectations_json, expected_documents_revision, created_at_ms
      ) VALUES ('stale-global', ?, 0, 4)`).run(currentExpectations),
      /commerce transaction conflict/,
    );
  } finally {
    db.close();
  }
});

test('Document-path migration backfills the current epoch and preserves legacy guards', () => {
  const db = databaseBeforeDocumentPathRevisions();
  try {
    const firstPath = 'claimCodes/FIRST';
    const secondPath = 'claimCodes/SECOND';
    runDocumentEpoch(db, () => {
      insertTestDocument(db, {
        documentId: 'FIRST',
        dropId: null,
        kind: 'claim_code',
        path: firstPath,
      });
      insertTestDocument(db, {
        documentId: 'SECOND',
        dropId: null,
        kind: 'claim_code',
        path: secondPath,
      });
    });
    runDocumentEpoch(db, () => db.exec(`UPDATE commerce_documents
      SET document_json = json_set(document_json, '$.status', 'used'), version = version + 1
      WHERE document_path = 'claimCodes/FIRST'`));
    const legacyExpectations = JSON.stringify([{ path: firstPath, version: 2 }]);
    db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('before-path-migration', ?, 2, 1)`).run(legacyExpectations);

    pauseCommerceForMigration(db, true);
    db.exec(documentPathRevisionsMigrationSql);
    resumeCommerceAfterMigration(db);

    assert.deepEqual(documentPathRevisions(db), [
      { documentPath: firstPath, revision: 2 },
      { documentPath: secondPath, revision: 2 },
    ]);
    assert.equal(db.prepare(`SELECT expectations_json FROM commerce_commit_guards
      WHERE guard_id = 'before-path-migration'`).get()!.expectations_json, legacyExpectations);
    assert.doesNotThrow(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('legacy-path-expectation', ?, NULL, 2)`).run(legacyExpectations));
    assert.doesNotThrow(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('current-path-expectation', ?, NULL, 3)`).run(JSON.stringify([
      { path: firstPath, version: 2, pathRevision: 2 },
    ])));
    assert.throws(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('stale-path-expectation', ?, NULL, 4)`).run(JSON.stringify([
      { path: firstPath, version: 2, pathRevision: 1 },
    ])), /commerce transaction conflict/);
  } finally {
    db.close();
  }
});

test('Document-path migration requires a completed pause and failed attempts can retry cleanly', () => {
  const fresh = databaseBeforeDocumentPathRevisions();
  try {
    assert.doesNotThrow(() => runMigration(fresh, documentPathRevisionsMigrationSql));
    assert.deepEqual({ ...fresh.prepare(`SELECT authority_state, revision, documents_revision, paused_at_ms
      FROM commerce_authority_control WHERE singleton = 1`).get()! }, {
      authority_state: 'paused',
      revision: 2,
      documents_revision: 0,
      paused_at_ms: null,
    });
    assert.equal(fresh.prepare(`SELECT authority_state = 'd1' AS valid
      FROM commerce_authority_control WHERE singleton = 1`).get()!.valid, 0);
    insertAuthorityLease(fresh);
    assert.throws(() => fresh.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql} WHERE singleton = 1`),
    /invalid commerce authority readiness mutation/);
    fresh.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    assert.doesNotThrow(() => fresh.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql} WHERE singleton = 1`));
    fresh.exec('DELETE FROM commerce_authority_control_lease');
  } finally {
    fresh.close();
  }

  const emptyButDraining = databaseBeforeDocumentPathRevisions();
  try {
    pauseCommerceForMigration(emptyButDraining, false);
    assert.throws(
      () => runMigration(emptyButDraining, documentPathRevisionsMigrationSql),
      /commerce must be paused and drained before document-path migration/,
    );
    assert.deepEqual(documentPathMigrationObjects(emptyButDraining), []);
    pauseCommerceForMigration(emptyButDraining, true);
    assert.doesNotThrow(() => runMigration(emptyButDraining, documentPathRevisionsMigrationSql));
  } finally {
    emptyButDraining.close();
  }

  const active = databaseBeforeDocumentPathRevisions();
  try {
    runDocumentEpoch(active, () => insertTestDocument(active, {
      documentId: 'ACTIVE',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/ACTIVE',
    }));
    assert.throws(
      () => runMigration(active, documentPathRevisionsMigrationSql),
      /commerce must be paused and drained before document-path migration/,
    );
    assert.deepEqual(documentPathMigrationObjects(active), []);
    pauseCommerceForMigration(active, true);
    assert.doesNotThrow(() => runMigration(active, documentPathRevisionsMigrationSql));
    assert.deepEqual(documentPathRevisions(active), [{ documentPath: 'claimCodes/ACTIVE', revision: 1 }]);
  } finally {
    active.close();
  }

  const draining = databaseBeforeDocumentPathRevisions();
  try {
    runDocumentEpoch(draining, () => insertTestDocument(draining, {
      documentId: 'DRAINING',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/DRAINING',
    }));
    pauseCommerceForMigration(draining, false);
    assert.throws(
      () => runMigration(draining, documentPathRevisionsMigrationSql),
      /commerce must be paused and drained before document-path migration/,
    );
    assert.deepEqual(documentPathMigrationObjects(draining), []);
    pauseCommerceForMigration(draining, true);
    assert.doesNotThrow(() => runMigration(draining, documentPathRevisionsMigrationSql));
    assert.deepEqual(documentPathRevisions(draining), [{ documentPath: 'claimCodes/DRAINING', revision: 1 }]);
  } finally {
    draining.close();
  }

  const usedButEmpty = databaseBeforeDocumentPathRevisions();
  try {
    runDocumentEpoch(usedButEmpty, () => insertTestDocument(usedButEmpty, {
      documentId: 'REMOVED',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/REMOVED',
    }));
    runDocumentEpoch(usedButEmpty, () => usedButEmpty.exec(
      "DELETE FROM commerce_documents WHERE document_path = 'claimCodes/REMOVED'",
    ));
    assert.throws(
      () => runMigration(usedButEmpty, documentPathRevisionsMigrationSql),
      /commerce must be paused and drained before document-path migration/,
    );
    assert.deepEqual(documentPathMigrationObjects(usedButEmpty), []);
    pauseCommerceForMigration(usedButEmpty, true);
    assert.doesNotThrow(() => runMigration(usedButEmpty, documentPathRevisionsMigrationSql));
    assert.deepEqual(documentPathRevisions(usedButEmpty), []);
  } finally {
    usedButEmpty.close();
  }
});

test('Document-path revisions advance for inserts, updates, path moves, deletes, and recreations', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'A',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/A',
    }));
    assert.deepEqual(documentPathRevisions(db), [{ documentPath: 'claimCodes/A', revision: 1 }]);

    runDocumentEpoch(db, () => db.exec(`UPDATE commerce_documents
      SET document_json = json_set(document_json, '$.status', 'used'), version = version + 1
      WHERE document_path = 'claimCodes/A'`));
    assert.deepEqual(documentPathRevisions(db), [{ documentPath: 'claimCodes/A', revision: 2 }]);

    runDocumentEpoch(db, () => db.exec(`UPDATE commerce_documents
      SET document_path = 'claimCodes/B', document_id = 'B', version = version + 1
      WHERE document_path = 'claimCodes/A'`));
    assert.deepEqual(documentPathRevisions(db), [
      { documentPath: 'claimCodes/A', revision: 3 },
      { documentPath: 'claimCodes/B', revision: 3 },
    ]);

    runDocumentEpoch(db, () => db.exec("DELETE FROM commerce_documents WHERE document_path = 'claimCodes/B'"));
    assert.deepEqual(documentPathRevisions(db), [
      { documentPath: 'claimCodes/A', revision: 3 },
      { documentPath: 'claimCodes/B', revision: 4 },
    ]);

    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'A',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/A',
    }));
    assert.deepEqual(documentPathRevisions(db), [
      { documentPath: 'claimCodes/A', revision: 5 },
      { documentPath: 'claimCodes/B', revision: 4 },
    ]);
  } finally {
    db.close();
  }
});

test('Document-path guards permit unrelated epochs and reject absent and recreated ABA races', () => {
  const db = database();
  try {
    const targetPath = 'claimCodes/TARGET';
    const absentExpectation = JSON.stringify([{ path: targetPath, version: -1, pathRevision: 0 }]);
    const insertGuard = db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES (?, ?, NULL, 1)`);
    assert.doesNotThrow(() => insertGuard.run('absent-initial', absentExpectation));
    assert.doesNotThrow(() => insertGuard.run(
      'legacy-absent-initial',
      JSON.stringify([{ path: targetPath, version: -1 }]),
    ));

    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'OTHER',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/OTHER',
    }));
    assert.doesNotThrow(() => insertGuard.run('absent-after-unrelated', absentExpectation));

    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'TARGET',
      dropId: null,
      kind: 'claim_code',
      path: targetPath,
    }));
    const currentExpectation = JSON.stringify([{ path: targetPath, version: 1, pathRevision: 2 }]);
    runDocumentEpoch(db, () => db.exec(`UPDATE commerce_documents
      SET document_json = json_set(document_json, '$.status', 'used'), version = version + 1
      WHERE document_path = 'claimCodes/OTHER'`));
    assert.doesNotThrow(() => insertGuard.run('current-after-unrelated', currentExpectation));

    runDocumentEpoch(db, () => db.exec("DELETE FROM commerce_documents WHERE document_path = 'claimCodes/TARGET'"));
    assert.throws(() => insertGuard.run('absent-aba', absentExpectation), /commerce transaction conflict/);
    assert.throws(() => insertGuard.run(
      'legacy-absent-fails-closed',
      JSON.stringify([{ path: targetPath, version: -1 }]),
    ), /commerce transaction conflict/);
    assert.doesNotThrow(() => insertGuard.run(
      'current-absent',
      JSON.stringify([{ path: targetPath, version: -1, pathRevision: 4 }]),
    ));
    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'TARGET',
      dropId: null,
      kind: 'claim_code',
      path: targetPath,
    }));
    assert.throws(() => insertGuard.run('recreated-aba', currentExpectation), /commerce transaction conflict/);
    assert.doesNotThrow(() => insertGuard.run(
      'legacy-current',
      JSON.stringify([{ path: targetPath, version: 1 }]),
    ));
    assert.throws(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('stale-global-after-path-migration', ?, 4, 2)`).run(
      JSON.stringify([{ path: targetPath, version: 1 }]),
    ), /commerce transaction conflict/);

    for (const [guardId, pathRevision] of [
      ['string-path-revision', '5'],
      ['null-path-revision', null],
      ['negative-path-revision', -1],
      ['unsafe-path-revision', 9_007_199_254_740_992],
    ] as const) {
      assert.throws(() => insertGuard.run(guardId, JSON.stringify([
        { path: targetPath, version: 1, pathRevision },
      ])), /commerce transaction conflict/);
    }
  } finally {
    db.close();
  }
});

test('Document-path revision tombstones reject deletion, rekeying, and non-increasing revisions', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'TOMBSTONE',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/TOMBSTONE',
    }));
    runDocumentEpoch(db, () => db.exec(
      "DELETE FROM commerce_documents WHERE document_path = 'claimCodes/TOMBSTONE'",
    ));
    assert.throws(() => db.exec(`DELETE FROM commerce_document_path_revisions
      WHERE document_path = 'claimCodes/TOMBSTONE'`), /tombstones cannot be deleted/);
    assert.throws(() => db.exec(`UPDATE commerce_document_path_revisions
      SET document_path = 'claimCodes/REKEYED', revision = revision + 1
      WHERE document_path = 'claimCodes/TOMBSTONE'`), /must increase in place/);
    assert.throws(() => db.exec(`UPDATE commerce_document_path_revisions
      SET revision = revision
      WHERE document_path = 'claimCodes/TOMBSTONE'`), /must increase in place/);
    assert.throws(() => db.exec(`UPDATE commerce_document_path_revisions
      SET revision = revision - 1
      WHERE document_path = 'claimCodes/TOMBSTONE'`), /must increase in place/);
    assert.throws(() => db.exec(`INSERT OR REPLACE INTO commerce_document_path_revisions
      (document_path, revision) VALUES ('claimCodes/TOMBSTONE', 1)`), /cannot move backward/);
    assert.deepEqual(documentPathRevisions(db), [
      { documentPath: 'claimCodes/TOMBSTONE', revision: 2 },
    ]);
  } finally {
    db.close();
  }
});

test('Document-path revision health detects future, missing, and invalid rows', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => insertTestDocument(db, {
      documentId: 'HEALTH',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/HEALTH',
    }));
    assert.deepEqual(documentPathRevisionHealth(db), {
      count: 1,
      invalid_count: 0,
      future_count: 0,
      missing_live_count: 0,
    });

    db.exec(`UPDATE commerce_document_path_revisions SET revision = revision + 1
      WHERE document_path = 'claimCodes/HEALTH'`);
    assert.equal(documentPathRevisionHealth(db).future_count, 1);

    db.exec('DROP TRIGGER commerce_document_path_revision_delete_guard');
    db.exec("DELETE FROM commerce_document_path_revisions WHERE document_path = 'claimCodes/HEALTH'");
    assert.equal(documentPathRevisionHealth(db).missing_live_count, 1);

    db.exec('PRAGMA ignore_check_constraints = ON');
    db.exec(`INSERT INTO commerce_document_path_revisions (document_path, revision)
      VALUES ('claimCodes/HEALTH', 0)`);
    assert.deepEqual(documentPathRevisionHealth(db), {
      count: 1,
      invalid_count: 1,
      future_count: 0,
      missing_live_count: 0,
    });
  } finally {
    db.close();
  }
});

test('Delivery-owner revision triggers cover membership changes and coalesce each document epoch', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => {
      for (let index = 1; index <= 450; index += 1) {
        insertTestDocument(db, {
          data: { owner: 'alpha', status: index % 2 ? 'ready_to_ship' : 'prepared' },
          documentId: String(index),
          dropId: 'drop-a',
          kind: 'delivery_order',
          path: `drops/drop-a/deliveryOrders/${index}`,
        });
      }
      insertTestDocument(db, {
        data: { owner: 'alpha', status: 'open' },
        documentId: 'checkout',
        dropId: 'drop-a',
        kind: 'stripe_checkout',
        path: 'drops/drop-a/stripeCheckouts/checkout',
      });
      insertTestDocument(db, {
        documentId: '3',
        dropId: 'drop-c',
        kind: 'delivery_order',
        path: 'drops/drop-c/deliveryOrders/3',
      });
    });
    assert.deepEqual(deliveryOwnerRevisions(db), [{ owner: 'alpha', revision: 1 }]);

    runDocumentEpoch(db, () => {
      db.exec(`UPDATE commerce_documents SET
        document_json = json_set(document_json, '$.status', 'processing'),
        version = version + 1
        WHERE document_path = 'drops/drop-a/deliveryOrders/1'`);
    });
    assert.deepEqual(deliveryOwnerRevisions(db), [{ owner: 'alpha', revision: 1 }]);

    runDocumentEpoch(db, () => {
      db.exec(`UPDATE commerce_documents SET
        document_path = 'drops/drop-a/deliveryOrders/moved-2', document_id = 'moved-2',
        version = version + 1
        WHERE document_path = 'drops/drop-a/deliveryOrders/2'`);
    });
    assert.deepEqual(deliveryOwnerRevisions(db), [{ owner: 'alpha', revision: 3 }]);

    runDocumentEpoch(db, () => {
      db.exec(`UPDATE commerce_documents SET
        document_json = json_set(document_json, '$.owner', 'beta'),
        version = version + 1
        WHERE document_path = 'drops/drop-a/deliveryOrders/1'`);
      db.exec(`UPDATE commerce_documents SET
        document_json = json_set(document_json, '$.owner', 'gamma'),
        version = version + 1
        WHERE document_path = 'drops/drop-c/deliveryOrders/3'`);
      db.exec(`UPDATE commerce_documents SET
        document_kind = 'delivery_order', version = version + 1
        WHERE document_path = 'drops/drop-a/stripeCheckouts/checkout'`);
    });
    assert.deepEqual(deliveryOwnerRevisions(db), [
      { owner: 'alpha', revision: 4 },
      { owner: 'beta', revision: 4 },
      { owner: 'gamma', revision: 4 },
    ]);

    runDocumentEpoch(db, () => {
      db.exec("DELETE FROM commerce_documents WHERE document_path = 'drops/drop-a/deliveryOrders/moved-2'");
      db.exec(`UPDATE commerce_documents SET
        document_json = json_remove(document_json, '$.owner'),
        version = version + 1
        WHERE document_path = 'drops/drop-c/deliveryOrders/3'`);
      db.exec(`UPDATE commerce_documents SET
        document_kind = 'stripe_checkout', version = version + 1
        WHERE document_path = 'drops/drop-a/deliveryOrders/1'`);
    });
    assert.deepEqual(deliveryOwnerRevisions(db), [
      { owner: 'alpha', revision: 5 },
      { owner: 'beta', revision: 5 },
      { owner: 'gamma', revision: 5 },
    ]);
    assert.equal(db.prepare(`SELECT documents_revision FROM commerce_authority_control
      WHERE singleton = 1`).get()!.documents_revision, 5);
  } finally {
    db.close();
  }
});

test('Delivery-owner commit guards accept exact epochs and reject malformed, duplicate, or stale scopes', () => {
  const db = database();
  try {
    assert.doesNotThrow(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, delivery_owner_expectations_json, created_at_ms
    ) VALUES ('absent', '[]', NULL, ?, 1)`).run(JSON.stringify([{ owner: 'absent-owner', revision: 0 }])));

    runDocumentEpoch(db, () => insertTestDocument(db, {
      data: { owner: 'current-owner' },
      documentId: '1',
      dropId: 'drop',
      kind: 'delivery_order',
      path: 'drops/drop/deliveryOrders/1',
    }));
    assert.doesNotThrow(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, delivery_owner_expectations_json, created_at_ms
    ) VALUES ('current', '[]', NULL, ?, 2)`).run(JSON.stringify([{ owner: 'current-owner', revision: 1 }])));

    for (const [guardId, expectations] of [
      ['stale', [{ owner: 'current-owner', revision: 0 }]],
      ['duplicate', [{ owner: 'current-owner', revision: 1 }, { owner: 'current-owner', revision: 1 }]],
      ['empty-owner', [{ owner: '', revision: 0 }]],
      ['extra-field', [{ owner: 'current-owner', revision: 1, extra: true }]],
      ['string-revision', [{ owner: 'current-owner', revision: '1' }]],
      ['unsafe-revision', [{ owner: 'current-owner', revision: 9_007_199_254_740_992 }]],
    ] as const) {
      assert.throws(() => db.prepare(`INSERT INTO commerce_commit_guards (
        guard_id, expectations_json, expected_documents_revision, delivery_owner_expectations_json, created_at_ms
      ) VALUES (?, '[]', NULL, ?, 3)`).run(guardId, JSON.stringify(expectations)), /commerce transaction conflict/);
    }
    assert.throws(() => db.prepare(`INSERT INTO commerce_commit_guards (
      guard_id, expectations_json, expected_documents_revision, delivery_owner_expectations_json, created_at_ms
    ) VALUES ('not-array', '[]', NULL, '{}', 4)`).run());
  } finally {
    db.close();
  }
});

test('Delivery-owner revision tombstones reject deletion, rekeying, and non-increasing revisions', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => insertTestDocument(db, {
      data: { owner: 'current-owner' },
      documentId: '1',
      dropId: 'drop',
      kind: 'delivery_order',
      path: 'drops/drop/deliveryOrders/1',
    }));
    assert.throws(
      () => db.exec("DELETE FROM commerce_delivery_owner_revisions WHERE owner = 'current-owner'"),
      /tombstones cannot be deleted/,
    );
    assert.throws(() => db.exec(`UPDATE commerce_delivery_owner_revisions
      SET owner = 'replacement-owner', revision = revision + 1
      WHERE owner = 'current-owner'`), /must increase in place/);
    assert.throws(() => db.exec(`UPDATE commerce_delivery_owner_revisions
      SET revision = revision
      WHERE owner = 'current-owner'`), /must increase in place/);
    assert.throws(() => db.exec(`UPDATE commerce_delivery_owner_revisions
      SET revision = revision - 1
      WHERE owner = 'current-owner'`), /must increase in place/);
    runDocumentEpoch(db, () => insertTestDocument(db, {
      data: { owner: 'current-owner' },
      documentId: '2',
      dropId: 'drop',
      kind: 'delivery_order',
      path: 'drops/drop/deliveryOrders/2',
    }));
    assert.deepEqual(deliveryOwnerRevisions(db), [{ owner: 'current-owner', revision: 2 }]);
    assert.throws(() => db.exec(`INSERT OR REPLACE INTO commerce_delivery_owner_revisions (owner, revision)
      VALUES ('current-owner', 1)`), /cannot move backward/);
    assert.deepEqual(deliveryOwnerRevisions(db), [{ owner: 'current-owner', revision: 2 }]);
  } finally {
    db.close();
  }
});

test('Delivery-owner revision health detects nonpositive values even when CHECK constraints are ignored', () => {
  const db = database();
  try {
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.exec("INSERT INTO commerce_delivery_owner_revisions (owner, revision) VALUES ('invalid-owner', 0)");
    assert.deepEqual({ ...db.prepare(`SELECT
      COUNT(*) AS count,
      COALESCE(SUM(revision < 1), 0) AS invalid_count,
      COALESCE(SUM(revision > (
        SELECT documents_revision FROM commerce_authority_control WHERE singleton = 1
      )), 0) AS future_count
      FROM commerce_delivery_owner_revisions`).get()! }, {
      count: 1,
      invalid_count: 1,
      future_count: 0,
    });
  } finally {
    db.close();
  }
});

test('Commerce document updates must advance their version', () => {
  const db = database();
  try {
    insertTestDocument(db, {
      data: { status: 'unused' },
      documentId: 'VERSIONED',
      dropId: null,
      kind: 'claim_code',
      path: 'claimCodes/VERSIONED',
    });
    assert.throws(() => db.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json,
      version, create_time, update_time, processed_at_seconds, processed_at_nanos
    ) VALUES ('claimCodes/VERSIONED', 'claim_code', NULL, 'VERSIONED', ?, 1,
      'created', 'replacement', NULL, NULL)
    ON CONFLICT(document_path) DO UPDATE SET
      document_json = excluded.document_json,
      version = excluded.version,
      update_time = excluded.update_time`).run(JSON.stringify({ status: 'replacement' })),
    /document version must increase/);
    assert.deepEqual({ ...db.prepare(`SELECT document_json, version, update_time
      FROM commerce_documents WHERE document_path = 'claimCodes/VERSIONED'`).get()! }, {
      document_json: JSON.stringify({ status: 'unused' }),
      version: 1,
      update_time: 'updated',
    });
    db.exec(`UPDATE commerce_documents
      SET document_json = json_set(document_json, '$.status', 'used'),
        version = version + 1
      WHERE document_path = 'claimCodes/VERSIONED'`);
    assert.throws(() => db.exec(`UPDATE commerce_documents SET version = version - 1
      WHERE document_path = 'claimCodes/VERSIONED'`), /document version must increase/);
  } finally {
    db.close();
  }
});

test('Commerce authority pause and resume remain revision guarded', () => {
  const db = database();
  try {
    db.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, ?, ${d1NowMsSql}, ${d1NowMsSql} + 60000)`).run(authorityLeaseToken);
    db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', revision = 4, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    assert.throws(() => db.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json,
      version, create_time, update_time
    ) VALUES ('claimCodes/code', 'claim_code', NULL, 'code', '{}', 1, 'created', 'updated')`).run(),
    /commerce authority is not d1/);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = 5, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /invalid commerce authority readiness mutation/);
    db.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = 5, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', paused_at_ms = NULL, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /revision conflict/);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'other', revision = 6, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`));
  } finally {
    db.close();
  }
});

test('Commerce readiness markers require a leased D1-time update', () => {
  const db = database();
  try {
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', revision = 4,
      paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /coordination lease is required/);

    db.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, ?, ${d1NowMsSql}, ${d1NowMsSql} + 60000)`).run(authorityLeaseToken);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', revision = 4,
      paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /invalid commerce authority readiness mutation/);

    db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', revision = 4, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    for (const offset of [-1000, 1000]) {
      assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
        paused_at_ms = ${d1NowMsSql} + ${offset}, updated_at_ms = ${d1NowMsSql}
        WHERE singleton = 1`), /invalid commerce authority readiness mutation/);
    }
    db.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = ${d1NowMsSql}, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    const ready = db.prepare(`SELECT paused_at_ms, updated_at_ms
      FROM commerce_authority_control WHERE singleton = 1`).get()!;
    assert.equal(ready.paused_at_ms, ready.updated_at_ms);

    db.exec('DELETE FROM commerce_authority_control_lease');
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = NULL, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /coordination lease is required/);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = 5, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /coordination lease is required/);

    db.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, ?, ${d1NowMsSql} - 2000, ${d1NowMsSql} - 1000)`).run(authorityLeaseToken);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = NULL, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /coordination lease is required/);

    db.exec('DELETE FROM commerce_authority_control_lease');
    db.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, ?, ${d1NowMsSql}, ${d1NowMsSql} + 60000)`).run(authorityLeaseToken);
    db.exec(`UPDATE commerce_authority_control SET
      paused_at_ms = NULL, updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`);
    db.exec('DELETE FROM commerce_authority_control_lease');
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = 5, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /coordination lease is required/);
  } finally {
    db.close();
  }
});

test('Commerce authority coordination lease migration is strict and singleton', () => {
  const db = database();
  try {
    assert.deepEqual(
      db.prepare("SELECT name FROM pragma_table_info('commerce_authority_control_lease') ORDER BY cid")
        .all().map((row) => String(row.name)),
      ['singleton', 'lease_token', 'acquired_at_ms', 'expires_at_ms'],
    );
    assert.equal(db.prepare(`SELECT strict FROM pragma_table_list
      WHERE schema = 'main' AND name = 'commerce_authority_control_lease'`).get()!.strict, 1);
    db.prepare(`INSERT INTO commerce_authority_control_lease
      (singleton, lease_token, acquired_at_ms, expires_at_ms) VALUES (1, ?, 10, 20)`)
      .run('123e4567-e89b-42d3-a456-426614174000');
    assert.throws(() => db.prepare(`INSERT INTO commerce_authority_control_lease
      (singleton, lease_token, acquired_at_ms, expires_at_ms) VALUES (1, ?, 20, 30)`)
      .run('223e4567-e89b-42d3-a456-426614174000'));
    assert.throws(() => db.prepare(`UPDATE commerce_authority_control_lease
      SET expires_at_ms = acquired_at_ms`).run());
  } finally {
    db.close();
  }
});

test('Commerce wipe guards require an authority revision and maintenance readiness', () => {
  const db = database();
  try {
    assert.deepEqual(
      db.prepare("SELECT name FROM pragma_table_info('commerce_wipe_guards') ORDER BY cid")
        .all().map((row) => String(row.name)),
      [
        'guard_id',
        'expectations_json',
        'expected_documents_revision',
        'created_at_ms',
        'expected_authority_revision',
      ],
    );
  } finally {
    db.close();
  }
});

test('Commerce wipe guard fingerprints preserve SQL literal contents', () => {
  const db = database();
  try {
    const sql = String(db.prepare(`SELECT sql FROM sqlite_schema
      WHERE type = 'trigger' AND name = 'commerce_wipe_guard_validate'`).get()!.sql);
    assert.notEqual(
      sqlSchemaFingerprint(sql),
      sqlSchemaFingerprint(sql.replace('commerce wipe conflict', 'commerce  wipe conflict')),
    );
  } finally {
    db.close();
  }
});

test('Commerce wipe readiness migration clears legacy paused markers', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schemaSql);
    db.exec(leaseMigrationSql);
    db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', revision = 2, paused_at_ms = 1, updated_at_ms = 1
      WHERE singleton = 1`);
    db.exec(wipeReadinessMigrationSql);
    assert.equal(
      db.prepare('SELECT paused_at_ms FROM commerce_authority_control WHERE singleton = 1').get()!.paused_at_ms,
      null,
    );
    assert.throws(() => db.prepare(`INSERT INTO commerce_wipe_guards (
      guard_id, expectations_json, expected_documents_revision,
      expected_authority_revision, created_at_ms
    ) VALUES ('legacy', '[]', 0, 2, 1)`).run(), /maintenance is not ready/);
  } finally {
    db.close();
  }
});

test('Commerce authority cannot resume while a wipe guard remains', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(schemaSql);
    db.exec(leaseMigrationSql);
    db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'paused', revision = 2, paused_at_ms = 1, updated_at_ms = 1
      WHERE singleton = 1`);
    db.exec(`INSERT INTO commerce_wipe_guards (
      guard_id, expectations_json, expected_documents_revision, created_at_ms
    ) VALUES ('wipe:target:pending:0', '[]', 0, 1)`);
    db.exec(wipeReadinessMigrationSql);
    db.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, ?, ${d1NowMsSql}, ${d1NowMsSql} + 60000)`).run(authorityLeaseToken);
    assert.throws(() => db.exec(`UPDATE commerce_authority_control SET
      authority_state = 'd1', revision = 3, paused_at_ms = NULL,
      updated_at_ms = ${d1NowMsSql}
      WHERE singleton = 1`), /invalid commerce authority readiness mutation/);
  } finally {
    db.close();
  }
});

test('Stripe terminal-notification index migration preserves active Commerce state', () => {
  const db = databaseBeforeDocumentPathRevisions();
  try {
    db.exec(documentPathRevisionsMigrationSql);
    resumeCommerceAfterMigration(db);
    runDocumentEpoch(db, () => insertTestDocument(db, {
      kind: 'stripe_checkout',
      dropId: 'drop',
      documentId: 'cs_pending',
      path: 'drops/drop/stripeCheckouts/cs_pending',
      data: {
        status: 'fulfilled',
        stripeTerminalNotificationState: 'pending',
        stripeTerminalNotificationNextAttemptAtMs: 10,
      },
    }));
    const before = db.prepare('SELECT * FROM commerce_authority_control').all();
    const documentsBefore = db.prepare('SELECT * FROM commerce_documents').all();
    runMigration(db, stripeTerminalNotificationsMigrationSql);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_authority_control').all(), before);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_documents').all(), documentsBefore);
    assert.deepEqual(indexColumns(db, 'commerce_stripe_terminal_notifications_due'), ['null', 'document_path']);
  } finally {
    db.close();
  }
});

test('Admin IRL Workflow operation index migration preserves populated Commerce state', () => {
  for (const paused of [false, true]) {
    const db = databaseBeforeWorkflowOperationIndex();
    try {
      resumeCommerceAfterMigration(db);
      runDocumentEpoch(db, () => {
        for (const documentId of ['request-one', 'request-two']) {
          insertTestDocument(db, {
            kind: 'admin_irl_redeem_request',
            dropId: 'drop',
            documentId,
            path: `drops/drop/adminIrlRedeemRequests/${documentId}`,
            data: { workflowFinalizeV1: { operationId: `airf-v1-${'a'.repeat(64)}` } },
          });
        }
        insertTestDocument(db, {
          kind: 'delivery_order',
          dropId: 'drop',
          documentId: '1',
          path: 'drops/drop/deliveryOrders/1',
          data: { owner: 'owner', status: 'processing' },
        });
      });
      if (paused) pauseCommerceForMigration(db, true);
      const authorityBefore = db.prepare('SELECT * FROM commerce_authority_control').all();
      const documentsBefore = db.prepare('SELECT * FROM commerce_documents ORDER BY document_path').all();
      const ownerRevisionsBefore = deliveryOwnerRevisions(db);
      const pathRevisionsBefore = documentPathRevisions(db);

      runMigration(db, adminIrlRedeemWorkflowOperationMigrationSql);

      assert.deepEqual(db.prepare('SELECT * FROM commerce_authority_control').all(), authorityBefore);
      assert.deepEqual(db.prepare('SELECT * FROM commerce_documents ORDER BY document_path').all(), documentsBefore);
      assert.deepEqual(deliveryOwnerRevisions(db), ownerRevisionsBefore);
      assert.deepEqual(documentPathRevisions(db), pathRevisionsBefore);
      assert.deepEqual(indexColumns(db, 'commerce_admin_irl_redeem_workflow_operation'), ['null', 'document_path']);
      const index = db.prepare(`SELECT "unique", partial FROM pragma_index_list('commerce_documents')
        WHERE name = 'commerce_admin_irl_redeem_workflow_operation'`).get();
      assert.deepEqual({ ...index }, { unique: 0, partial: 1 });
    } finally {
      db.close();
    }
  }
});

test('Admin IRL Workflow status lookup searches its operation index without temporary sorting', () => {
  const db = database();
  try {
    const operationId = `airf-v1-${'a'.repeat(64)}`;
    runDocumentEpoch(db, () => {
      for (let index = 0; index < 500; index += 1) {
        insertTestDocument(db, {
          kind: 'admin_irl_redeem_request',
          dropId: 'drop',
          documentId: String(index),
          path: `drops/drop/adminIrlRedeemRequests/${index}`,
          data: {
            status: index % 2 ? 'processing' : 'completed',
            workflowFinalizeV1: {
              operationId: index === 100 || index === 101
                ? operationId
                : `airf-v1-${index.toString(16).padStart(64, '0')}`,
            },
          },
        });
      }
      insertTestDocument(db, {
        kind: 'delivery_order',
        dropId: 'drop',
        documentId: '1',
        path: 'drops/drop/deliveryOrders/1',
        data: { workflowFinalizeV1: { operationId } },
      });
    });
    const query = adminIrlRedeemWorkflowStatusQuery(operationId);
    const plan = planDetails(db, query);
    assert.match(plan, /SEARCH commerce_documents USING INDEX commerce_admin_irl_redeem_workflow_operation \(<expr>=\?\)/);
    assert.doesNotMatch(plan, /USE TEMP B-TREE/);
    assert.deepEqual(db.prepare(query.sql).all(...query.bindings).map((row) => row.document_path), [
      'drops/drop/adminIrlRedeemRequests/100',
      'drops/drop/adminIrlRedeemRequests/101',
    ]);
  } finally {
    db.close();
  }
});

test('Commerce baseline keeps required covering and partial indexes', () => {
  const db = database();
  for (const name of ['0010_dude_inventory.sql', '0011_stripe_order_disputes.sql', '0012_stripe_identity_lookup_indexes.sql', '0013_notification_outbox.sql']) {
    db.exec(readFileSync(new URL(`../../cloud/workers/api/commerce-migrations/${name}`, import.meta.url), 'utf8'));
  }
  try {
    const insert = db.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json,
      version, create_time, update_time, processed_at_seconds, processed_at_nanos
    ) VALUES (?, 'delivery_order', 'drop', ?, ?, 1, 'created', 'updated', NULL, NULL)`);
    runDocumentEpoch(db, () => {
      for (let index = 1; index <= 500; index += 1) {
        insert.run(
          `drops/drop/deliveryOrders/${index}`,
          String(index),
          JSON.stringify({
            owner: index % 2 ? 'owner' : 'other',
            status: 'ready_to_ship',
            buyerOrderReceivedEmailState: index === 100 ? 'pending' : 'queued',
            shipperReadyToShipEmailState: index === 200 ? 'pending' : 'queued',
          }),
        );
      }
    });
    assert.deepEqual(deliveryOwnerRevisions(db), [
      { owner: 'other', revision: 1 },
      { owner: 'owner', revision: 1 },
    ]);
    assert.equal(db.prepare(`SELECT documents_revision FROM commerce_authority_control
      WHERE singleton = 1`).get()!.documents_revision, 1);
    pauseCommerceForMigration(db, true);
    insertAuthorityLease(db);
    db.exec(`UPDATE commerce_notification_outbox_control SET preparation_state = 'preparing', source_documents_revision = 1`);
    for (const [id, kind] of [[100, 'buyer_order_received'], [200, 'shipper_ready_to_ship']] as const) {
      db.prepare(`INSERT INTO commerce_notification_outbox (
        parent_path, family, drop_id, generation, outcome, state, entries_json, revision, attempt_count,
        next_attempt_at_ms, claim_id, claim_expires_at_ms, retry_until_ms, created_at_ms, updated_at_ms, last_error_code
      ) VALUES (?, 'ready', 'drop', '00000000-0000-4000-8000-000000000601', NULL, 'pending', ?, 1, 0, 0, NULL, NULL, 10000, 0, 0, NULL)`)
        .run(`drops/drop/deliveryOrders/${id}`, JSON.stringify([{
          kind, jobId: '00000000-0000-4000-8000-000000000602',
          idempotencyKey: `drop:${id}:${kind === 'buyer_order_received' ? 'order_received' : 'ready_to_ship'}`, state: 'pending',
        }]));
    }
    db.exec(`UPDATE commerce_notification_outbox_control SET preparation_state = 'ready', prepared_at_ms = 0;
      UPDATE commerce_notification_outbox_control SET storage_mode = 'table';
      DELETE FROM commerce_authority_control_lease`);
    resumeCommerceAfterMigration(db);
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0014_drop_legacy_notification_indexes.sql', import.meta.url),
      'utf8',
    ));
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0015_manual_review_pagination.sql', import.meta.url),
      'utf8',
    ));
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0016_shipment_history_pagination.sql', import.meta.url),
      'utf8',
    ));
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0026_stripe_checkout_state.sql', import.meta.url),
      'utf8',
    ));
    db.exec('ANALYZE');
    assert.deepEqual(indexColumns(db, 'commerce_documents_delivery_owner_path'), [
      'owner',
      'document_path',
    ]);
    assert.deepEqual(indexColumns(db, 'commerce_documents_delivery_owner_status'), [
      'document_kind',
      'owner',
      'status',
      'document_path',
    ]);
    assert.deepEqual(indexColumns(db, 'commerce_delivery_orders_shipment_cursor'), [
      'owner', 'shipment_sort_at_ms', 'document_path',
    ]);
    assert.deepEqual(indexColumns(db, 'commerce_delivery_orders_shipment_session'), ['owner', 'null']);
    assert.equal(
      String(db.prepare(`SELECT sql FROM sqlite_schema
        WHERE type = 'index' AND name = 'commerce_documents_delivery_owner_path'`).get()!.sql)
        .replace(/\s+/g, ' ')
        .trim(),
      `CREATE INDEX commerce_documents_delivery_owner_path ON commerce_documents (owner, document_path)
        WHERE document_kind = 'delivery_order'`.replace(/\s+/g, ' ').trim(),
    );
    assert.deepEqual(indexColumns(db, 'commerce_documents_pack_projection'), [
      'document_kind',
      'drop_id',
      'pack_projection_state',
      'pack_projection_next_attempt_ms',
      'document_path',
    ]);
    assert.deepEqual(db.prepare(`SELECT name FROM sqlite_schema WHERE type = 'index' AND (
      name GLOB 'commerce_delivery_orders_*_notifications_pending*' OR
      name IN ('commerce_ready_notifications_due', 'commerce_stripe_terminal_notifications_due')
    )`).all(), []);
    assert.deepEqual(indexColumns(db, 'commerce_stripe_checkouts_reconciliation_due'), ['null', 'document_path']);
    assert.deepEqual(indexColumns(db, 'commerce_notification_outbox_due'), ['next_attempt_at_ms', 'parent_path', 'family']);
    assert.deepEqual(indexColumns(db, 'commerce_notification_outbox_family_due'), ['family', 'next_attempt_at_ms', 'parent_path']);
    assert.deepEqual(indexColumns(db, 'commerce_notification_outbox_pending_path'), ['family', 'parent_path']);
    assert.deepEqual(indexColumns(db, 'commerce_notification_outbox_pending_owner_path'), ['owner', 'family', 'parent_path']);
    assert.deepEqual(indexColumns(db, 'commerce_notification_outbox_stripe_due_at'), ['next_attempt_at_ms', 'parent_path']);
    const ownerQueryPlan = planDetails(db, deliveryOrdersByOwnerQuery({ owner: 'owner', limit: 450 }));
    assert.match(ownerQueryPlan, /SEARCH document USING INDEX commerce_documents_delivery_owner_path \(owner=\?\)/);
    assert.match(ownerQueryPlan, /SEARCH path_revision .*\(document_path=\?\) LEFT-JOIN/);
    assert.doesNotMatch(ownerQueryPlan, /USE TEMP B-TREE/);
    const historyPlan = planDetails(db, shipmentHistoryPageQuery({ owner: 'owner', limit: 51 }));
    assert.match(historyPlan, /SEARCH commerce_documents USING INDEX commerce_delivery_orders_shipment_cursor \(owner=\?\)/);
    assert.doesNotMatch(historyPlan, /USE TEMP B-TREE/);
    const manualReviewPlan = planDetails(db, manualReviewCheckoutsQuery({ dropId: 'drop', limit: 26 }));
    assert.match(manualReviewPlan, /SEARCH commerce_documents USING INDEX commerce_stripe_checkouts_manual_review_cursor/);
    const manualReviewCursorPlan = planDetails(db, manualReviewCheckoutsQuery({
      dropId: 'drop', limit: 26,
      startAfter: {
        version: 1, dropId: 'drop', sortAtMs: 200, sessionId: 'cs_cursor',
        documentPath: 'drops/drop/stripeCheckouts/cs_cursor',
      },
    }));
    assert.match(manualReviewCursorPlan,
      /\(manual_review_sort_at_ms,manual_review_session_id,document_path\)<\(\?,\?,\?\)/);
    assert.doesNotMatch(manualReviewPlan + manualReviewCursorPlan, /USE TEMP B-TREE/);
    const legacyClaimPlan = planDetails(db, legacyClaimAssignmentsQuery({ code: 'claim' }));
    assert.match(legacyClaimPlan, /SEARCH commerce_documents USING INDEX commerce_documents_assignment_claim/);
    for (const phase of ['processing', 'prepared'] as const) {
      for (const startAfterPath of [undefined, 'drops/drop/deliveryOrders/100']) {
        const query = deliveryRecoveryPageQuery({ owner: 'owner', phase, startAfterPath, limit: 9 });
        const deliveryRecoveryPlan = planDetails(db, query);
        assert.match(deliveryRecoveryPlan,
          /SEARCH document USING INDEX commerce_documents_delivery_owner_status \(document_kind=\? AND owner=\? AND status=\?/);
        if (startAfterPath) assert.match(deliveryRecoveryPlan, /document_path>\?/);
        assert.doesNotMatch(deliveryRecoveryPlan, /USE TEMP B-TREE/);
        assert.match(query.sql, /ORDER BY document\.document_path ASC LIMIT \?/);
        assert.equal(query.bindings.at(-1), 9);
      }
    }
    for (const owner of [undefined, 'other']) {
      for (const startAfterPath of [undefined, 'drops/drop/deliveryOrders/100']) {
        const query = pendingReadyNotificationsQuery({ limit: 8, owner, startAfterPath });
        const plan = planDetails(db, query);
        assert.match(plan, owner
          ? /SEARCH pending USING (?:COVERING )?INDEX commerce_notification_outbox_pending_owner_path/
          : /SEARCH outbox USING (?:COVERING )?INDEX commerce_notification_outbox_pending_path/);
        assert.doesNotMatch(plan, /USE TEMP B-TREE/);
        assert.deepEqual(db.prepare(query.sql).all(...query.bindings).map((row) => row.document_path),
          startAfterPath
            ? ['drops/drop/deliveryOrders/200']
            : ['drops/drop/deliveryOrders/100', 'drops/drop/deliveryOrders/200']);
      }
    }
    assert.match(planDetails(db, staleStripeFulfillmentsQuery(1)), /commerce_stripe_checkout_state_reconciliation_due/);
    const terminalNotificationPlan = planDetails(db, dueStripeTerminalNotificationsQuery({ dueAtMs: 1, limit: 20 }));
    assert.match(terminalNotificationPlan, /SEARCH due USING (?:COVERING )?INDEX commerce_notification_outbox_stripe_due_at/);
    assert.doesNotMatch(terminalNotificationPlan, /USE TEMP B-TREE/);
    const readyQuery = dueReadyNotificationsQuery({ dueAtMs: 1, limit: 8 });
    const readyPlan = planDetails(db, readyQuery);
    assert.match(readyPlan, /SEARCH outbox USING (?:COVERING )?INDEX commerce_notification_outbox_family_due/);
    assert.doesNotMatch(readyPlan, /USE TEMP B-TREE/);
    assert.deepEqual(db.prepare(readyQuery.sql).all(...readyQuery.bindings).map((row) => row.document_path),
      ['drops/drop/deliveryOrders/100', 'drops/drop/deliveryOrders/200']);
  } finally {
    db.close();
  }
});

test('fulfillment pagination seeks timestamp and null rows without temporary sorting before and after ANALYZE', () => {
  const db = database();
  try {
    const insert = db.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json,
      version, create_time, update_time, processed_at_seconds, processed_at_nanos
    ) VALUES (?, 'delivery_order', 'drop', ?, '{"status":"ready_to_ship"}', 1, 'created', 'updated', ?, ?)`);
    runDocumentEpoch(db, () => {
      for (let id = 0; id < 500; id += 1) {
        insert.run(`drops/drop/deliveryOrders/${id}`, String(id), id < 450 ? id : null, id < 450 ? 0 : null);
      }
    });
    const first = fulfillmentOrdersQuery({ dropId: 'drop', limit: 20 });
    const next = fulfillmentOrdersQuery({
      dropId: 'drop', limit: 20,
      startAfter: { processedAt: { seconds: 100, nanos: 0 }, documentPath: 'drops/drop/deliveryOrders/100' },
    });
    const undated = fulfillmentOrdersQuery({
      dropId: 'drop', limit: 20, includeUndated: true,
      startAfter: { processedAt: null, documentPath: 'drops/drop/deliveryOrders/475' },
    });
    for (const analyze of [false, true]) {
      if (analyze) db.exec('ANALYZE');
      const initialPlan = planDetails(db, first);
      const cursorPlan = planDetails(db, next);
      assert.match(initialPlan, /SEARCH commerce_documents USING INDEX commerce_documents_drop_processed_cursor \(document_kind=\? AND drop_id=\? AND status=\?\)/);
      assert.match(cursorPlan, /MERGE \(UNION ALL\)/);
      assert.match(cursorPlan, /\(processed_at_seconds,processed_at_nanos,document_path\)<\(\?,\?,\?\)/);
      assert.match(cursorPlan, /SEARCH commerce_documents USING INDEX commerce_documents_drop_processed_cursor \(document_kind=\? AND drop_id=\? AND status=\? AND processed_at_seconds=\?\)/);
      const undatedPlan = planDetails(db, undated);
      assert.match(undatedPlan, /commerce_documents_drop_processed_cursor .*processed_at_seconds=\? AND processed_at_nanos=\? AND document_path<\?/);
      assert.doesNotMatch(initialPlan + cursorPlan + undatedPlan, /SCAN commerce_documents|USE TEMP B-TREE/);
      assert.deepEqual(db.prepare(first.sql).all(...first.bindings).map((row) => row.document_id),
        Array.from({ length: 20 }, (_, index) => String(449 - index)));
      assert.deepEqual(db.prepare(next.sql).all(...next.bindings).map((row) => row.document_id),
        Array.from({ length: 20 }, (_, index) => String(99 - index)));
      assert.deepEqual(db.prepare(undated.sql).all(...undated.bindings).map((row) => row.document_id),
        Array.from({ length: 20 }, (_, index) => String(474 - index)));
    }
  } finally {
    db.close();
  }
});

test('fulfillment visibility migration indexes existing orders and merges every cursor range without sorting', t => {
  const db = database();
  t.after(() => db.close());
  const insert = db.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json,
    version, create_time, update_time, processed_at_seconds, processed_at_nanos
  ) VALUES (?, 'delivery_order', 'drop', ?, ?, 1, 'created', 'updated', ?, ?)`);
  runDocumentEpoch(db, () => {
    for (let id = 1; id <= 500; id++) {
      const data = {
        deliveryId: id, status: 'ready_to_ship', source: id % 5 === 0 ? ' \u2000admin_irl_redeem\u2028' : 'stripe_offchain',
        fulfillmentStatus: id % 2 === 0 ? 'Shipped' : 'Preparing',
        items: [{ kind: 'dude', refId: id }], irlClaims: [], addressSnapshot: { encrypted: 'private' },
      };
      insert.run(`drops/drop/deliveryOrders/${id}`, String(id), JSON.stringify(data), id <= 450 ? id : null, id <= 450 ? 0 : null);
    }
  });
  const documents = db.prepare('SELECT document_path, document_json, version FROM commerce_documents ORDER BY document_path').all();
  const authority = db.prepare('SELECT * FROM commerce_authority_control').get();
  runMigration(db, readFileSync(
    new URL('../../cloud/workers/api/commerce-migrations/0059_fulfillment_visibility.sql', import.meta.url), 'utf8',
  ));
  assert.deepEqual(db.prepare('SELECT document_path, document_json, version FROM commerce_documents ORDER BY document_path').all(), documents);
  assert.deepEqual(db.prepare('SELECT * FROM commerce_authority_control').get(), authority);

  const figures = fulfillmentFigureInputsQuery('drop');
  const dropIds = ['drop', ...Array.from({ length: MAX_FULFILLMENT_ORDER_DROPS - 1 }, (_, i) => `other-${i}`)];
  for (const analyze of [false, true]) {
    if (analyze) db.exec('ANALYZE');
    for (const visibility of ['all', 'not_shipped', 'shipped', 'redeemed_for_irl'] as const) {
      for (const startAfter of [
        undefined,
        { processedAt: { seconds: 100, nanos: 0 }, documentPath: 'drops/drop/deliveryOrders/100' },
        { processedAt: null, documentPath: 'drops/drop/deliveryOrders/475' },
      ]) {
        for (const scope of [{ dropId: 'drop' }, { dropIds }]) {
          const query = fulfillmentOrdersQuery({ ...scope, visibility, limit: 20, includeUndated: true, startAfter });
          assert.ok(query.bindings.length <= 100);
          const plan = planDetails(db, query);
          assert.doesNotMatch(plan, /SCAN commerce_documents|USE TEMP B-TREE/);
          const branches = (scope.dropIds?.length ?? 1) * (visibility === 'all' ? 2 : 1);
          const seeks = plan.match(/SEARCH commerce_documents USING INDEX commerce_delivery_orders_visibility_cursor \(drop_id=\? AND fulfillment_visibility=\?.*/g) ?? [];
          assert.equal(seeks.length, branches * (startAfter?.processedAt ? 2 : 1), plan);
          if (startAfter?.processedAt) {
            assert.equal(seeks.filter(s => s.includes('(processed_at_seconds,processed_at_nanos,document_path)<(?,?,?)')).length, branches);
            assert.equal(seeks.filter(s => s.includes('processed_at_seconds=?)')).length, branches);
          } else if (startAfter) {
            assert.ok(seeks.every(s => s.includes('processed_at_seconds=? AND processed_at_nanos=? AND document_path<?')));
          }
        }
      }
    }
    const plan = planDetails(db, figures);
    assert.match(plan, /MERGE \(UNION ALL\)/);
    assert.doesNotMatch(plan, /SCAN commerce_documents|USE TEMP B-TREE/);
    const rows = db.prepare(figures.sql).all(...figures.bindings);
    assert.equal(rows.length, 400);
    assert.deepEqual({ ...rows[0] }, {
      document_id: '449', source: 'stripe_offchain', fulfillment_status: 'Preparing', delivery_id_json: '449',
      items_json: '[{"kind":"dude","refId":449}]', irl_claims_json: '[]',
    });
    assert.equal(rows.at(-1)?.document_id, '451');
  }
});

test('manual-review pagination migration indexes populated documents without changing commerce state', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => {
      insertTestDocument(db, {
        kind: 'stripe_checkout', dropId: 'drop', documentId: 'cs_existing',
        path: 'drops/drop/stripeCheckouts/cs_existing',
        data: {
          status: 'fulfillment_failed', manualRefundReviewRequired: true,
          failedAt: 0, createdAt: 123.5, sessionId: '\u2000cs_existing\ufeff',
        },
      });
    });
    const before = db.prepare('SELECT document_path, document_json, version, create_time, update_time FROM commerce_documents').all();
    const authorityBefore = db.prepare('SELECT * FROM commerce_authority_control').all();
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0015_manual_review_pagination.sql', import.meta.url), 'utf8',
    ));
    assert.deepEqual(db.prepare('SELECT document_path, document_json, version, create_time, update_time FROM commerce_documents').all(), before);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_authority_control').all(), authorityBefore);
    assert.deepEqual({ ...db.prepare('SELECT manual_review_sort_at_ms, manual_review_session_id FROM commerce_documents').get() }, {
      manual_review_sort_at_ms: 123.5, manual_review_session_id: 'cs_existing',
    });
    assert.deepEqual(indexColumns(db, 'commerce_stripe_checkouts_manual_review_cursor'), [
      'drop_id', 'manual_review_sort_at_ms', 'manual_review_session_id', 'document_path',
    ]);
    assert.equal(db.prepare("SELECT COUNT(*) AS count FROM sqlite_schema WHERE name = 'commerce_documents_manual_review'").get()!.count, 1);
  } finally {
    db.close();
  }
});

test('shipment-history pagination migration preserves state and projects finite timestamps including zero', () => {
  const db = database();
  try {
    const cases = [
      { processedAt: 0, processingAt: 50, createdAt: 100, expected: 0 },
      { processedAt: 12.5, processingAt: 50, expected: 12.5 },
      { processedAt: { seconds: 1 }, processingAt: -4, createdAt: 100, expected: -4 },
      { processedAt: '120', processingAt: false, createdAt: 100, expected: 100 },
      { processedAt: null, processingAt: {}, createdAt: '100', expected: 0 },
      { processingAt: 0, createdAt: 100, expected: 0 },
      { createdAt: -0.5, expected: -0.5 },
    ];
    runDocumentEpoch(db, () => {
      cases.forEach(({ expected: _expected, ...data }, index) => insertTestDocument(db, {
        kind: 'delivery_order', dropId: 'drop', documentId: String(index),
        path: `drops/drop/deliveryOrders/${index}`, data: { owner: 'owner', status: 'ready_to_ship', ...data },
      }));
      db.prepare(`INSERT INTO commerce_documents (
        document_path, document_kind, drop_id, document_id, document_json,
        version, create_time, update_time, processed_at_seconds, processed_at_nanos
      ) VALUES ('drops/drop/deliveryOrders/overflow', 'delivery_order', 'drop', 'overflow',
        ?, 1, 'created', 'updated', NULL, NULL)`).run(
        '{"owner":"owner","status":"ready_to_ship","processedAt":1e999,"processingAt":-1e999,"createdAt":23}',
      );
    });
    const before = db.prepare('SELECT document_path, document_json, version, create_time, update_time FROM commerce_documents').all();
    const authorityBefore = db.prepare('SELECT * FROM commerce_authority_control').all();
    const ownerRevisionsBefore = deliveryOwnerRevisions(db);
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0016_shipment_history_pagination.sql', import.meta.url), 'utf8',
    ));
    assert.deepEqual(db.prepare('SELECT document_path, document_json, version, create_time, update_time FROM commerce_documents').all(), before);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_authority_control').all(), authorityBefore);
    assert.deepEqual(deliveryOwnerRevisions(db), ownerRevisionsBefore);
    assert.deepEqual(db.prepare('SELECT shipment_sort_at_ms FROM commerce_documents ORDER BY document_path').all()
      .map((row) => row.shipment_sort_at_ms), [...cases.map(({ expected }) => expected), 23]);
    assert.deepEqual({ ...db.prepare(`SELECT type, hidden FROM pragma_table_xinfo('commerce_documents')
      WHERE name = 'shipment_sort_at_ms'`).get() }, { type: 'REAL', hidden: 2 });
  } finally {
    db.close();
  }
});

test('shipment-history queries seek owner cursors and targeted presence without temporary sorting', () => {
  const db = database();
  try {
    runMigration(db, readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0016_shipment_history_pagination.sql', import.meta.url), 'utf8',
    ));
    runDocumentEpoch(db, () => {
      for (let id = 0; id < 500; id += 1) {
        insertTestDocument(db, {
          kind: 'delivery_order', dropId: 'drop', documentId: String(id),
          path: `drops/drop/deliveryOrders/${id}`,
          data: { owner: id < 250 ? 'owner' : 'other', status: 'ready_to_ship', processedAt: id,
            stripeCheckoutSessionId: `cs_${id}`, privateAddress: 'hidden' },
        });
      }
      for (const [id, data] of [
        ['excluded-source', { status: 'ready_to_ship', source: 'admin_irl_redeem' }],
        ['excluded-status', { status: 'shipped' }],
      ] as const) {
        insertTestDocument(db, {
          kind: 'delivery_order', dropId: 'drop', documentId: id, path: `drops/drop/deliveryOrders/${id}`,
          data: { owner: 'owner', processedAt: 999, stripeCheckoutSessionId: 'cs_249', ...data },
        });
      }
    });
    db.exec('ANALYZE');
    const first = shipmentHistoryPageQuery({ owner: 'owner', limit: 3 });
    const firstRows = db.prepare(first.sql).all(...first.bindings);
    assert.deepEqual(firstRows.map((row) => row.document_path), [249, 248, 247].map((id) => `drops/drop/deliveryOrders/${id}`));
    const firstProjection = JSON.parse(String(firstRows[0].document_json));
    assert.equal(firstProjection.privateAddress, undefined);
    assert.equal(firstProjection.processedAt, 249);
    assert.equal(firstProjection.stripeCheckoutSessionId, 'cs_249');
    const next = shipmentHistoryPageQuery({ owner: 'owner', limit: 3,
      startAfter: { version: 1, owner: 'owner', sortAtMs: 247, documentPath: 'drops/drop/deliveryOrders/247' } });
    assert.deepEqual(db.prepare(next.sql).all(...next.bindings).map((row) => row.document_path),
      [246, 245, 244].map((id) => `drops/drop/deliveryOrders/${id}`));
    const initialPlan = planDetails(db, first);
    const cursorPlan = planDetails(db, next);
    assert.match(initialPlan, /SEARCH commerce_documents USING INDEX commerce_delivery_orders_shipment_cursor \(owner=\?\)/);
    assert.match(cursorPlan, /\(shipment_sort_at_ms,document_path\)<\(\?,\?\)/);
    assert.doesNotMatch(initialPlan + cursorPlan, /USE TEMP B-TREE/);
    for (const selectors of [
      { stripeSessionIds: ['cs_249'] },
      { documentPaths: ['drops/drop/deliveryOrders/1'] },
      { stripeSessionIds: ['cs_249'], documentPaths: ['drops/drop/deliveryOrders/1'] },
    ]) {
      const query = shipmentPresenceQuery({ owner: 'owner', ...selectors });
      const plan = planDetails(db, query);
      if (selectors.stripeSessionIds) assert.match(plan, /commerce_delivery_orders_shipment_session \(owner=\? AND <expr>=\?\)/);
      if (selectors.documentPaths) assert.match(plan, /SEARCH commerce_documents USING INDEX sqlite_autoindex_commerce_documents_1 \(document_path=\?\)/);
      assert.doesNotMatch(plan, /USE TEMP B-TREE/);
      assert.deepEqual(db.prepare(query.sql).all(...query.bindings).map((row) => row.document_path), [
        ...(selectors.stripeSessionIds ? ['drops/drop/deliveryOrders/249'] : []),
        ...(selectors.documentPaths ? ['drops/drop/deliveryOrders/1'] : []),
      ]);
    }
  } finally {
    db.close();
  }
});

function legacyReadyDueQuery(db: DatabaseSync, dueAtMs: number): CommerceSqlQuery {
  const index = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'commerce_ready_notifications_due'").get()!.sql);
  const expression = index.match(/CASE WHEN[\s\S]*?END/)![0];
  return {
    sql: `SELECT document_path FROM commerce_authority_control AS authority
      CROSS JOIN commerce_documents INDEXED BY commerce_ready_notifications_due
      WHERE authority.singleton = 1 AND authority.authority_state = 'd1'
        AND document_kind = 'delivery_order' AND status = 'ready_to_ship'
        AND (buyer_notification_state = 'pending' OR shipper_notification_state = 'pending')
        AND (${expression}) <= ? ORDER BY (${expression}), document_path LIMIT 8`,
    bindings: [dueAtMs],
  };
}

test('ready-notification due index upgrades populated Commerce without changing documents or old indexes', () => {
  const db = databaseBeforeWorkflowOperationIndex();
  try {
    db.exec(adminIrlRedeemWorkflowOperationMigrationSql);
    resumeCommerceAfterMigration(db);
    runDocumentEpoch(db, () => {
      for (const [id, fields] of [
        ['unclaimed', {}],
        ['boundary', { readyToShipNotificationPublishClaimId: 'claim', readyToShipNotificationPublishClaimExpiresAtMs: 10 }],
        ['future', { readyToShipNotificationPublishClaimId: 'claim', readyToShipNotificationPublishClaimExpiresAtMs: 11 }],
      ] as const) {
        insertTestDocument(db, {
          documentId: id,
          dropId: 'drop',
          kind: 'delivery_order',
          path: `drops/drop/deliveryOrders/${id}`,
          data: {
            status: 'ready_to_ship',
            buyerOrderReceivedEmailState: 'pending',
            shipperReadyToShipEmailState: 'pending',
            ...fields,
          },
        });
      }
    });
    const before = db.prepare('SELECT * FROM commerce_documents ORDER BY document_path').all();
    const authorityBefore = db.prepare('SELECT * FROM commerce_authority_control').all();
    const revisionsBefore = db.prepare('SELECT * FROM commerce_document_path_revisions ORDER BY document_path').all();
    db.exec('ANALYZE commerce_documents');
    runMigration(db, readyNotificationDueIndexMigrationSql);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_documents ORDER BY document_path').all(), before);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_authority_control').all(), authorityBefore);
    assert.deepEqual(db.prepare('SELECT * FROM commerce_document_path_revisions ORDER BY document_path').all(), revisionsBefore);
    const query = legacyReadyDueQuery(db, 10);
    const plan = planDetails(db, query);
    assert.match(plan, /SEARCH commerce_documents USING INDEX commerce_ready_notifications_due/);
    assert.doesNotMatch(plan, /SCAN commerce_documents|USE TEMP B-TREE/);
    assert.deepEqual(
      db.prepare(query.sql).all(...query.bindings).map((row) => row.document_path),
      ['drops/drop/deliveryOrders/unclaimed', 'drops/drop/deliveryOrders/boundary'],
    );
    for (const [kind, column] of [['buyer', 'buyer_notification_state'], ['shipper', 'shipper_notification_state']]) {
      for (const suffix of ['', '_owner_path']) {
        const legacySql = `SELECT document_path FROM commerce_documents
          INDEXED BY commerce_delivery_orders_${kind}_notifications_pending${suffix}
          WHERE document_kind = 'delivery_order' AND status = 'ready_to_ship' AND ${column} = 'pending'`;
        assert.equal(db.prepare(legacySql).all().length, 3);
      }
    }
  } finally {
    db.close();
  }
});

test('ready-notification due index treats integral real expiries as leases', () => {
  const db = database();
  try {
    runDocumentEpoch(db, () => {
      insertTestDocument(db, {
        documentId: 'real-expiry',
        dropId: 'drop',
        kind: 'delivery_order',
        path: 'drops/drop/deliveryOrders/real-expiry',
        data: { status: 'ready_to_ship', buyerOrderReceivedEmailState: 'pending' },
      });
    });
    runDocumentEpoch(db, () => {
      db.prepare(`UPDATE commerce_documents SET version = version + 1, document_json = ?
        WHERE document_path = 'drops/drop/deliveryOrders/real-expiry'`)
        .run('{"status":"ready_to_ship","buyerOrderReceivedEmailState":"pending","readyToShipNotificationPublishClaimId":"claim","readyToShipNotificationPublishClaimExpiresAtMs":10.0}');
    });
    for (const [dueAtMs, expectedCount] of [[9, 0], [10, 1]]) {
      const query = legacyReadyDueQuery(db, dueAtMs);
      assert.equal(db.prepare(query.sql).all(...query.bindings).length, expectedCount);
    }
  } finally {
    db.close();
  }
});

test('Commerce baseline rejects root identity subjects and preserves nested snapshots', () => {
  const db = database();
  try {
    const document = {
      authSubject: 'anon:subject',
      owner: 'anonymous:anon:subject',
      ownerKind: 'anonymous',
      snapshot: { uid: 'historical-subject' },
      status: 'created',
    };
    db.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json,
      version, create_time, update_time
    ) VALUES (?, 'stripe_checkout', 'drop', 'session', ?, 1, 'created', 'updated')`)
      .run('drops/drop/stripeCheckouts/session', JSON.stringify(document));
    assert.equal(
      JSON.parse(String(db.prepare(`SELECT document_json FROM commerce_documents
        WHERE document_path = 'drops/drop/stripeCheckouts/session'`).get()!.document_json)).snapshot.uid,
      'historical-subject',
    );
    assert.throws(() => db.prepare(`UPDATE commerce_documents
      SET document_json = json_set(document_json, '$.uid', 'subject')
      WHERE document_path = 'drops/drop/stripeCheckouts/session'`).run(),
    /noncanonical identity data/);
  } finally {
    db.close();
  }
});
