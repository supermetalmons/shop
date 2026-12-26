import { readApiHarnessConfig } from '../../../../scripts/shared/workerConfig.ts';
import { nextPreparedDeliveryRecoveryDelayMs } from '../../../../shared/deliveryRecovery.ts';
import { createDeliveryRecoveryRecord, parseDeliveryRecoveryRow } from '../../../../shared/deliveryRecoveryState.ts';
import { deliveryRecoveryWriteStatement } from '../src/deliveryRecoveryPersistence.ts';
import type { NotificationOutboxFamily } from '../../../../shared/notificationOutbox.ts';
import { LEGACY_NOTIFICATION_FIELDS } from '../../../../scripts/shared/frozenCommerceMetadata.ts';
import { notificationOutboxWriteStatement } from '../src/notificationOutboxRepository.ts';
import { createNotificationEmailJobV1 } from '../../../../shared/notificationEmailJob.ts';
import { packStatusOutboxInsertStatement } from '../src/packStatusOutboxRepository.ts';
import { idleCommerceJobs } from '../src/scheduledCommerce.ts';
import { STRIPE_FULFILLMENT_REQUEUE_AFTER_MS } from '../src/stripeCheckoutReconciliation.ts';
import assert from 'node:assert/strict';
import { copyFileSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import test from 'node:test';
import { createTestHarness } from 'wrangler';
import { STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE } from '../../../../shared/fulfillmentSources.ts';
import { LITTLE_SWAG_BOXES_DROP_ID } from '../../../../shared/fulfillmentDuplicates.ts';
import { MAX_FULFILLMENT_ORDER_DROPS } from '../../../../shared/fulfillmentOrdersPagination.ts';
import {
  type FulfillmentOrdersQueryArgs,
  fulfillmentFigureInputsQuery,
  fulfillmentOrdersQuery,
  manualReviewCheckoutsQuery,
  shipmentHistoryPageQuery,
  shipmentPresenceQuery,
  staleStripeFulfillmentsQuery,
  stripeChargebackLinkedSessionsQuery,
  stripeChargebackMatchedDocumentsQuery,
} from '../src/commerceQueries.ts';
import { manualReviewDocumentCursor } from '../../../../shared/fulfillmentManualReviewPagination.ts';
import {
  CommerceRepositoryError,
  CommerceWriteConflict,
  D1CommerceRepository,
  commerceKeys,
  type CommerceDocumentData,
  type CommerceDocumentKey,
  type CommerceTimestamp,
} from '../src/commerceRepository.ts';
import { loadStripeChargebackSessionIds, recordStripeChargeback } from '../src/stripeChargebackStore.ts';
import { stripeCheckoutStateFromDocument, stripeCheckoutStateMetadata } from '../../../../shared/stripeCheckoutState.ts';
import { stripeCheckoutStateWriteStatement } from '../src/stripeCheckoutStateStore.ts';
import { parseReceiptClaimFailureOutboxRow } from '../../../../shared/receiptClaimFailureOutbox.ts';
import { buildEthereum111kResetBatch, buildEthereum111kResetPlan, readEthereum111kSnapshot,
  type Ethereum111kQueryBatch } from '../../../../scripts/shared/ethereum111kMaintenance.ts';

function batchDocuments(db: D1Database, statements: Array<D1PreparedStatement | D1PreparedStatement[]>): Promise<D1Result[]> {
  return db.batch(statements.flat());
}

function insertDocument(
  db: D1Database,
  key: CommerceDocumentKey,
  data: CommerceDocumentData,
  processedAt: CommerceTimestamp | null = null,
): D1PreparedStatement[] {
  const metadata = key.kind === 'stripe_checkout' ? stripeCheckoutStateMetadata(data) : { ...data };
  if (key.kind === 'delivery_order') delete metadata.receiptRecovery;
  const statement = db.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json,
    version, create_time, update_time, processed_at_seconds, processed_at_nanos
  ) VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).bind(
    key.path,
    key.kind,
    key.dropId,
    key.documentId,
    JSON.stringify(Object.fromEntries(Object.entries(metadata).filter(([name]) => !LEGACY_NOTIFICATION_FIELDS.includes(name as typeof LEGACY_NOTIFICATION_FIELDS[number])))),
    '2026-01-01T00:00:00.000Z',
    '2026-01-01T00:00:00.000Z',
    processedAt?.seconds ?? null,
    processedAt?.nanos ?? null,
  );
  if (key.kind === 'delivery_order') {
    const guardId = crypto.randomUUID();
    const state = createDeliveryRecoveryRecord({ parentPath: key.path, nowMs: 0, generation: crypto.randomUUID(),
      receiptRecoveryJson: Object.hasOwn(data, 'receiptRecovery') ? JSON.stringify(data.receiptRecovery) : null });
    return [
      db.prepare(`INSERT INTO commerce_commit_guards
        (guard_id, expectations_json, created_at_ms, delivery_recovery_paths_json, delivery_recovery_expectations_json)
        VALUES (?, '[]', 0, ?, ?)`).bind(guardId, JSON.stringify([key.path]), JSON.stringify([{ parentPath: key.path, generation: null, revision: -1 }])),
      statement, deliveryRecoveryWriteStatement(db, state, true),
      db.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').bind(guardId),
    ];
  }
  if (key.kind !== 'stripe_checkout') return [statement];
  const guardId = crypto.randomUUID();
  return [
    db.prepare(`INSERT INTO commerce_commit_guards
      (guard_id, expectations_json, expected_documents_revision, created_at_ms, stripe_checkout_paths_json)
      VALUES (?, '[]', NULL, 0, ?)`).bind(guardId, JSON.stringify([key.path])),
    statement,
    stripeCheckoutStateWriteStatement(db, stripeCheckoutStateFromDocument(key.path, { status: 'created', ...data }, 1)),
    db.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').bind(guardId),
  ];
}

type LoadDocument = {
  key: CommerceDocumentKey; data: CommerceDocumentData; seconds?: number | null;
};

// The query-plan fixtures use one real commit guard per page, including all companion rows.
function insertLoadPage(db: D1Database, documents: LoadDocument[]) {
  const deliveries: string[] = [];
  const checkouts: string[] = [];
  const rows = documents.map(({ key, data, seconds }) => {
    assert.ok(key.kind === 'delivery_order' || key.kind === 'stripe_checkout');
    const checkout = key.kind === 'stripe_checkout';
    (checkout ? checkouts : deliveries).push(key.path);
    return { path: key.path, kind: key.kind, drop: key.dropId, id: key.documentId, seconds,
      metadata: JSON.stringify(checkout ? stripeCheckoutStateMetadata(data) : data),
      status: checkout ? stripeCheckoutStateFromDocument(key.path, { status: 'created', ...data }, 1).status : undefined,
      generation: checkout ? undefined : crypto.randomUUID() };
  });
  const guard = crypto.randomUUID();
  const json = JSON.stringify(rows);
  const statements = [
    db.prepare(`INSERT INTO commerce_commit_guards (guard_id, expectations_json, created_at_ms,
        delivery_recovery_paths_json, delivery_recovery_expectations_json, stripe_checkout_paths_json)
      VALUES (?, '[]', 0, ?, ?, ?)`).bind(guard, JSON.stringify(deliveries),
        JSON.stringify(deliveries.map(parentPath => ({ parentPath, generation: null, revision: -1 }))), JSON.stringify(checkouts)),
    db.prepare(`INSERT INTO commerce_documents (document_path, document_kind, drop_id, document_id,
        document_json, version, create_time, update_time, processed_at_seconds, processed_at_nanos)
      SELECT value->>'$.path', value->>'$.kind', value->>'$.drop', value->>'$.id', value->>'$.metadata',
        1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z', value->>'$.seconds',
        CASE WHEN value->>'$.seconds' IS NOT NULL THEN 0 END FROM json_each(?)`).bind(json),
  ];
  if (deliveries.length) statements.push(db.prepare(`INSERT INTO commerce_delivery_recovery
      (parent_path, generation, revision, created_at_ms, updated_at_ms, prepared_delay_ms)
    SELECT value->>'$.path', value->>'$.generation', 1, 0, 0, ? FROM json_each(?) WHERE value->>'$.kind' = 'delivery_order'`)
    .bind(nextPreparedDeliveryRecoveryDelayMs(0), json));
  if (checkouts.length) statements.push(db.prepare(`INSERT INTO commerce_stripe_checkout_state (document_path, document_version, status)
    SELECT value->>'$.path', 1, value->>'$.status' FROM json_each(?) WHERE value->>'$.kind' = 'stripe_checkout'`).bind(json));
  statements.push(db.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').bind(guard));
  return statements;
}

function insertOutbox(
  db: D1Database,
  key: CommerceDocumentKey,
  dueAtMs: number,
  family: NotificationOutboxFamily = 'ready',
  outcome: 'fulfilled' | 'manual_review' = 'fulfilled',
) {
  return notificationOutboxWriteStatement(db, {
    parentPath: key.path, dropId: key.dropId!, family, generation: crypto.randomUUID(), revision: 1,
    outcome: family === 'stripe_terminal' ? outcome : null, state: 'pending',
    entries: [{ kind: family === 'stripe_terminal' && outcome === 'manual_review' ? 'stripe_checkout_manual_review' : 'buyer_order_received',
      jobId: crypto.randomUUID(),
      idempotencyKey: `${key.dropId}:${key.documentId}:${outcome === 'manual_review' ? 'stripe_manual_review' : 'order_received'}`, state: 'pending' }],
    attemptCount: 0, nextAttemptAtMs: dueAtMs, claimId: null, claimExpiresAtMs: null,
    retryUntilMs: 21_600_000, createdAtMs: 0, updatedAtMs: 0, lastErrorCode: null,
  });
}

test('document-path migration backfills a populated Commerce D1 in the real runtime', async (context) => {
  const migrationDirectory = mkdtempSync(join(tmpdir(), 'mons-commerce-d1-migrations-'));
  context.after(() => rmSync(migrationDirectory, { force: true, recursive: true }));
  const migrationNames = [
    '0001_current_schema.sql',
    '0002_authority_control_lease.sql',
    '0003_wipe_readiness_guard.sql',
    '0004_ready_notification_owner_indexes.sql',
    '0005_delivery_owner_query_revisions.sql',
  ];
  for (const migrationName of migrationNames) {
    copyFileSync(
      resolve('cloud/workers/api/commerce-migrations', migrationName),
      join(migrationDirectory, migrationName),
    );
  }

  const productionConfig = await readApiHarnessConfig();
  const runtimeConfig = {
    ...productionConfig,
    main: resolve('cloud/workers/api/src/index.ts'),
    routes: undefined,
    d1_databases: productionConfig.d1_databases.map(database => ({
      ...database,
      migrations_dir: database.binding === 'COMMERCE_DB'
        ? migrationDirectory
        : database.migrations_dir,
    })),
  };
  delete runtimeConfig.secrets;
  delete runtimeConfig.services;
  const server = createTestHarness({
    root: resolve('.'),
    workers: [{ config: runtimeConfig }],
  });
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const env = await worker.getEnv();
    const key = commerceKeys.claimCode('BACKFILL');
    await batchDocuments(env.COMMERCE_DB, [
      insertDocument(env.COMMERCE_DB, key, { status: 'unused' }),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET documents_revision = documents_revision + 1, updated_at_ms = updated_at_ms + 1
        WHERE singleton = 1`),
    ]);
    await batchDocuments(env.COMMERCE_DB, [
      env.COMMERCE_DB.prepare(`INSERT INTO commerce_authority_control_lease (
        singleton, lease_token, acquired_at_ms, expires_at_ms
      ) VALUES (
        1, '00000000-0000-4000-8000-000000000406',
        CAST(strftime('%s', 'now') AS INTEGER) * 1000,
        CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000
      )`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET authority_state = 'paused', revision = revision + 1, paused_at_ms = NULL,
          updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE singleton = 1 AND authority_state = 'd1'`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET paused_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE singleton = 1 AND authority_state = 'paused' AND paused_at_ms IS NULL`),
      env.COMMERCE_DB.prepare(`DELETE FROM commerce_authority_control_lease
        WHERE singleton = 1 AND lease_token = '00000000-0000-4000-8000-000000000406'`),
    ]);

    copyFileSync(
      resolve('cloud/workers/api/commerce-migrations/0006_document_path_revisions.sql'),
      join(migrationDirectory, '0006_document_path_revisions.sql'),
    );
    await worker.applyD1Migrations('COMMERCE_DB');

    const pathRevisions = await env.COMMERCE_DB.prepare(`SELECT document_path, revision
      FROM commerce_document_path_revisions ORDER BY document_path`)
      .all<{ document_path: string; revision: number }>();
    assert.deepEqual(pathRevisions.results, [{ document_path: key.path, revision: 1 }]);
    const authority = await env.COMMERCE_DB.prepare(`SELECT
      authority_state, revision, documents_revision, paused_at_ms
      FROM commerce_authority_control WHERE singleton = 1`).first<Record<string, unknown>>();
    assert.equal(authority?.authority_state, 'paused');
    assert.equal(authority?.revision, 2);
    assert.equal(authority?.documents_revision, 1);
    assert.equal(Number.isSafeInteger(authority?.paused_at_ms), true);
    assert.deepEqual(
      (await env.COMMERCE_DB.prepare('SELECT name FROM d1_migrations ORDER BY id').all<{ name: string }>())
        .results.map((row) => row.name),
      [...migrationNames, '0006_document_path_revisions.sql'],
    );
  } finally {
    await server.close();
  }
});

test('registered delivery configuration migration requires the old scope reset in the real D1 runtime', async context => {
  const migrationDirectory = mkdtempSync(join(tmpdir(), 'mons-delivery-config-migrations-'));
  context.after(() => rmSync(migrationDirectory, { force: true, recursive: true }));
  const migrationsRoot = resolve('cloud/workers/api/commerce-migrations');
  for (const name of readdirSync(migrationsRoot).filter(name => name.endsWith('.sql') && name < '0047_')) {
    copyFileSync(join(migrationsRoot, name), join(migrationDirectory, name));
  }
  const productionConfig = await readApiHarnessConfig();
  const runtimeConfig = {
    ...productionConfig, main: resolve('cloud/workers/api/src/index.ts'), routes: undefined,
    d1_databases: productionConfig.d1_databases.map(database => ({
      ...database, migrations_dir: database.binding === 'COMMERCE_DB'
        ? migrationDirectory : database.migrations_dir,
    })),
  };
  delete runtimeConfig.secrets;
  delete runtimeConfig.services;
  const server = createTestHarness({ root: resolve('.'), workers: [{ config: runtimeConfig }] });
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const env = await worker.getEnv();
    const db = env.COMMERCE_DB;
    await db.batch([
      db.prepare(`INSERT INTO commerce_authority_control_lease (singleton, lease_token, acquired_at_ms, expires_at_ms)
        VALUES (1, ?, CAST(strftime('%s','now') AS INTEGER) * 1000,
          CAST(strftime('%s','now') AS INTEGER) * 1000 + 60000)`).bind(crypto.randomUUID()),
      db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = CAST(strftime('%s','now') AS INTEGER) * 1000,
        updated_at_ms = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE singleton = 1`),
      ...['commerce_notification_outbox_control', 'commerce_stripe_checkout_state_control',
        'commerce_pack_status_outbox_control', 'commerce_delivery_recovery_control'].flatMap(table => [
        db.prepare(`UPDATE ${table} SET preparation_state = 'preparing', source_documents_revision = 0 WHERE singleton = 1`),
        db.prepare(`UPDATE ${table} SET preparation_state = 'ready', prepared_at_ms = 0 WHERE singleton = 1`),
        db.prepare(`UPDATE ${table} SET storage_mode = 'table' WHERE singleton = 1`),
      ]),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = CAST(strftime('%s','now') AS INTEGER) * 1000 WHERE singleton = 1`),
      db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1'),
    ]);
    const oldContract = `0x${'1'.repeat(40)}`;
    const newContract = `0x${'2'.repeat(40)}`;
    await db.prepare(`UPDATE ethereum_111k_control SET paused = 0, paused_at_ms = NULL, chain_id = 31337,
      contract_address = ?, revision = revision + 1 WHERE singleton = 1`).bind(oldContract).run();
    const oldInsert = `INSERT INTO ethereum_delivery_quotes
      (chain_id, contract_address, order_id, request_id, wallet, address_id, address_json, token_ids_json,
       items_json, fee_wei, deadline, status, created_at_ms, updated_at_ms)
      VALUES (31337, ?, 1, 'old-order', 'wallet', 'address', '{}', '["7"]', '[]', '100', 1000, 'prepared', 1, 1)`;
    await db.prepare(oldInsert).bind(oldContract).run();
    const migrationName = '0047_ethereum_delivery_routing.sql';
    copyFileSync(join(migrationsRoot, migrationName), join(migrationDirectory, migrationName));
    await assert.rejects(worker.applyD1Migrations('COMMERCE_DB'));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM ethereum_delivery_quotes').first<{ n: number }>())!.n, 1);
    assert.equal(await db.prepare("SELECT name FROM pragma_table_info('ethereum_delivery_quotes') WHERE name = 'config_id'").first(), null);
    assert.equal(await db.prepare('SELECT name FROM d1_migrations WHERE name = ?').bind(migrationName).first(), null);
    await db.prepare(`UPDATE ethereum_111k_control SET paused = 1,
      paused_at_ms = CAST(strftime('%s','now') AS INTEGER) * 1000 - 70000,
      revision = revision + 1 WHERE singleton = 1`).run();
    const queryBatch: Ethereum111kQueryBatch = async queries => {
      const entries = Object.entries(queries);
      const results = await db.batch<Record<string, unknown>>(entries.map(([, sql]) => db.prepare(sql)));
      return Object.fromEntries(entries.map(([name], index) => [name, results[index].results]));
    };
    const scope = { chainId: 31337, contractAddress: oldContract };
    const snapshot = await readEthereum111kSnapshot(queryBatch, scope);
    const plan = buildEthereum111kResetPlan(snapshot, scope, snapshot.control.revision, crypto.randomUUID());
    await queryBatch(buildEthereum111kResetBatch(plan));
    assert.equal((await db.prepare('SELECT COUNT(*) AS n FROM ethereum_delivery_quotes').first<{ n: number }>())!.n, 0);
    assert.equal((await db.prepare('SELECT paused FROM ethereum_111k_control').first<{ paused: number }>())!.paused, 1);
    await worker.applyD1Migrations('COMMERCE_DB');
    assert.deepEqual(await db.prepare("SELECT type, [notnull], dflt_value FROM pragma_table_info('ethereum_delivery_quotes') WHERE name = 'config_id'").first(),
      { type: 'INTEGER', notnull: 1, dflt_value: null });
    await db.prepare(`UPDATE ethereum_111k_control SET paused = 0, paused_at_ms = NULL, contract_address = ?,
      revision = revision + 1 WHERE singleton = 1`).bind(newContract).run();
    await assert.rejects(db.prepare(oldInsert).bind(oldContract).run());
    await assert.rejects(db.prepare(oldInsert).bind(newContract).run(), /NOT NULL/);
    await db.prepare(`INSERT INTO ethereum_delivery_quotes
      (chain_id, contract_address, order_id, request_id, wallet, address_id, address_json, token_ids_json,
       items_json, fee_wei, deadline, status, created_at_ms, updated_at_ms, config_id)
      VALUES (31337, ?, 2, 'new-order', 'wallet', 'address', '{}', '["7"]', '[]', '100', 1000, 'prepared', 1, 1, 1)`)
      .bind(newContract).run();
    await assert.rejects(db.prepare('UPDATE ethereum_delivery_quotes SET config_id = 2').run(), /configuration is immutable/);
    assert.equal((await db.prepare('SELECT config_id FROM ethereum_delivery_quotes').first<{ config_id: number }>())!.config_id, 1);
  } finally { await server.close(); }
});

test('commerce repository reads and transaction guards run through the real D1 runtime', async (context) => {
  const productionConfig = await readApiHarnessConfig();
  const runtimeConfig = {
    ...productionConfig,
    main: resolve('cloud/workers/api/src/index.ts'),
    routes: undefined,
  };
  delete runtimeConfig.secrets;
  delete runtimeConfig.services;
  const server = createTestHarness({
    root: resolve('.'),
    workers: [{ config: runtimeConfig }],
  });
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const env = await worker.getEnv();
    const migrations = await env.COMMERCE_DB.prepare(
      'SELECT name FROM d1_migrations ORDER BY name',
    ).all<{ name: string }>();
    assert.deepEqual(migrations.results.map((row) => row.name), [
      '0001_current_schema.sql',
      '0002_authority_control_lease.sql',
      '0003_wipe_readiness_guard.sql',
      '0004_ready_notification_owner_indexes.sql',
      '0005_delivery_owner_query_revisions.sql',
      '0006_document_path_revisions.sql',
      '0007_stripe_terminal_notifications.sql',
      '0008_admin_irl_redeem_workflow_operation.sql',
      '0009_ready_notification_due_index.sql',
      '0010_dude_inventory.sql',
      '0011_stripe_order_disputes.sql',
      '0012_stripe_identity_lookup_indexes.sql',
      '0013_notification_outbox.sql',
      '0014_drop_legacy_notification_indexes.sql',
      '0015_manual_review_pagination.sql',
      '0016_shipment_history_pagination.sql',
      '0017_receipt_claim_workflow.sql',
      '0018_preorders.sql',
      '0019_preorder_buyer_index.sql',
      '0020_preorder_expiry_index.sql',
      '0021_preorder_ethereum_ownership.sql',
      '0022_preorder_confirmation.sql',
      '0023_preorder_card_range.sql',
      '0024_preorder_card_range_1400.sql',
      '0025_preorder_scoped_expiry.sql',
      '0026_stripe_checkout_state.sql',
      '0027_preorder_expiry_claim_release.sql',
      '0028_preorder_card_range_1413.sql',
      '0029_pack_status_outbox.sql',
      '0030_delivery_recovery.sql',
      '0031_preorder_card_range_1419.sql',
      '0032_preorder_catalog.sql',
      '0033_delivery_recovery_metadata_cleanup.sql',
      '0034_drop_obsolete_commerce_indexes.sql',
      '0035_preorder_catalog.sql',
      '0036_scoped_inventory_initialization.sql',
      '0037_ethereum_111k.sql',
      '0038_ethereum_reconciliation.sql',
      '0039_ethereum_reconciliation_indexes.sql',
      '0040_ethereum_reconciliation_resume.sql',
      '0041_ethereum_111k_control.sql',
      '0042_receipt_claim_failure_outbox.sql',
      '0043_ethereum_checkout.sql',
      '0044_ethereum_checkout_attempt_order_index.sql',
      '0045_preorder_asset_lookup.sql',
      '0046_frozen_commerce_metadata_cleanup.sql',
      '0047_ethereum_delivery_routing.sql',
      '0048_ethereum_retirement_fence.sql',
      '0049_dmx_redemptions.sql',
      '0050_dmx_redemption_delivery_lookup.sql',
      '0051_dmx_redemption_state_lookup.sql',
      '0052_commerce_migration_audit.sql',
      '0053_ethereum_checkout_reconciliation.sql',
      '0054_commerce_document_partial_indexes.sql',
      '0055_inventory_sampling.sql',
      '0056_ethereum_checkout_expiry_and_claims.sql',
      '0057_shipped_notification_tracking.sql',
      '0058_shipped_notification_cancellation.sql',
      '0059_fulfillment_visibility.sql',
    ]);
    assert.deepEqual(
      await env.COMMERCE_DB.prepare(`SELECT authority_state, revision, documents_revision, paused_at_ms
        FROM commerce_authority_control WHERE singleton = 1`).first(),
      {
        authority_state: 'paused',
        revision: 2,
        documents_revision: 0,
        paused_at_ms: null,
      },
    );
    await env.COMMERCE_DB.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (
      1, '00000000-0000-4000-8000-000000000206',
      CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000
    )`).run();
    await assert.rejects(env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
      SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1 AND authority_state = 'paused'`).run());
    await batchDocuments(env.COMMERCE_DB, [
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET paused_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
          updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE singleton = 1 AND authority_state = 'paused' AND paused_at_ms IS NULL`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_notification_outbox_control SET preparation_state = 'preparing' WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_notification_outbox_control SET preparation_state = 'ready',
        source_documents_revision = 0, prepared_at_ms = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_notification_outbox_control SET storage_mode = 'table' WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_stripe_checkout_state_control SET preparation_state = 'preparing',
        source_documents_revision = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_stripe_checkout_state_control SET preparation_state = 'ready',
        source_documents_revision = 0, prepared_at_ms = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_stripe_checkout_state_control SET storage_mode = 'table' WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_pack_status_outbox_control SET preparation_state = 'preparing',
        source_documents_revision = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_pack_status_outbox_control SET preparation_state = 'ready',
        prepared_at_ms = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_pack_status_outbox_control SET storage_mode = 'table' WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_delivery_recovery_control SET preparation_state = 'preparing', source_documents_revision = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_delivery_recovery_control SET preparation_state = 'ready', prepared_at_ms = 0 WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_delivery_recovery_control SET storage_mode = 'table' WHERE singleton = 1`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
          updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
        WHERE singleton = 1 AND authority_state = 'paused'`),
      env.COMMERCE_DB.prepare(`DELETE FROM commerce_authority_control_lease
        WHERE singleton = 1 AND lease_token = '00000000-0000-4000-8000-000000000206'`),
    ]);

    const shipmentOwner = 'anonymous:shipment-runtime';
    const claimKey = commerceKeys.claimCode('RUNTIME');
    const deliveryKey = commerceKeys.deliveryOrder('runtime', '1');
    const validOwnerA = '11111111111111111111111111111111';
    const validOwnerB = 'So11111111111111111111111111111111111111112';
    const checkoutKey = commerceKeys.stripeCheckout('runtime', 'cs_runtime');
    const workflowKey = commerceKeys.adminIrlRedeemRequest('runtime', 'workflow');
    const workflowOperationId = `airf-v1-${'a'.repeat(64)}`;
    const duplicateWorkflowOperationId = `airf-v1-${'b'.repeat(64)}`;
    const missingWorkflowOperationId = `airf-v1-${'c'.repeat(64)}`;
    await batchDocuments(env.COMMERCE_DB, [
      ...['1', '2', '3'].map((id) => insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('shipment-runtime', id), {
        owner: shipmentOwner, status: 'ready_to_ship', createdAt: Number(id),
        ...(id === '1' ? { processedAt: 0, processingAt: 999 } : {}),
        items: [], stripeCheckoutSessionId: `cs_shipment_${id}`, privateAddress: 'hidden',
      })),
      insertDocument(env.COMMERCE_DB, claimKey, { status: 'unused' }),
      insertDocument(env.COMMERCE_DB, deliveryKey, {
        buyerOrderReceivedEmailState: 'pending',
        owner: 'runtime-owner',
        shipperReadyToShipEmailState: 'queued',
        status: 'ready_to_ship',
        unrelatedPayload: 'x'.repeat(64 * 1024),
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'owner-a'), {
        owner: validOwnerA,
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'owner-b'), {
        owner: validOwnerB,
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'owner-duplicate'), {
        owner: validOwnerA,
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'owner-invalid-base58'), {
        owner: '0'.repeat(32),
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'owner-invalid-character'), {
        owner: `${'1'.repeat(31)}-`,
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'owner-invalid-bytes'), {
        owner: '2'.repeat(32),
      }),
      ...[10, 11].map((expiry) => insertDocument(
        env.COMMERCE_DB,
        commerceKeys.deliveryOrder('runtime', `notification-${expiry}`),
        {
          buyerOrderReceivedEmailState: 'pending',
          shipperReadyToShipEmailState: 'pending',
          status: 'ready_to_ship',
          deliveryId: expiry === 10 ? null : String(expiry),
          dropId: 'runtime',
          readyToShipNotificationPublishClaimId: 'claim',
          readyToShipNotificationPublishClaimExpiresAtMs: expiry,
        },
      )),
      insertDocument(env.COMMERCE_DB, checkoutKey, {
        fulfillmentProcessor: 'cloudflare_queue_v1',
        lastStripeWebhookEventId: 'evt_runtime',
        status: 'fulfillment_pending',
        updatedAt: 10,
        stripeSessionSummary: { privatePayload: 'x'.repeat(64 * 1024) },
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.stripeCheckout('runtime', 'cs_terminal'), {
        status: 'fulfilled',
        unrelatedPayload: 'x'.repeat(64 * 1024),
        stripeTerminalNotificationState: 'pending',
        stripeTerminalNotificationNextAttemptAtMs: 10,
      }),
      insertDocument(env.COMMERCE_DB, workflowKey, {
        status: 'processing',
        workflowFinalizeV1: { version: 1, operationId: workflowOperationId },
      }),
      ...['workflow-duplicate-one', 'workflow-duplicate-two'].map((requestId) => insertDocument(
        env.COMMERCE_DB,
        commerceKeys.adminIrlRedeemRequest('runtime', requestId),
        {
          status: 'processing',
          workflowFinalizeV1: { version: 1, operationId: duplicateWorkflowOperationId },
        },
      )),
      ...['1', '2', '3'].map((id) => insertDocument(
        env.COMMERCE_DB,
        commerceKeys.deliveryOrder('named-reads', id),
        { owner: 'named-owner', status: 'ready_to_ship' },
        { seconds: 100, nanos: id === '1' ? 1 : 2 },
      )),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('named-reads', 'null'), {
        owner: 'named-owner', status: 'ready_to_ship',
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('named-reads', '4'), {
        owner: 'named-owner', status: 'processing',
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('named-reads', 'prepared'), {
        owner: 'named-owner', status: 'prepared',
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.stripeCheckout('named-reads', 'manual'), {
        manualRefundReviewRequired: true, status: 'fulfillment_failed', failedAt: 100,
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.stripeCheckout('named-reads', 'manual-older'), {
        manualRefundReviewRequired: true, status: 'fulfillment_failed', createdAt: 1,
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.stripeCheckout('named-reads', 'not-manual'), {
        manualRefundReviewRequired: false,
      }),
      ...['a', 'b', 'c'].map((dropId) => insertDocument(
        env.COMMERCE_DB,
        commerceKeys.boxAssignment(dropId, 'legacy'),
        { irlClaimCode: 'RUNTIME-LEGACY' },
      )),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET documents_revision = documents_revision + 1,
          updated_at_ms = updated_at_ms + 1
        WHERE singleton = 1`),
    ]);
    await batchDocuments(env.COMMERCE_DB, [
      packStatusOutboxInsertStatement(env.COMMERCE_DB, {
        parentPath: deliveryKey.path, dropId: deliveryKey.dropId!, generation: crypto.randomUUID(),
        state: 'pending', revision: 1, failureCount: 0, nextAttemptAtMs: 10,
        completedAtMs: null, failedAtMs: null, lastErrorCode: null, createdAtMs: 0, updatedAtMs: 0,
      }),
      insertOutbox(env.COMMERCE_DB, deliveryKey, 0),
      ...[10, 11].map((expiry) => insertOutbox(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', `notification-${expiry}`), expiry)),
      insertOutbox(env.COMMERCE_DB, commerceKeys.stripeCheckout('runtime', 'cs_terminal'), 10, 'stripe_terminal'),
    ]);
    await context.test('the scheduler checks notification and Stripe cutoffs in native D1', async t => {
      const idleAt = (time: number) => idleCommerceJobs(env.COMMERCE_DB, t.signal, time);
      assert.deepEqual(await idleAt(9), new Set(['stripe', 'stripeNotifications', 'shippedNotifications', 'packStatus']));
      assert.deepEqual(await idleAt(10), new Set(['stripe', 'shippedNotifications', 'packStatus']));
      assert.deepEqual(await idleAt(10 + STRIPE_FULFILLMENT_REQUEUE_AFTER_MS), new Set(['shippedNotifications', 'packStatus']));
    });
    const commerceBeforeChargeback = (await env.COMMERCE_DB.prepare(`SELECT document_path,
      document_json, version, update_time FROM commerce_documents ORDER BY document_path`).all()).results;
    const authorityBeforeChargeback = await env.COMMERCE_DB.prepare(
      'SELECT * FROM commerce_authority_control WHERE singleton = 1',
    ).first();
    const chargeback = {
      livemode: true,
      sessionId: 'cs_live_runtime',
      disputeId: 'du_runtime',
      dropId: 'runtime',
      chargeId: 'ch_runtime',
      paymentIntentId: 'pi_runtime',
      disputeCreatedAt: 100,
      recordedAtMs: 200,
    };
    assert.equal(await recordStripeChargeback(env.COMMERCE_DB, chargeback, false), 'unwritten');
    assert.equal(await recordStripeChargeback(env.COMMERCE_DB, chargeback), 'inserted');
    assert.equal(await recordStripeChargeback(env.COMMERCE_DB, { ...chargeback, recordedAtMs: 300 }), 'existing');
    assert.deepEqual(await loadStripeChargebackSessionIds(env.COMMERCE_DB, 'runtime', ['cs_live_runtime']),
      new Set(['cs_live_runtime']));
    assert.deepEqual(await loadStripeChargebackSessionIds(env.COMMERCE_DB, 'other', ['cs_live_runtime']), new Set());
    assert.equal((await env.COMMERCE_DB.prepare('SELECT recorded_at_ms FROM stripe_order_disputes').first())?.recorded_at_ms, 200);
    assert.deepEqual((await env.COMMERCE_DB.prepare(`SELECT document_path,
      document_json, version, update_time FROM commerce_documents ORDER BY document_path`).all()).results, commerceBeforeChargeback);
    assert.deepEqual(await env.COMMERCE_DB.prepare('SELECT * FROM commerce_authority_control WHERE singleton = 1').first(),
      authorityBeforeChargeback);
    const repository = new D1CommerceRepository(env.COMMERCE_DB);
    const shipmentPage = await repository.queryShipmentHistoryPage({ owner: shipmentOwner, limit: 2 });
    assert.deepEqual(shipmentPage.orders.map((order) => order.deliveryId), [3, 2]);
    assert.ok(shipmentPage.nextCursor);
    const shipmentTail = await repository.queryShipmentHistoryPage({ owner: shipmentOwner, limit: 2, startAfter: shipmentPage.nextCursor });
    assert.deepEqual(shipmentTail.orders.map((order) => order.deliveryId), [1]);
    assert.equal(shipmentTail.nextCursor, null);
    assert.deepEqual(await repository.queryShipmentHistoryPage({ owner: shipmentOwner, dropId: 'shipment-runtime', limit: 2 }), shipmentPage);
    assert.deepEqual(await repository.queryShipmentHistoryPage({ owner: shipmentOwner, dropId: 'other', limit: 2 }), { orders: [], nextCursor: null });
    assert.deepEqual(await repository.queryShipmentPresence({ owner: shipmentOwner,
      stripeSessionIds: ['cs_shipment_1'], deliveries: [{ dropId: 'shipment-runtime', deliveryId: 1 }],
    }), { stripeSessionIds: ['cs_shipment_1'], deliveries: [{ dropId: 'shipment-runtime', deliveryId: 1 }] });
    for (const query of [
      shipmentHistoryPageQuery({ owner: shipmentOwner, limit: 2, startAfter: shipmentPage.nextCursor }),
      shipmentHistoryPageQuery({ owner: shipmentOwner, dropId: 'shipment-runtime', allowPaused: true, limit: 2 }),
      shipmentHistoryPageQuery({ owner: shipmentOwner, dropId: 'shipment-runtime', allowPaused: true, limit: 2, startAfter: shipmentPage.nextCursor }),
      shipmentPresenceQuery({ owner: shipmentOwner, stripeSessionIds: ['cs_shipment_1'] }),
    ]) {
      const plan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).bind(...query.bindings).all<{ detail: string }>();
      assert.ok(plan.results.some((row) => row.detail.includes('commerce_delivery_orders_shipment_')));
      assert.ok(plan.results.every((row) => !row.detail.includes('USE TEMP B-TREE')));
    }
    assert.deepEqual((await repository.get(claimKey))?.data, { status: 'unused' });
    assert.equal(await repository.get(commerceKeys.claimCode('MISSING')), null);
    const namedShipmentPage = await repository.queryShipmentHistoryPage({ owner: 'named-owner', limit: 10 });
    assert.deepEqual(namedShipmentPage.orders.map((order) => [order.deliveryId, order.status]), [
      [4, 'processing'], [3, 'ready_to_ship'], [2, 'ready_to_ship'], [1, 'ready_to_ship'],
    ]);
    assert.equal(namedShipmentPage.nextCursor, null);
    assert.deepEqual(await repository.queryShipmentHistoryPage({ owner: 'missing', limit: 10 }), { orders: [], nextCursor: null });
    assert.deepEqual(
      (await repository.queryFulfillmentOrders({ dropId: 'named-reads', limit: 2 }))
        .map((record) => record.key.documentId),
      ['3', '2'],
    );
    const remainingFulfillment = await repository.queryFulfillmentOrders({
      dropId: 'named-reads',
      limit: 10,
      startAfter: {
        processedAt: { seconds: 100, nanos: 2 },
        documentPath: 'drops/named-reads/deliveryOrders/3',
      },
    });
    assert.deepEqual(remainingFulfillment.map((record) => record.key.documentId), ['2', '1', 'null']);
    assert.deepEqual(remainingFulfillment.map((record) => record.processedAt), [
      { seconds: 100, nanos: 2 }, { seconds: 100, nanos: 1 }, null,
    ]);
    assert.deepEqual(
      (await repository.queryManualReviewCheckouts({ dropId: 'named-reads', limit: 26 })).map((record) => record.key.documentId),
      ['manual', 'manual-older'],
    );
    const manualReviewFirstPage = await repository.queryManualReviewCheckouts({ dropId: 'named-reads', limit: 1 });
    const manualReviewCursor = manualReviewDocumentCursor('named-reads', manualReviewFirstPage[0]);
    assert.deepEqual((await repository.queryManualReviewCheckouts({
      dropId: 'named-reads', limit: 1, startAfter: manualReviewCursor,
    })).map((record) => record.key.documentId), ['manual-older']);
    const manualReviewQuery = manualReviewCheckoutsQuery({
      dropId: 'named-reads', limit: 2, startAfter: manualReviewCursor,
    });
    const manualReviewPlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${manualReviewQuery.sql}`)
      .bind(...manualReviewQuery.bindings).all<{ detail: string }>();
    assert.match(manualReviewPlan.results.map((row) => row.detail).join('\n'),
      /\(manual_review_sort_at_ms,manual_review_session_id,document_path\)<\(\?,\?,\?\)/);
    assert.ok(manualReviewPlan.results.every((row) => !row.detail.includes('USE TEMP B-TREE')));
    assert.deepEqual(await repository.queryManualReviewCheckouts({ dropId: 'missing', limit: 26 }), []);
    assert.deepEqual(
      (await repository.queryLegacyClaimAssignments({ code: 'RUNTIME-LEGACY' })).map((record) => record.key.path),
      ['drops/a/boxAssignments/legacy', 'drops/b/boxAssignments/legacy'],
    );
    assert.deepEqual(await repository.queryLegacyClaimAssignments({ code: 'MISSING' }), []);
    assert.deepEqual(await repository.queryDeliveryOrderOwners({ limit: 10 }), [
      validOwnerA,
      '2'.repeat(32),
      validOwnerB,
    ]);
    assert.deepEqual(await repository.queryDeliveryOrderOwners({
      startAfterOwner: validOwnerA,
      limit: 10,
    }), [
      '2'.repeat(32),
      validOwnerB,
    ]);
    assert.deepEqual(
      (await repository.queryPendingReadyNotifications({
        limit: 5,
        owner: 'runtime-owner',
      })).map((record) => record.key.documentId),
      ['1'],
    );
    assert.deepEqual(
      (await repository.packStatusOutbox.queryDue({
        dropId: 'runtime',
        dueAtMs: 10,
        limit: 5,
      })).map((record) => record.parentPath),
      [deliveryKey.path],
    );
    assert.deepEqual(
      (await repository.queryDueReadyNotifications({ dueAtMs: 0, limit: 8 }))
        .map((record) => record.key.documentId),
      ['1'],
    );
    assert.deepEqual(await repository.queryDueReadyNotifications({ dueAtMs: 10, limit: 8 }), [
      { key: deliveryKey, identityFields: {}, nextAttemptAtMs: 0 },
      { key: commerceKeys.deliveryOrder('runtime', 'notification-10'), identityFields: { deliveryId: null, dropId: 'runtime' }, nextAttemptAtMs: 10 },
    ]);
    const firstReadyPage = await repository.queryDueReadyNotifications({ dueAtMs: 10, limit: 1 });
    assert.deepEqual(await repository.queryDueReadyNotifications({ dueAtMs: 10, limit: 1,
      startAfter: { parentPath: firstReadyPage[0].key.path, family: 'ready', nextAttemptAtMs: firstReadyPage[0].nextAttemptAtMs },
    }), [{ key: commerceKeys.deliveryOrder('runtime', 'notification-10'),
      identityFields: { deliveryId: null, dropId: 'runtime' }, nextAttemptAtMs: 10 }]);
    assert.deepEqual(await repository.queryStaleStripeFulfillments(10), { candidates: [{
      checkoutPath: checkoutKey.path, dropId: 'runtime', sessionId: 'cs_runtime',
      updatedAtMs: 10,
      stripeEventId: 'evt_runtime', stripeEventType: 'checkout.session.completed',
    }], hasMore: false });
    const staleStripeQuery = staleStripeFulfillmentsQuery(10);
    const staleStripeRows = await env.COMMERCE_DB.prepare(staleStripeQuery.sql).bind(...staleStripeQuery.bindings)
      .all<{ document_json: string }>();
    assert.deepEqual(staleStripeRows.results.map((row) => JSON.parse(row.document_json)), [{
      fulfillmentProcessor: 'cloudflare_queue_v1', lastStripeWebhookEventId: 'evt_runtime', lastStripeWebhookEventType: null,
    }]);
    const staleStripePlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${staleStripeQuery.sql}`)
      .bind(...staleStripeQuery.bindings).all<{ detail: string }>();
    const staleStripePlanDetails = staleStripePlan.results.map((row) => row.detail).join('\n');
    assert.match(staleStripePlanDetails, /commerce_stripe_checkout_state_reconciliation_due/);
    assert.doesNotMatch(staleStripePlanDetails, /USE TEMP B-TREE/);
    assert.deepEqual(await repository.queryDueStripeTerminalNotifications(10), {
      candidates: [{ key: commerceKeys.stripeCheckout('runtime', 'cs_terminal'), nextAttemptAtMs: 10 }], hasMore: false,
    });
    assert.deepEqual(await repository.queryDueStripeTerminalNotifications(9), { candidates: [], hasMore: false });

    const ownerUnit = await repository.begin(Date.parse('2026-01-01T00:00:01.000Z'));
    assert.deepEqual(
      (await ownerUnit.queryDeliveryOrdersByOwner({ owner: 'runtime-owner', limit: 5 }))
        .map((record) => record.key.documentId),
      ['1'],
    );
    await ownerUnit.update(deliveryKey, { owner: 'runtime-wallet' });
    await ownerUnit.commit();
    assert.equal((await repository.get(deliveryKey))?.data.owner, 'runtime-wallet');
    const ownerRevisions = await env.COMMERCE_DB.prepare(`SELECT owner, revision
      FROM commerce_delivery_owner_revisions WHERE owner IN (?, ?) ORDER BY owner`)
      .bind('runtime-owner', 'runtime-wallet')
      .all<{ owner: string; revision: number }>();
    assert.deepEqual(ownerRevisions.results, [
      { owner: 'runtime-owner', revision: 2 },
      { owner: 'runtime-wallet', revision: 2 },
    ]);
    assert.equal(await env.COMMERCE_DB.prepare(`SELECT documents_revision
      FROM commerce_authority_control WHERE singleton = 1`).first<number>('documents_revision'), 2);

    const pagingCheckoutKey = commerceKeys.stripeCheckout('runtime', 'cs_paging');
    await batchDocuments(env.COMMERCE_DB, [insertDocument(env.COMMERCE_DB, pagingCheckoutKey, {
      fulfillmentProcessor: 'cloudflare_queue_v1', lastStripeWebhookEventId: 'evt_paging',
      status: 'fulfillment_pending', updatedAt: 10,
    })]);
    const firstStripePage = await repository.queryStaleStripeFulfillments(10, 1);
    assert.deepEqual(firstStripePage.candidates.map((value) => value.checkoutPath), [pagingCheckoutKey.path]);
    assert.equal(firstStripePage.hasMore, true);
    const secondStripePage = await repository.queryStaleStripeFulfillments(10, 1, firstStripePage.candidates[0]);
    assert.deepEqual(secondStripePage.candidates.map((value) => value.checkoutPath), [checkoutKey.path]);
    assert.equal(secondStripePage.hasMore, false);
    const nextStripeQuery = staleStripeFulfillmentsQuery(10, 1, firstStripePage.candidates[0]);
    const nextStripePlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${nextStripeQuery.sql}`)
      .bind(...nextStripeQuery.bindings).all<{ detail: string }>();
    const nextStripePlanDetails = nextStripePlan.results.map((row) => row.detail).join('\n');
    assert.match(nextStripePlanDetails, /commerce_stripe_checkout_state_reconciliation_due/);
    assert.doesNotMatch(nextStripePlanDetails, /USE TEMP B-TREE/);
    await repository.run(Date.parse('2026-01-01T00:00:00.001Z'), (unit) => unit.delete(pagingCheckoutKey, { mustExist: true }));

    const firstUnrelatedUnit = await repository.begin(Date.parse('2026-01-01T00:00:02.000Z'));
    const secondUnrelatedUnit = await repository.begin(Date.parse('2026-01-01T00:00:03.000Z'));
    await firstUnrelatedUnit.get(claimKey);
    await secondUnrelatedUnit.get(checkoutKey);
    await firstUnrelatedUnit.update(claimKey, { runtimeWriter: 'first' });
    await secondUnrelatedUnit.update(checkoutKey, { runtimeWriter: 'second' });
    await firstUnrelatedUnit.commit();
    await secondUnrelatedUnit.commit();
    assert.equal((await repository.get(claimKey))?.data.runtimeWriter, 'first');
    assert.equal((await repository.get(checkoutKey))?.data.runtimeWriter, 'second');

    const samePathKey = commerceKeys.claimCode('RUNTIME-CONFLICT');
    await repository.run(Date.parse('2026-01-01T00:00:04.000Z'), async (unit) => {
      await unit.create(samePathKey, { status: 'unused' });
    });
    const firstSamePathUnit = await repository.begin(Date.parse('2026-01-01T00:00:05.000Z'));
    const secondSamePathUnit = await repository.begin(Date.parse('2026-01-01T00:00:06.000Z'));
    await firstSamePathUnit.get(samePathKey);
    await secondSamePathUnit.get(samePathKey);
    await firstSamePathUnit.update(samePathKey, { status: 'used-by-first' });
    await secondSamePathUnit.update(samePathKey, { status: 'used-by-second' });
    await firstSamePathUnit.commit();
    await assert.rejects(
      secondSamePathUnit.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
    );
    assert.equal((await repository.get(samePathKey))?.data.status, 'used-by-first');

    const unrelatedReadOnlyUnit = await repository.begin(Date.parse('2026-01-01T00:00:07.000Z'));
    await unrelatedReadOnlyUnit.get(claimKey);
    await repository.run(Date.parse('2026-01-01T00:00:08.000Z'), async (unit) => {
      await unit.update(checkoutKey, { runtimeReadOnlyProbe: 'unrelated' });
    });
    await unrelatedReadOnlyUnit.commit();

    const staleReadOnlyUnit = await repository.begin(Date.parse('2026-01-01T00:00:09.000Z'));
    await staleReadOnlyUnit.get(claimKey);
    await repository.run(Date.parse('2026-01-01T00:00:10.000Z'), async (unit) => {
      await unit.update(claimKey, { runtimeReadOnlyProbe: 'same-path' });
    });
    await assert.rejects(
      staleReadOnlyUnit.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
    );

    const abaKey = commerceKeys.claimCode('RUNTIME-ABSENT-ABA');
    const staleAbsentUnit = await repository.begin(Date.parse('2026-01-01T00:00:11.000Z'));
    assert.equal(await staleAbsentUnit.get(abaKey), null);
    await repository.run(Date.parse('2026-01-01T00:00:12.000Z'), async (unit) => {
      await unit.create(abaKey, { value: 'temporary' });
    });
    await repository.run(Date.parse('2026-01-01T00:00:13.000Z'), async (unit) => {
      await unit.delete(abaKey, { mustExist: true });
    });
    await staleAbsentUnit.create(abaKey, { value: 'stale' });
    await assert.rejects(
      staleAbsentUnit.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
    );
    assert.equal(await repository.get(abaKey), null);
    assert.equal(
      await env.COMMERCE_DB.prepare(`SELECT revision
        FROM commerce_document_path_revisions WHERE document_path = ?`)
        .bind(abaKey.path)
        .first<number>('revision'),
      await env.COMMERCE_DB.prepare(`SELECT documents_revision
        FROM commerce_authority_control WHERE singleton = 1`)
        .first<number>('documents_revision'),
    );

    const bulkAbsentKey = commerceKeys.claimCode('RUNTIME-BULK-ABSENT-ABA');
    const bulkAbsentUnit = await repository.begin(Date.parse('2026-01-01T00:00:14.000Z'));
    assert.deepEqual(await bulkAbsentUnit.getMany([bulkAbsentKey, bulkAbsentKey]), [null, null]);
    await repository.run(Date.parse('2026-01-01T00:00:15.000Z'), async (unit) => {
      await unit.create(bulkAbsentKey, { value: 'temporary' });
    });
    await repository.run(Date.parse('2026-01-01T00:00:16.000Z'), async (unit) => {
      await unit.delete(bulkAbsentKey, { mustExist: true });
    });
    await bulkAbsentUnit.create(bulkAbsentKey, { value: 'stale' });
    await assert.rejects(
      bulkAbsentUnit.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
    );
    assert.equal(await repository.get(bulkAbsentKey), null);

    const bulkExistingKey = commerceKeys.claimCode('RUNTIME-BULK-EXISTING-ABA');
    await repository.run(Date.parse('2026-01-01T00:00:17.000Z'), async (unit) => {
      await unit.create(bulkExistingKey, { value: 'original' });
    });
    const bulkExistingUnit = await repository.begin(Date.parse('2026-01-01T00:00:18.000Z'));
    assert.deepEqual(
      (await bulkExistingUnit.getMany([bulkExistingKey])).map((record) => record?.data),
      [{ value: 'original' }],
    );
    await repository.run(Date.parse('2026-01-01T00:00:19.000Z'), async (unit) => {
      await unit.delete(bulkExistingKey, { mustExist: true });
    });
    await repository.run(Date.parse('2026-01-01T00:00:20.000Z'), async (unit) => {
      await unit.create(bulkExistingKey, { value: 'replacement' });
    });
    await assert.rejects(
      bulkExistingUnit.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
    );
    assert.deepEqual((await repository.get(bulkExistingKey))?.data, { value: 'replacement' });

    const bulkUnrelatedUnit = await repository.begin(Date.parse('2026-01-01T00:00:21.000Z'));
    await bulkUnrelatedUnit.getMany([bulkExistingKey, bulkAbsentKey]);
    await repository.run(Date.parse('2026-01-01T00:00:22.000Z'), async (unit) => {
      await unit.update(checkoutKey, { bulkReadProbe: 'unrelated' });
    });
    await bulkUnrelatedUnit.update(bulkExistingKey, { value: 'bulk-update' });
    await bulkUnrelatedUnit.commit();
    assert.deepEqual((await repository.get(bulkExistingKey))?.data, { value: 'bulk-update' });

    for (let offset = 0; offset < 128; offset += 32) {
      await batchDocuments(env.COMMERCE_DB, [
        ...Array.from({ length: 32 }, (_, index) => insertDocument(
          env.COMMERCE_DB,
          commerceKeys.deliveryOrder('runtime', `paused-${offset + index}`),
          {
            buyerOrderReceivedEmailState: 'pending',
            owner: 'paused-owner',
            shipperReadyToShipEmailState: 'queued',
            status: 'ready_to_ship',
            readyToShipNotificationPublishClaimId: 'future-claim',
            readyToShipNotificationPublishClaimExpiresAtMs: 1_000,
          },
        )),
        env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
          SET documents_revision = documents_revision + 1,
            updated_at_ms = updated_at_ms + 1
          WHERE singleton = 1`),
      ]);
    }
    for (let offset = 0; offset < 128; offset += 32) {
      await batchDocuments(env.COMMERCE_DB, Array.from({ length: 32 }, (_, index) =>
        insertOutbox(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', `paused-${offset + index}`), 1_000)));
    }
    let observedBatchResults: D1Result<Record<string, unknown>>[] | undefined;
    const observedBatchSizes: number[] = [];
    const observedPreparedSql: string[] = [];
    const latestObservedBatchResults = (): D1Result<Record<string, unknown>>[] | undefined =>
      observedBatchResults;
    const observedDb = {
      prepare: (sql: string) => {
        observedPreparedSql.push(sql);
        return env.COMMERCE_DB.prepare(sql);
      },
      async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
        observedBatchSizes.push(statements.length);
        const results = await env.COMMERCE_DB.batch<T>(statements);
        observedBatchResults = results as D1Result<Record<string, unknown>>[];
        return results;
      },
    } as D1Database;
    const observedRepository = new D1CommerceRepository(observedDb);
    assert.deepEqual(await observedRepository.getMany([]), []);
    const requested = [checkoutKey, commerceKeys.claimCode('MISSING'), deliveryKey, checkoutKey];
    const records = await observedRepository.getMany(requested);
    assert.deepEqual(observedBatchSizes, [2]);
    assert.deepEqual(records.map(record => record?.key.path ?? null), [checkoutKey.path, null, deliveryKey.path, checkoutKey.path]);
    assert.equal(records[0]?.data.status, 'fulfillment_pending');
    assert.notEqual(records[0]?.data, records[3]?.data);
    assert.equal(latestObservedBatchResults()?.[1].results.length, 2);

    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;
    const missingOutboxPath = commerceKeys.deliveryOrder('runtime', 'outbox-bulk-missing').path;
    const outboxPaths = Array.from({ length: 101 }, (_, index) => index === 37
      ? missingOutboxPath
      : commerceKeys.deliveryOrder('runtime', `paused-${index}`).path);
    const requestedOutboxPaths = [...outboxPaths.toReversed(), missingOutboxPath, outboxPaths[20]];
    const outboxes = await observedRepository.notificationOutbox.getMany(requestedOutboxPaths, 'ready');
    assert.deepEqual(
      outboxes.map((record) => record.parentPath).sort(),
      outboxPaths.filter((path) => path !== missingOutboxPath).sort(),
    );
    assert.ok(outboxes.every((record) => record.family === 'ready'));
    assert.deepEqual(observedBatchSizes, [4]);
    assert.equal(observedPreparedSql.length, 4);
    assert.equal(observedPreparedSql.filter((sql) => /FROM commerce_authority_control WHERE singleton = 1/.test(sql)).length, 1);
    const outboxReadSql = observedPreparedSql.filter((sql) => /FROM commerce_notification_outbox WHERE family = \? AND parent_path IN/.test(sql));
    assert.deepEqual(outboxReadSql.map((sql) => sql.match(/\?/g)?.length ?? 0), [51, 51, 2]);

    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;
    assert.deepEqual(await observedRepository.notificationOutbox.getMany(requestedOutboxPaths, 'shipped'), []);
    assert.deepEqual(observedBatchSizes, [4]);

    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;
    assert.deepEqual(await observedRepository.notificationOutbox.getMany([], 'ready'), []);
    assert.equal(observedBatchSizes.length, 0);
    assert.equal(observedPreparedSql.length, 0);

    for (const firstAccess of ['point', 'bulk', 'owner', 'mutation'] as const) {
      observedBatchSizes.length = 0;
      observedPreparedSql.length = 0;
      const unit = await observedRepository.begin(Date.parse('2026-01-01T00:00:23.000Z'));
      assert.deepEqual(await unit.getMany([]), []);
      assert.deepEqual(observedBatchSizes, []);
      assert.deepEqual(observedPreparedSql, []);
      if (firstAccess === 'point') assert.equal((await unit.get(claimKey))?.key.path, claimKey.path);
      else if (firstAccess === 'bulk') {
        assert.deepEqual((await unit.getMany([claimKey, commerceKeys.claimCode('STARTUP-MISSING')]))
          .map((record) => record?.key.path ?? null), [claimKey.path, null]);
      } else if (firstAccess === 'owner') {
        assert.deepEqual((await unit.queryDeliveryOrdersByOwner({ owner: 'runtime-wallet', limit: 5 }))
          .map((record) => record.key.path), [deliveryKey.path]);
      } else await unit.update(claimKey, { startupProbe: true });
      assert.deepEqual(observedBatchSizes, [3], firstAccess);
      if (firstAccess === 'mutation') await unit.update(checkoutKey, { startupProbe: true });
      else assert.equal((await unit.get(checkoutKey))?.key.path, checkoutKey.path);
      assert.deepEqual(observedBatchSizes, [3, 3], firstAccess);
      const secondCheckoutKey = commerceKeys.stripeCheckout('runtime', 'cs_terminal');
      if (firstAccess === 'mutation') await unit.update(secondCheckoutKey, { startupProbe: true });
      else assert.equal((await unit.get(secondCheckoutKey))?.key.path, secondCheckoutKey.path);
      assert.deepEqual(observedBatchSizes, [3, 3, 2], firstAccess);
      assert.equal(observedPreparedSql.filter((sql) => /FROM commerce_authority_control WHERE singleton = 1/.test(sql)).length, 1);
      assert.equal(observedPreparedSql.filter((sql) => /^SELECT storage_mode FROM commerce_stripe_checkout_state_control/.test(sql)).length, 1);
      unit.rollback();
    }

    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;
    await observedRepository.run(Date.parse('2026-01-01T00:00:23.000Z'), async (unit) => {
      assert.equal((await unit.get(claimKey))?.key.path, claimKey.path);
      await unit.update(claimKey, { startupRoundTripProbe: true });
    });
    assert.deepEqual(observedBatchSizes, [3, 4]);
    assert.equal((await repository.get(claimKey))?.data.startupRoundTripProbe, true);

    const bulkUnit = await observedRepository.begin(Date.parse('2026-01-01T00:00:23.000Z'));
    const cachedKey = commerceKeys.deliveryOrder('runtime', 'paused-127');
    const cachedMissingKey = commerceKeys.deliveryOrder('runtime', 'bulk-cached-missing');
    await bulkUnit.getMany([cachedKey, cachedMissingKey]);
    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;
    const bulkMissingKey = commerceKeys.deliveryOrder('runtime', 'bulk-missing');
    const bulkKeys = Array.from({ length: 101 }, (_, index) => index === 37
      ? bulkMissingKey
      : commerceKeys.deliveryOrder('runtime', `paused-${index}`));
    const requestedKeys = [
      cachedKey,
      ...bulkKeys.toReversed(),
      bulkMissingKey,
      bulkKeys[20],
      cachedMissingKey,
      cachedKey,
    ];
    const bulkRecords = await bulkUnit.getMany(requestedKeys);
    const missingPaths = new Set([cachedMissingKey.path, bulkMissingKey.path]);
    assert.deepEqual(
      bulkRecords.map((record) => record?.key.path ?? null),
      requestedKeys.map((key) => missingPaths.has(key.path) ? null : key.path),
    );
    assert.deepEqual(observedBatchSizes, [2, 2, 2]);
    assert.equal(observedPreparedSql.length, 6);
    for (const sql of observedPreparedSql) {
      assert.match(sql, /\bSELECT\b/i);
      assert.match(sql, /\bdocument_path\s+IN\s*\(/i);
    }
    assert.equal(observedPreparedSql.filter((sql) => /FROM commerce_document_path_revisions\b/i.test(sql)).length, 3);
    assert.equal(observedPreparedSql.filter((sql) => /FROM commerce_documents\b/i.test(sql)).length, 3);
    assert.deepEqual(observedPreparedSql.map((sql) => sql.match(/\?/g)?.length ?? 0), [50, 50, 50, 50, 1, 1]);
    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;
    assert.deepEqual(await bulkUnit.getMany(requestedKeys), bulkRecords);
    assert.deepEqual(await bulkUnit.getMany([]), []);
    assert.deepEqual(observedBatchSizes, []);
    assert.equal(observedPreparedSql.length, 0);
    await bulkUnit.commit();

    observedPreparedSql.length = 0;
    assert.equal(
      (await observedRepository.getAdminIrlRedeemRequestForWorkflowStatus(workflowOperationId))?.key.path,
      workflowKey.path,
    );
    const workflowLookupSql = observedPreparedSql.find((sql) => sql.includes('$.workflowFinalizeV1.operationId'));
    assert.ok(workflowLookupSql);
    const workflowPlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${workflowLookupSql}`)
      .bind(workflowOperationId)
      .all<{ detail: string }>();
    const workflowPlanDetails = workflowPlan.results.map((row) => row.detail).join('\n');
    assert.match(
      workflowPlanDetails,
      /SEARCH commerce_documents USING INDEX commerce_admin_irl_redeem_workflow_operation\b/,
    );
    assert.doesNotMatch(workflowPlanDetails, /SCAN commerce_documents|USE TEMP B-TREE/i);
    assert.equal(await observedRepository.getAdminIrlRedeemRequestForWorkflowStatus(missingWorkflowOperationId), null);
    await assert.rejects(
      observedRepository.getAdminIrlRedeemRequestForWorkflowStatus(duplicateWorkflowOperationId),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'internal',
    );

    observedPreparedSql.length = 0;
    assert.deepEqual(
      (await observedRepository.queryDueReadyNotifications({ dueAtMs: 10, limit: 8 }))
        .map((record) => record.key.documentId),
      ['1', 'notification-10'],
    );
    const dueReadyRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.deepEqual(latestObservedBatchResults()?.[1]?.results.map((row) => Object.keys(row).sort()),
      Array.from({ length: 2 }, () => [
        'delivery_id_json', 'document_id', 'document_kind', 'document_path', 'drop_id', 'drop_id_json', 'next_attempt_at_ms',
      ]));
    assert.equal(Number.isSafeInteger(dueReadyRowsRead), true);
    assert.equal(dueReadyRowsRead <= 10, true, `Due notification query read ${dueReadyRowsRead} rows: ${observedPreparedSql.join("\n")}`);
    const readyDueSql = observedPreparedSql.find((sql) => sql.includes('commerce_notification_outbox') && sql.includes('next_attempt_at_ms'));
    assert.ok(readyDueSql);
    const readyDuePlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${readyDueSql}`)
      .bind(10, 8)
      .all<{ detail: string }>();
    const readyDuePlanDetails = readyDuePlan.results.map((row) => row.detail).join('\n');
    assert.match(readyDuePlanDetails, /SEARCH .* USING (?:COVERING )?INDEX commerce_notification_outbox_family_due\b/);
    assert.doesNotMatch(readyDuePlanDetails, /SCAN commerce_documents|USE TEMP B-TREE/i);

    assert.deepEqual(await observedRepository.queryDeliveryRecoveryPage({ owner: 'paused-owner', phase: 'processing', limit: 8 }), []);
    const emptyRecoveryRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(emptyRecoveryRowsRead), true);
    assert.equal(emptyRecoveryRowsRead >= 0, true);
    assert.equal(emptyRecoveryRowsRead <= 4, true);

    await batchDocuments(env.COMMERCE_DB, [
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'recovery-processing'), {
        owner: 'paused-owner',
        status: 'processing',
      }),
      insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder('runtime', 'recovery-prepared'), {
        owner: 'paused-owner',
        status: 'prepared',
      }),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control
        SET documents_revision = documents_revision + 1,
          updated_at_ms = updated_at_ms + 1
        WHERE singleton = 1`),
    ]);
    observedBatchResults = undefined;
    assert.deepEqual(
      (await observedRepository.queryDeliveryRecoveryPage({ owner: 'paused-owner', phase: 'processing', limit: 8 }))
        .map((record) => record.order.key.documentId)
        .sort(),
      ['recovery-processing'],
    );
    const matchingRecoveryRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(matchingRecoveryRowsRead), true);
    assert.equal(matchingRecoveryRowsRead >= 2, true);
    assert.equal(matchingRecoveryRowsRead <= 8, true);

    const recoveryPage = { owner: 'paused-owner', dropId: 'runtime', phase: 'processing', limit: 9 } as const;
    assert.deepEqual((await repository.queryDeliveryRecoveryPage(recoveryPage)).map((row) => row.order.key.documentId),
      ['recovery-processing']);
    assert.deepEqual(await repository.queryDeliveryRecoveryPage({ ...recoveryPage, dropId: 'other' }), []);
    assert.deepEqual(await repository.queryDeliveryRecoveryPage({
      ...recoveryPage, startAfterPath: commerceKeys.deliveryOrder('runtime', 'recovery-processing').path,
    }), []);

    assert.deepEqual(await observedRepository.queryPendingReadyNotifications({
      limit: 5,
      owner: 'missing-owner',
    }), []);
    const missingOwnerRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(missingOwnerRowsRead), true);
    assert.equal(missingOwnerRowsRead <= 4, true);

    const notificationOwner = 'large-notification-owner';
    for (let offset = 0; offset < 1000; offset += 50) {
      const completedKeys = Array.from({ length: 50 }, (_, index) => commerceKeys.deliveryOrder('notification-load', `completed-${offset + index}`));
      const otherKeys = Array.from({ length: 50 }, (_, index) => commerceKeys.deliveryOrder('notification-load', `other-${offset + index}`));
      const ineligibleKeys = Array.from({ length: 50 }, (_, index) => commerceKeys.deliveryOrder('notification-load', `ineligible-${offset + index}`));
      await batchDocuments(env.COMMERCE_DB, [
        insertLoadPage(env.COMMERCE_DB, completedKeys.map(key => ({ key, data: { owner: notificationOwner, status: 'ready_to_ship' } }))),
        insertLoadPage(env.COMMERCE_DB, otherKeys.map(key => ({ key, data: { owner: 'other-notification-owner', status: 'ready_to_ship' } }))),
        insertLoadPage(env.COMMERCE_DB, ineligibleKeys.map(key => ({ key, data: { owner: notificationOwner, status: 'processing' } }))),
        env.COMMERCE_DB.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
      ]);
      await batchDocuments(env.COMMERCE_DB, [...otherKeys, ...ineligibleKeys].map((key) => insertOutbox(env.COMMERCE_DB, key, 1_000)));
    }
    observedBatchResults = undefined;
    assert.deepEqual(await observedRepository.queryPendingReadyNotifications({ owner: notificationOwner, limit: 8 }), []);
    const emptyNotificationRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(emptyNotificationRowsRead <= 4, true, `Empty notification lookup read ${emptyNotificationRowsRead} rows`);
    const activeNotificationKeys = ['active-1', 'active-2'].map((id) => commerceKeys.deliveryOrder('notification-load', id));
    await batchDocuments(env.COMMERCE_DB, [
      ...activeNotificationKeys.map((key) => insertDocument(env.COMMERCE_DB, key, { owner: notificationOwner, status: 'ready_to_ship' })),
      env.COMMERCE_DB.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    await batchDocuments(env.COMMERCE_DB, activeNotificationKeys.map((key) => insertOutbox(env.COMMERCE_DB, key, 1_000)));
    observedBatchResults = undefined;
    observedPreparedSql.length = 0;
    assert.deepEqual((await observedRepository.queryPendingReadyNotifications({ owner: notificationOwner, limit: 1 }))
      .map((record) => record.key.path), [activeNotificationKeys[0].path]);
    const matchingNotificationRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(matchingNotificationRowsRead <= 8, true, `Matching notification lookup read ${matchingNotificationRowsRead} rows`);
    const ownerNotificationSql = observedPreparedSql.find((sql) => sql.includes('INDEXED BY commerce_notification_outbox_pending_owner_path'));
    assert.ok(ownerNotificationSql);
    const ownerNotificationPlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${ownerNotificationSql}`)
      .bind(notificationOwner, 1).all<{ detail: string }>();
    assert.match(ownerNotificationPlan.results.map((row) => row.detail).join('\n'),
      /SEARCH pending USING (?:COVERING )?INDEX commerce_notification_outbox_pending_owner_path/);
    assert.deepEqual((await observedRepository.queryPendingReadyNotifications({
      owner: notificationOwner, limit: 1, startAfterPath: activeNotificationKeys[0].path,
    })).map((record) => record.key.path), [activeNotificationKeys[1].path]);
    const originalNotification = await repository.notificationOutbox.get(activeNotificationKeys[0].path, 'ready');
    assert.ok(originalNotification);
    await repository.run(Date.now(), (unit) => unit.update(activeNotificationKeys[0], { owner: 'transferred-notification-owner' }));
    assert.deepEqual(await repository.notificationOutbox.get(activeNotificationKeys[0].path, 'ready'), originalNotification);
    assert.deepEqual((await observedRepository.queryPendingReadyNotifications({ owner: 'transferred-notification-owner', limit: 8 }))
      .map((record) => record.key.path), [activeNotificationKeys[0].path]);
    await repository.run(Date.now(), async (unit) => {
      await unit.update(activeNotificationKeys[0], { owner: notificationOwner });
      await unit.cancelNotificationOutbox(activeNotificationKeys[0].path, 'ready');
    });
    assert.deepEqual(await observedRepository.queryPendingReadyNotifications({ owner: 'transferred-notification-owner', limit: 8 }), []);
    assert.deepEqual((await observedRepository.queryPendingReadyNotifications({ owner: notificationOwner, limit: 8 }))
      .map((record) => record.key.path), [activeNotificationKeys[1].path]);

    const indexedSessionId = 'cs_live_indexed';
    const indexedPaymentIntentId = 'pi_indexed';
    const indexedCheckoutKey = commerceKeys.stripeCheckout('stripe-indexes', indexedSessionId);
    const indexedDeliveryKey = commerceKeys.deliveryOrder('stripe-indexes', 'indexed');
    await batchDocuments(env.COMMERCE_DB, [
      insertDocument(env.COMMERCE_DB, indexedCheckoutKey, {
        stripePaymentIntentId: indexedPaymentIntentId, owner: 'checkout-owner', operationId: 'target',
      }),
      insertDocument(env.COMMERCE_DB, indexedDeliveryKey, {
        source: STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE,
        stripeCheckoutSessionId: indexedSessionId,
        stripePaymentIntentId: indexedPaymentIntentId,
      }),
    ]);
    for (let offset = 0; offset < 600; offset += 50) {
      const documents = Array.from({ length: 50 }, (_, index): LoadDocument[] => {
        const session = `cs_live_unrelated_${offset + index}`;
        const stripePaymentIntentId = `pi_unrelated_${offset + index}`;
        return [
          { key: commerceKeys.stripeCheckout('stripe-indexes', session),
            data: { stripePaymentIntentId, owner: 'checkout-owner', operationId: session } },
          { key: commerceKeys.deliveryOrder('stripe-indexes', `unrelated-${offset + index}`),
            data: { source: STRIPE_OFFCHAIN_DELIVERY_ORDER_SOURCE, stripeCheckoutSessionId: session, stripePaymentIntentId } },
        ];
      }).flat();
      await env.COMMERCE_DB.batch(insertLoadPage(env.COMMERCE_DB, documents));
    }

    for (const analyze of [false, true]) {
      if (analyze) await env.COMMERCE_DB.prepare('ANALYZE commerce_documents').run();
      for (const [owner, operationId, expected] of [
        ['checkout-owner', 'target', indexedCheckoutKey.path],
        ['checkout-owner', 'missing', undefined],
        ['missing-owner', 'target', undefined],
      ] as const) {
        observedPreparedSql.length = 0;
        const checkout = await observedRepository.getStripeCheckoutOperation('stripe-indexes', owner, operationId);
        assert.equal(checkout?.key.path, expected);
        const rowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
        assert.ok(rowsRead <= 12, `Stripe operation lookup read ${rowsRead} rows (analyzed: ${analyze})`);
        const operationSql = observedPreparedSql.find(sql => sql.includes('$.operationId'));
        assert.ok(operationSql);
        const operationPlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${operationSql}`)
          .bind(owner, 'stripe-indexes', operationId).all<{ detail: string }>();
        assert.match(operationPlan.results.map(row => row.detail).join('\n'),
          /SEARCH commerce_documents USING INDEX commerce_stripe_checkout_operation \(drop_id=\? AND owner=\? AND <expr>=\?\)/);
      }

      for (const missing of [false, true]) {
        const linkedQuery = stripeChargebackLinkedSessionsQuery(missing ? 'pi_missing_indexed' : indexedPaymentIntentId);
        const linkedRows = await env.COMMERCE_DB.prepare(linkedQuery.sql).bind(...linkedQuery.bindings)
          .all<{ session_id: unknown }>();
        assert.deepEqual(linkedRows.results, missing ? [] : [{ session_id: indexedSessionId }]);
        assert.ok(Number.isSafeInteger(linkedRows.meta.rows_read));
        assert.ok(linkedRows.meta.rows_read <= 12, `Linked sessions read ${linkedRows.meta.rows_read} rows (analyzed: ${analyze})`);
        const linkedPlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${linkedQuery.sql}`)
          .bind(...linkedQuery.bindings).all<{ detail: string }>();
        const linkedPlanDetails = linkedPlan.results.map((row) => row.detail).join('\n');
        assert.match(linkedPlanDetails, /SEARCH commerce_documents USING INDEX commerce_documents_stripe_payment_intent\b/);
        assert.doesNotMatch(linkedPlanDetails, /SCAN commerce_documents/i);

        const matchedQuery = stripeChargebackMatchedDocumentsQuery(missing ? 'cs_live_missing_indexed' : indexedSessionId);
        const matchedRows = await env.COMMERCE_DB.prepare(matchedQuery.sql).bind(...matchedQuery.bindings)
          .all<{ document_path: string }>();
        assert.deepEqual(matchedRows.results.map((row) => row.document_path).sort(),
          missing ? [] : [indexedCheckoutKey.path, indexedDeliveryKey.path].sort());
        assert.ok(Number.isSafeInteger(matchedRows.meta.rows_read));
        assert.ok(matchedRows.meta.rows_read <= 12, `Matched documents read ${matchedRows.meta.rows_read} rows (analyzed: ${analyze})`);
        const matchedPlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${matchedQuery.sql}`)
          .bind(...matchedQuery.bindings).all<{ detail: string }>();
        const matchedPlanDetails = matchedPlan.results.map((row) => row.detail).join('\n');
        assert.match(matchedPlanDetails, /SEARCH commerce_documents USING INDEX commerce_stripe_checkouts_session_id\b/);
        assert.match(matchedPlanDetails, /SEARCH commerce_documents USING INDEX commerce_stripe_delivery_orders_session_id\b/);
        assert.doesNotMatch(matchedPlanDetails, /SCAN commerce_documents/i);
      }
    }

    for (let offset = 0; offset < 1000; offset += 50) {
      const keys = Array.from({ length: 50 }, (_, index) => commerceKeys.stripeCheckout('stripe-due-load', `cs_inactive_${offset + index}`));
      await batchDocuments(env.COMMERCE_DB, [
        insertLoadPage(env.COMMERCE_DB, keys.map((key, index) => ({
          key, data: { status: index % 2 ? 'processing' : 'fulfillment_pending', manualRefundReviewRequired: true },
        }))),
        env.COMMERCE_DB.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
      ]);
      await batchDocuments(env.COMMERCE_DB, keys.map((key) => insertOutbox(env.COMMERCE_DB, key, 0, 'stripe_terminal', 'manual_review')));
    }
    const suspendedKey = commerceKeys.stripeCheckout('stripe-due-load', 'cs_inactive_0');
    const suspendedOutbox = await repository.notificationOutbox.get(suspendedKey.path, 'stripe_terminal');
    assert.ok(suspendedOutbox);
    for (const analyze of [false, true]) {
      if (analyze) await env.COMMERCE_DB.prepare('ANALYZE').run();
      observedBatchResults = undefined;
      assert.deepEqual(await observedRepository.queryDueStripeTerminalNotifications(5, 20), { candidates: [], hasMore: false });
      const rowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
      assert.ok(Number.isSafeInteger(rowsRead) && rowsRead <= 4,
        `Suspended Stripe notification query read ${rowsRead} rows (analyzed: ${analyze})`);
    }
    const stripeDueKeys = ['cs_due_a', 'cs_due_b', 'cs_due_earlier', 'cs_due_future']
      .map((id) => commerceKeys.stripeCheckout('stripe-due-load', id));
    const stripeDueTimes = [2, 2, 1, 6];
    await batchDocuments(env.COMMERCE_DB, [
      ...stripeDueKeys.map((key) => insertDocument(env.COMMERCE_DB, key, {
        status: 'fulfillment_failed', manualRefundReviewRequired: true,
      })),
      env.COMMERCE_DB.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    await batchDocuments(env.COMMERCE_DB, stripeDueKeys.map((key, index) =>
      insertOutbox(env.COMMERCE_DB, key, stripeDueTimes[index], 'stripe_terminal', 'manual_review')));
    observedBatchResults = undefined;
    observedPreparedSql.length = 0;
    assert.deepEqual((await observedRepository.queryDueStripeTerminalNotifications(5, 2)).candidates.map((record) => record.key.path),
      [stripeDueKeys[2].path, stripeDueKeys[0].path]);
    const matchedStripeDueRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.deepEqual(latestObservedBatchResults()?.[1]?.results.map((row) => Object.keys(row).sort()),
      Array.from({ length: 3 }, () => ['document_id', 'document_kind', 'document_path', 'drop_id', 'next_attempt_at_ms']));
    assert.ok(Number.isSafeInteger(matchedStripeDueRowsRead) && matchedStripeDueRowsRead <= 16,
      `Matching Stripe notification query read ${matchedStripeDueRowsRead} rows`);
    const stripeDueSql = observedPreparedSql.find((sql) => sql.includes('INDEXED BY commerce_notification_outbox_stripe_due_at'));
    assert.ok(stripeDueSql);
    const stripeDuePlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${stripeDueSql}`)
      .bind(5, 2).all<{ detail: string }>();
    const stripeDuePlanDetails = stripeDuePlan.results.map((row) => row.detail).join('\n');
    assert.match(stripeDuePlanDetails, /SEARCH due USING (?:COVERING )?INDEX commerce_notification_outbox_stripe_due_at/);
    assert.doesNotMatch(stripeDuePlanDetails, /SCAN (?:commerce_documents|document|outbox)|USE TEMP B-TREE/i);
    assert.deepEqual((await observedRepository.queryDueStripeTerminalNotifications(5, 20)).candidates.map((record) => record.key.path),
      [stripeDueKeys[2].path, stripeDueKeys[0].path, stripeDueKeys[1].path]);
    await repository.run(Date.now(), (unit) => unit.update(suspendedKey, { status: 'fulfillment_failed' }));
    assert.deepEqual(await repository.notificationOutbox.get(suspendedKey.path, 'stripe_terminal'), suspendedOutbox);

    const shippedPayload = createNotificationEmailJobV1({
      jobId: crypto.randomUUID(), kind: 'buyer_order_shipped', idempotencyKey: 'runtime:1:order_shipped',
      recipients: ['buyer@example.com'], subject: 'Shipped', text: 'x'.repeat(32 * 1024),
      html: `<p>${'x'.repeat(32 * 1024)}</p>`, context: { dropId: 'runtime', deliveryId: 1 },
    });
    await notificationOutboxWriteStatement(env.COMMERCE_DB, {
      parentPath: deliveryKey.path, family: 'shipped', dropId: 'runtime', generation: crypto.randomUUID(),
      outcome: null, state: 'pending', revision: 1, attemptCount: 0, nextAttemptAtMs: 0,
      claimId: null, claimExpiresAtMs: null, retryUntilMs: 100, createdAtMs: 0, updatedAtMs: 0,
      lastErrorCode: null, entries: [{ kind: shippedPayload.kind, jobId: shippedPayload.jobId,
        idempotencyKey: shippedPayload.idempotencyKey, state: 'pending', payload: shippedPayload,
        trackingUrl: 'https://carrier.example/track/1' }],
    }).run();
    observedPreparedSql.length = 0;
    assert.deepEqual(await observedRepository.notificationOutbox.queryDue({ family: 'shipped', dueAtMs: 0, limit: 8 }),
      [{ parentPath: deliveryKey.path, family: 'shipped', nextAttemptAtMs: 0 }]);
    assert.deepEqual(latestObservedBatchResults()?.[1]?.results, [{ parent_path: deliveryKey.path, family: 'shipped', next_attempt_at_ms: 0 }]);
    const shippedDueSql = observedPreparedSql.find((sql) => sql.includes('INDEXED BY commerce_notification_outbox_family_due'));
    assert.ok(shippedDueSql);
    const shippedDuePlan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${shippedDueSql}`)
      .bind(0, 'shipped', 8).all<{ detail: string }>();
    const shippedDuePlanDetails = shippedDuePlan.results.map((row) => row.detail).join('\n');
    assert.match(shippedDuePlanDetails, /SEARCH outbox USING (?:COVERING )?INDEX commerce_notification_outbox_family_due/);
    assert.doesNotMatch(shippedDuePlanDetails, /SCAN .*outbox|USE TEMP B-TREE/i);
    const shipped = await repository.notificationOutbox.get(deliveryKey.path, 'shipped');
    assert.ok(shipped);
    assert.deepEqual(shipped.entries[0].payload, shippedPayload);
    const edited = structuredClone(shipped);
    edited.entries[0].trackingUrl = 'https://carrier.example/track/2';
    await assert.rejects(repository.notificationOutbox.compareAndSet({
      expected: edited, changes: {}, nowMs: 1,
    }), /tracking is immutable/);
    await assert.rejects(notificationOutboxWriteStatement(env.COMMERCE_DB, {
      ...edited, revision: shipped.revision + 1,
    }).run(), /tracking is immutable/);
    assert.deepEqual(await repository.notificationOutbox.get(deliveryKey.path, 'shipped'), shipped);
    const cancelledShipment = await repository.run(2, unit => unit.cancelNotificationOutbox(deliveryKey.path, 'shipped'));
    assert.equal(cancelledShipment?.state, 'cancelled');
    await assert.rejects(notificationOutboxWriteStatement(env.COMMERCE_DB, {
      ...edited, revision: cancelledShipment.revision + 1, updatedAtMs: 3,
    }).run(), /cancelled shipment requires a new generation/);
    assert.deepEqual(await repository.notificationOutbox.get(deliveryKey.path, 'shipped'), cancelledShipment);
    assert.deepEqual((await observedRepository.queryDueStripeTerminalNotifications(0, 20)).candidates.map((record) => record.key.path), [suspendedKey.path]);
    await repository.run(Date.now(), (unit) => unit.update(suspendedKey, { manualRefundReviewRequired: false }));
    assert.deepEqual(await observedRepository.queryDueStripeTerminalNotifications(0, 20), { candidates: [], hasMore: false });
    assert.deepEqual(await repository.notificationOutbox.get(suspendedKey.path, 'stripe_terminal'), suspendedOutbox);

    const fulfillmentDropId = 'fulfillment-pagination-load';
    const fulfillmentId = (seconds: number) => String(seconds).padStart(5, '0');
    for (let offset = 0; offset < 10_000; offset += 50) {
      const fixtures = Array.from({ length: 50 }, (_, index) => {
        const position = offset + index;
        const seconds = position < 9_900 ? position + 1 : null;
        const id = seconds === null ? `null-${fulfillmentId(position - 9_900)}` : fulfillmentId(seconds);
        const data = {
          status: 'ready_to_ship',
          ...(seconds && seconds % 100 === 1 ? { source: '\nadmin_irl_redeem\ufeff' } : {}),
          ...(seconds && seconds % 100 === 2 ? { fulfillmentStatus: 'Shipped' } : {}),
        };
        return { key: commerceKeys.deliveryOrder(fulfillmentDropId, id), data, seconds };
      });
      await env.COMMERCE_DB.batch([
        ...insertLoadPage(env.COMMERCE_DB, fixtures),
        env.COMMERCE_DB.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
      ]);
    }
    await context.test('bulk delivery fixtures produce valid recovery records in native D1', async () => {
      for (const key of [
        commerceKeys.deliveryOrder('notification-load', 'completed-0'),
        commerceKeys.deliveryOrder('stripe-indexes', 'unrelated-0'),
        commerceKeys.deliveryOrder(fulfillmentDropId, fulfillmentId(1)),
      ]) {
        const row = await env.COMMERCE_DB.prepare('SELECT * FROM commerce_delivery_recovery WHERE parent_path = ?').bind(key.path).first();
        assert.equal(parseDeliveryRecoveryRow(row).parentPath, key.path);
      }
    });
    const fulfillmentCursor = (seconds: number) => ({
      processedAt: { seconds, nanos: 0 },
      documentPath: commerceKeys.deliveryOrder(fulfillmentDropId, fulfillmentId(seconds)).path,
    });
    const nullFulfillmentIds = Array.from({ length: 20 }, (_, index) => `null-${fulfillmentId(99 - index)}`);
    const extraDrops = Array.from({ length: MAX_FULFILLMENT_ORDER_DROPS - 1 }, (_, i) => `scope-${fulfillmentId(i)}`);
    const allDrops = [fulfillmentDropId, ...extraDrops];
    await env.COMMERCE_DB.batch([
      ...insertLoadPage(env.COMMERCE_DB, extraDrops.flatMap((dropId, index): LoadDocument[] => [
        { key: commerceKeys.deliveryOrder(dropId, '1'), seconds: 2_999,
          data: { status: 'ready_to_ship', fulfillmentStatus: index % 2 ? 'Preparing' : 'Shipped' } },
        { key: commerceKeys.deliveryOrder(dropId, '2'), seconds: null, data: { status: 'ready_to_ship' } },
      ])),
      env.COMMERCE_DB.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    const datedTies = extraDrops.toReversed().map(dropId => commerceKeys.deliveryOrder(dropId, '1').path);
    const undatedTies = extraDrops.toReversed().map(dropId => commerceKeys.deliveryOrder(dropId, '2').path);
    const globalPages = [
      { name: 'global dated', startAfter: fulfillmentCursor(3_000),
        expected: [...datedTies, fulfillmentCursor(2_999).documentPath] },
      { name: 'global undated', startAfter: { processedAt: null, documentPath: undatedTies[0] },
        expected: [...undatedTies.slice(1), ...nullFulfillmentIds.slice(0, 2).map(id => commerceKeys.deliveryOrder(fulfillmentDropId, id).path)] },
    ];
    const fulfillmentPages: Array<Pick<FulfillmentOrdersQueryArgs, 'visibility' | 'startAfter'> & {
      name: string; expected: string[];
    }> = [
      { name: 'initial', startAfter: undefined, expected: Array.from({ length: 20 }, (_, index) => fulfillmentId(9_900 - index)) },
      { name: 'deep', startAfter: fulfillmentCursor(100), expected: Array.from({ length: 20 }, (_, index) => fulfillmentId(99 - index)) },
      { name: 'mixed', startAfter: fulfillmentCursor(6),
        expected: [...Array.from({ length: 5 }, (_, index) => fulfillmentId(5 - index)), ...nullFulfillmentIds.slice(0, 15)] },
      { name: 'null tail', startAfter: fulfillmentCursor(0), expected: nullFulfillmentIds },
      { name: 'sparse shipped', visibility: 'shipped', startAfter: fulfillmentCursor(3_000),
        expected: Array.from({ length: 20 }, (_, index) => fulfillmentId(2_902 - index * 100)) },
      { name: 'sparse IRL', visibility: 'redeemed_for_irl', startAfter: fulfillmentCursor(3_000),
        expected: Array.from({ length: 20 }, (_, index) => fulfillmentId(2_901 - index * 100)) },
      { name: 'all mixed', visibility: 'all', startAfter: fulfillmentCursor(6),
        expected: [...[5, 4, 3, 2].map(fulfillmentId), ...nullFulfillmentIds.slice(0, 16)] },
    ];
    const fulfillmentRowsRead: string[] = [];
    await env.COMMERCE_DB.batch([
      env.COMMERCE_DB.prepare("DELETE FROM sqlite_stat1 WHERE tbl = 'commerce_documents'"),
      env.COMMERCE_DB.prepare('ANALYZE sqlite_schema'),
    ]);
    assert.equal((await env.COMMERCE_DB.prepare(
      "SELECT COUNT(*) AS count FROM sqlite_stat1 WHERE tbl = 'commerce_documents'",
    ).first<{ count: number }>())?.count, 0);

    for (const analyzed of [false, true]) {
      if (analyzed) await env.COMMERCE_DB.prepare('ANALYZE').run();
      for (const { name, startAfter, expected } of globalPages) {
        const args = { dropIds: allDrops, visibility: 'all', limit: 20, includeUndated: true, startAfter } as const;
        observedBatchSizes.length = 0;
        observedBatchResults = undefined;
        const page = await observedRepository.queryFulfillmentOrders(args);
        assert.deepEqual(page.map(row => row.key.path), expected);
        assert.deepEqual(observedBatchSizes, [2]);
        const read = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
        assert.ok(Number.isSafeInteger(read) && read >= 0 && read <= 200, `${name} read ${read} rows`);
        fulfillmentRowsRead.push(`${name}${analyzed ? ' analyzed' : ''}: ${read}`);
        const query = fulfillmentOrdersQuery(args);
        assert.ok(query.bindings.length <= 100);
        const plan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
          .bind(...query.bindings).all<{ detail: string }>();
        const details = plan.results.map(row => row.detail).join('\n');
        assert.doesNotMatch(details, /SCAN commerce_documents|USE TEMP B-TREE/i);
        assert.equal(details.match(/SEARCH commerce_documents USING INDEX commerce_delivery_orders_visibility_cursor/g)?.length,
          allDrops.length * (startAfter.processedAt ? 4 : 2));
      }
      for (const { name, startAfter, visibility, expected } of fulfillmentPages) {
        const args = { dropId: fulfillmentDropId, limit: 20, visibility, startAfter };
        observedBatchSizes.length = 0;
        observedBatchResults = undefined;
        const documents = await observedRepository.queryFulfillmentOrders(args);
        assert.deepEqual(documents.map((record) => record.key.documentId), expected);
        assert.deepEqual(observedBatchSizes, [2]);
        const rowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
        assert.ok(Number.isSafeInteger(rowsRead) && rowsRead >= 0 && rowsRead <= 100,
          `Fulfillment ${name} page read ${rowsRead} rows (analyzed: ${analyzed})`);
        fulfillmentRowsRead.push(`${name}${analyzed ? ' analyzed' : ''}: ${rowsRead}`);
        const query = fulfillmentOrdersQuery(args);
        const plan = await env.COMMERCE_DB.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
          .bind(...query.bindings).all<{ detail: string }>();
        const details = plan.results.map((row) => row.detail).join('\n');
        assert.doesNotMatch(details, /SCAN commerce_documents|USE TEMP B-TREE/i);
        if (visibility) assert.match(details, /commerce_delivery_orders_visibility_cursor \(drop_id=\? AND fulfillment_visibility=\?/);
        else assert.match(details, /commerce_documents_drop_processed_cursor/);
        if (startAfter) {
          assert.match(details, /MERGE \(UNION ALL\)/);
          assert.match(details, /\(processed_at_seconds,processed_at_nanos,document_path\)<\(\?,\?,\?\)/);
          assert.match(details, /processed_at_seconds=\?/);
        }
      }
    }
    observedBatchSizes.length = 0;
    observedPreparedSql.length = 0;

    await context.test('native D1 counts projected loose and boxed figures in claim order', async () => {
      await batchDocuments(env.COMMERCE_DB, [
        insertDocument(env.COMMERCE_DB, commerceKeys.deliveryOrder(LITTLE_SWAG_BOXES_DROP_ID, '1'), {
          status: 'ready_to_ship', items: ['bad', { kind: 'box', refId: '7' }, { kind: 'dude', refId: 344 }],
          irlClaims: [{ boxId: 7, dudeIds: [99] }, 'bad', { boxId: '7', dudeIds: [1], code: 'private' }],
        }),
      ]);
      assert.deepEqual(await repository.queryFulfillmentDuplicateFigures(), [{ figureId: 1, mediaId: 1, count: 1 }]);
    });

    await context.test('receipt failure events capture atomically and deduplicate in native D1', async () => {
      const code = 'ALERTS-1234567890';
      const key = commerceKeys.claimCode(code);
      const operationId = 'src-v1-123e4567-e89b-42d3-a456-426614174044';
      const source = {
        namespace: 'stripe_receipt_v1', code, dropId: 'card_nft_2', deliveryId: 7, boxId: 16,
        status: 'processing', recipient: '11111111111111111111111111111111', processingStartedAt: 0,
        receiptClaimWorkflowV1: {
          operationId, generation: 1, phase: 'pending', createdAtMs: 0, deadlineAtMs: 900_000,
          error: { code: 'unavailable', message: `Sensitive claim ${code}` },
          submission: { signature: '2'.repeat(88), signedTransactionBase64: 'private-bytes' },
        },
      };
      await batchDocuments(env.COMMERCE_DB, [insertDocument(env.COMMERCE_DB, key, source)]);
      const terminal = (phase: string, generation = 1) => env.COMMERCE_DB.prepare(`UPDATE commerce_documents
        SET document_json = ?, version = version + 1 WHERE document_path = ?`).bind(JSON.stringify({
        ...source, receiptClaimWorkflowV1: { ...source.receiptClaimWorkflowV1, phase, generation },
      }), key.path);
      const events = async () => (await env.COMMERCE_DB.prepare(`SELECT * FROM commerce_receipt_claim_failure_outbox
        WHERE claim_path = ? ORDER BY event_id`).bind(key.path).all<Record<string, unknown>>()).results.map(parseReceiptClaimFailureOutboxRow);
      await assert.rejects(env.COMMERCE_DB.batch([terminal('failed'), env.COMMERCE_DB.prepare('SELECT json(?)').bind('invalid-json')]));
      assert.deepEqual(await events(), []);
      assert.equal(await env.COMMERCE_DB.prepare(`SELECT json_extract(document_json, '$.receiptClaimWorkflowV1.phase') AS phase
        FROM commerce_documents WHERE document_path = ?`).bind(key.path).first<string>('phase'), 'pending');
      await terminal('manual_review').run();
      const first = (await events())[0];
      assert.equal(first.eventId, `${operationId}:g1`);
      assert.equal(first.snapshot.phase, 'manual_review');
      assert.equal(first.snapshot.signature, '2'.repeat(88));
      assert.ok(!JSON.stringify(first.snapshot).includes(code));
      assert.ok(!JSON.stringify(first.snapshot).includes('private-bytes'));
      await terminal('failed').run();
      assert.deepEqual(await events(), [first]);
      await terminal('failed', 2).run();
      assert.equal((await events()).length, 2);
      assert.deepEqual((await events())[0], first);
      await assert.rejects(env.COMMERCE_DB.prepare(`UPDATE commerce_receipt_claim_failure_outbox
        SET snapshot_json = json_set(snapshot_json, '$.boxId', 17), revision = revision + 1 WHERE event_id = ?`)
        .bind(first.eventId).run(), /immutable/);
    });

    const pausedReadUnit = await observedRepository.begin(Date.parse('2026-01-01T00:00:24.000Z'));
    const pausedWriteUnit = await observedRepository.begin(Date.parse('2026-01-01T00:00:25.000Z'));
    const pausedEmptyUnit = await observedRepository.begin(Date.parse('2026-01-01T00:00:26.000Z'));
    await pausedReadUnit.get(claimKey);
    await pausedWriteUnit.get(claimKey);
    const claimBeforePause = await repository.get(claimKey);

    await batchDocuments(env.COMMERCE_DB, [
      env.COMMERCE_DB.prepare(`INSERT INTO commerce_authority_control_lease (
        singleton, lease_token, acquired_at_ms, expires_at_ms
      ) VALUES (
        1,
        '123e4567-e89b-42d3-a456-426614174000',
        CAST(strftime('%s', 'now') AS INTEGER) * 1000,
        CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000
      )`),
      env.COMMERCE_DB.prepare(`UPDATE commerce_authority_control SET
        authority_state = 'paused',
        revision = revision + 1,
        paused_at_ms = NULL,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1`),
      env.COMMERCE_DB.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1'),
    ]);
    for (const firstAccess of ['point', 'bulk', 'owner', 'mutation'] as const) {
      observedBatchSizes.length = 0;
      observedPreparedSql.length = 0;
      const unit = await observedRepository.begin(Date.parse('2026-01-01T00:00:27.000Z'));
      assert.deepEqual(await unit.getMany([]), []);
      assert.deepEqual(observedBatchSizes, []);
      assert.deepEqual(observedPreparedSql, []);
      const access = () => firstAccess === 'point' ? unit.get(claimKey)
        : firstAccess === 'bulk' ? unit.getMany([claimKey])
          : firstAccess === 'owner' ? unit.queryDeliveryOrdersByOwner({ owner: 'runtime-wallet', limit: 5 })
            : unit.update(claimKey, { pausedStartupProbe: true });
      for (let attempt = 0; attempt < 2; attempt += 1) {
        await assert.rejects(access(),
          (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable', firstAccess);
      }
      assert.deepEqual(observedBatchSizes, [3, 3], firstAccess);
      unit.rollback();
    }
    await pausedWriteUnit.update(claimKey, { pausedCommitProbe: true });
    for (const unit of [pausedReadUnit, pausedWriteUnit, pausedEmptyUnit]) {
      await assert.rejects(unit.commit(),
        (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable');
    }
    const claimAfterPause = await env.COMMERCE_DB.prepare(`SELECT document_json, version
      FROM commerce_documents WHERE document_path = ?`).bind(claimKey.path)
      .first<{ document_json: string; version: number }>();
    assert.deepEqual(JSON.parse(claimAfterPause!.document_json), claimBeforePause?.data);
    assert.equal(claimAfterPause?.version, claimBeforePause?.version);

    observedBatchResults = undefined;
    await assert.rejects(
      observedRepository.queryPendingReadyNotifications({
        limit: 5,
        owner: 'paused-owner',
      }),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable',
    );
    const pausedRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(pausedRowsRead), true);
    assert.equal(pausedRowsRead <= 4, true, `Paused pending notifications read ${pausedRowsRead} rows`);

    observedBatchResults = undefined;
    await assert.rejects(
      observedRepository.queryDeliveryRecoveryPage({ owner: 'paused-owner', phase: 'processing', limit: 8 }),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable',
    );
    const pausedRecoveryRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(pausedRecoveryRowsRead), true);
    assert.equal(pausedRecoveryRowsRead >= 0, true);
    assert.equal(pausedRecoveryRowsRead <= 4, true);

    observedBatchResults = undefined;
    await assert.rejects(
      observedRepository.queryDueStripeTerminalNotifications(10),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable',
    );
    const pausedTerminalNotificationRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(pausedTerminalNotificationRowsRead), true);
    assert.equal(pausedTerminalNotificationRowsRead <= 4, true, `Paused Stripe notifications read ${pausedTerminalNotificationRowsRead} rows`);

    observedBatchResults = undefined;
    await assert.rejects(
      observedRepository.queryDueReadyNotifications({ dueAtMs: 10, limit: 8 }),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable',
    );
    const pausedReadyNotificationRowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
    assert.equal(Number.isSafeInteger(pausedReadyNotificationRowsRead), true);
    assert.equal(pausedReadyNotificationRowsRead <= 4, true, `Paused ready notifications read ${pausedReadyNotificationRowsRead} rows`);

    for (const { name, startAfter, visibility } of fulfillmentPages) {
      observedBatchSizes.length = 0;
      observedBatchResults = undefined;
      await assert.rejects(observedRepository.queryFulfillmentOrders({ dropId: fulfillmentDropId, limit: 20, startAfter, visibility }),
        (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable');
      assert.deepEqual(observedBatchSizes, [2]);
      const rowsRead = Number(latestObservedBatchResults()?.[1]?.meta.rows_read);
      assert.ok(Number.isSafeInteger(rowsRead) && rowsRead >= 0 && rowsRead <= 4,
        `Paused fulfillment ${name} page read ${rowsRead} rows`);
      fulfillmentRowsRead.push(`${name} paused: ${rowsRead}`);
    }
    context.diagnostic(`Fulfillment pagination rows read: ${fulfillmentRowsRead.join(', ')}`);
    const figuresQuery = fulfillmentFigureInputsQuery(fulfillmentDropId);
    const pausedFigures = await env.COMMERCE_DB.prepare(figuresQuery.sql).bind(...figuresQuery.bindings).all();
    assert.deepEqual(pausedFigures.results, []);
    assert.ok(pausedFigures.meta.rows_read <= 4, `Paused figures read ${pausedFigures.meta.rows_read} rows`);

    for (const read of [
      () => observedRepository.queryShipmentHistoryPage({ owner: 'named-owner', limit: 2 }),
      () => observedRepository.queryFulfillmentOrders({ dropId: 'named-reads', limit: 2 }),
      () => observedRepository.queryFulfillmentOrders({ dropIds: allDrops, includeUndated: true, visibility: 'all', limit: 20 }),
      () => observedRepository.queryManualReviewCheckouts({ dropId: 'named-reads', limit: 26 }),
      () => observedRepository.queryLegacyClaimAssignments({ code: 'RUNTIME-LEGACY' }),
    ]) {
      await assert.rejects(read(),
        (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable');
    }

    assert.equal(
      (await observedRepository.getAdminIrlRedeemRequestForWorkflowStatus(workflowOperationId))?.key.path,
      workflowKey.path,
    );
    assert.equal(await observedRepository.getAdminIrlRedeemRequestForWorkflowStatus(missingWorkflowOperationId), null);
    await assert.rejects(
      observedRepository.getAdminIrlRedeemRequestForWorkflowStatus(duplicateWorkflowOperationId),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'internal',
    );
  } finally {
    await server.close();
  }
});
