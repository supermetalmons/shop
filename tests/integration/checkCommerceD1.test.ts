import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import bs58 from 'bs58';
import {
  checkCommerceD1,
  type CheckCommerceD1Query,
} from '../../scripts/ops/checkCommerceD1.ts';
import { commerceD1AuditRows, sequentialD1QueryBatch } from '../../scripts/shared/commerceD1Audit.ts';
import { createD1MaintenanceRunner } from '../../scripts/shared/d1MaintenanceRunner.ts';
import { inventoryDropConfigs } from '../../scripts/shared/dudeInventoryMaintenance.ts';
import { advanceDeliveryRecovery, createDeliveryRecoveryRecord, deliveryRecoveryRow } from '../../shared/deliveryRecoveryState.ts';
import { packStatusOutboxRow } from '../../shared/packStatusOutbox.ts';
import {
  adminIrlRedeemWorkflowStatusQuery,
  deliveryOrderOwnersQuery,
  deliveryRecoveryStateQuery,
  packStatusOutboxDueQuery,
  dueReadyNotificationsQuery,
  dueStripeTerminalNotificationsQuery,
  fulfillmentFigureInputsQuery,
  fulfillmentOrdersQuery,
  manualReviewCheckoutsQuery,
  pendingReadyNotificationsQuery,
  shipmentHistoryPageQuery,
  shipmentPresenceQuery,
  staleStripeFulfillmentsQuery,
  stripeChargebackLinkedSessionsQuery,
  stripeChargebackMatchedDocumentsQuery,
} from '../../cloud/workers/api/src/commerceQueries.ts';
import { renderCommerceQuerySql } from '../../scripts/shared/commerceQuerySql.ts';
import { readCommerceMigrations, type CommerceMigration } from '../../scripts/shared/commerceMigrationReplay.ts';
import { STRIPE_CHECKOUT_STATE_FIELDS, stripeCheckoutStateFromDocument, stripeCheckoutStateMetadata, stripeCheckoutStateRow } from '../../shared/stripeCheckoutState.ts';
import { LEGACY_NOTIFICATION_FIELDS } from '../../scripts/shared/frozenCommerceMetadata.ts';
import { DEPLOYMENT_DROPS } from '../../shared/deploymentRegistry.ts';
import { getPreorderConfig } from '../../shared/preorders.ts';
import { miNoteDropFixture } from '../helpers/miNoteDropFixture.ts';
import type Stripe from 'stripe';
import { d1Database } from '../../cloud/workers/api/test/commerceD1Harness.ts';
import { D1CommerceRepository, commerceKeys } from '../../cloud/workers/api/src/commerceRepository.ts';
import { createStripeCheckoutDocument, stripeCheckoutCreateInput, applyStripeCheckoutWebhook } from '../../cloud/workers/api/src/stripeCheckout/sessionStore.ts';
import { processDmxStripeCheckoutFulfillment } from '../../cloud/workers/api/src/stripeCheckout/dmxFulfillment.ts';
import type { fetchStripeCheckoutLineItems } from '../../cloud/workers/api/src/stripeCheckout/service.ts';
import { buildStripeCheckoutDocument, buildStripeCheckoutSessionMetadata, createStripeCheckoutIdentity } from '../../shared/stripeCheckoutSession.ts';
import { resolveStripeWebhookAction } from '../../shared/stripeWebhook.ts';
import { dmxStripeNetwork, DMX_STRIPE_FULFILLMENT_MODE } from '../../shared/ethereum/dmxStripe.ts';
import { dmxAllocationOrderId } from '../../shared/ethereum/dmxStripeAllocation.ts';
import { checkCommerceReadiness } from '../../scripts/ops/checkCommerceReadiness.ts';
import { runDeliveryRecoveryStateControl } from '../../scripts/ops/deliveryRecoveryStateControl.ts';
import { commerceReleaseAction } from '../../scripts/shared/currentCommerceSchema.ts';
import { DMX_REDEMPTION_AUDIT_QUERIES } from '../../scripts/shared/dmxRedemptionAudit.ts';

const commerceMigrations = readCommerceMigrations();
const latestMigrationError = {
  message: `Commerce D1 requires the latest migration: ${commerceMigrations.at(-1)!.name}.`,
};
const FIXTURE_NOW_SQL = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
const FIXTURE_TIME = '2026-01-01T00:00:00.000Z';
const FIXTURE_GENERATION = '00000000-0000-4000-8000-000000000408';
function fixtureAvailableDudes() {
  return 1 + inventoryDropConfigs().reduce((count, config) => count + (config.inventoryManifest?.cardIds.length ?? 0), 0);
}
const CONTROL_TABLES = [
  'commerce_notification_outbox_control', 'commerce_stripe_checkout_state_control',
  'commerce_pack_status_outbox_control', 'commerce_delivery_recovery_control',
] as const;

function schemaError(name: string) {
  return { message: `Commerce D1 schema ${name} is invalid at ${commerceMigrations.at(-1)!.name}.` };
}

function localQuery(database: DatabaseSync): CheckCommerceD1Query {
  return (sql) => database.prepare(sql).all().map((row) => ({ ...row }));
}

function applyMigrations(database: DatabaseSync, migrations: readonly CommerceMigration[]): void {
  for (const { name, sql } of migrations) {
    database.exec(sql);
    database.prepare('INSERT INTO d1_migrations (name) VALUES (?)').run(name);
  }
}

function rawDatabase(migrationCount = commerceMigrations.length): DatabaseSync {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON; CREATE TABLE d1_migrations (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE)');
  applyMigrations(database, commerceMigrations.slice(0, migrationCount));
  return database;
}

function pauseDatabase(database: DatabaseSync): void {
  database.exec(`INSERT INTO commerce_authority_control_lease VALUES
    (1, '00000000-0000-4000-8000-000000000407', ${FIXTURE_NOW_SQL}, ${FIXTURE_NOW_SQL} + 60000)
    ON CONFLICT(singleton) DO NOTHING;
    UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
      paused_at_ms = NULL, updated_at_ms = ${FIXTURE_NOW_SQL} WHERE authority_state = 'd1';
    UPDATE commerce_authority_control SET paused_at_ms = ${FIXTURE_NOW_SQL}, updated_at_ms = ${FIXTURE_NOW_SQL}
      WHERE authority_state = 'paused' AND paused_at_ms IS NULL`);
}

function resumeDatabase(database: DatabaseSync): void {
  pauseDatabase(database);
  database.exec(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
    paused_at_ms = NULL, updated_at_ms = ${FIXTURE_NOW_SQL}; DELETE FROM commerce_authority_control_lease`);
}

function seedInventory(database: DatabaseSync) {
  pauseDatabase(database);
  const configs = inventoryDropConfigs();
  if (database.prepare('SELECT COUNT(*) AS count FROM commerce_inventory_drops').get()!.count !== 0) return configs[0];
  const insert = database.prepare(`INSERT INTO commerce_inventory_drops
    (drop_id, generation, ready, drop_family, items_per_box, max_dude_id, initialized_at_ms)
    VALUES (?, ?, 0, ?, ?, ?, 1000)`);
  for (const config of configs) insert.run(config.dropId, FIXTURE_GENERATION, config.dropFamily, config.itemsPerBox, config.maxDudeId);
  database.prepare('INSERT INTO commerce_available_dudes (drop_id, dude_id, pool_position) VALUES (?, 1, 0)').run(configs[0].dropId);
  for (const config of configs.filter((value) => value.inventoryManifest)) {
    database.prepare(`INSERT INTO commerce_available_dudes (drop_id, dude_id, pool_position)
      SELECT ?, value, key FROM json_each(?)`).run(config.dropId, JSON.stringify(config.inventoryManifest!.cardIds));
    const names = ['commerce_inventory_initialization_insert_guard', 'commerce_inventory_initialization_apply'];
    const triggers = names.map((name) => String(database.prepare('SELECT sql FROM sqlite_schema WHERE name = ?').get(name)!.sql));
    for (const name of names) database.exec(`DROP TRIGGER ${name}`);
    try {
      const preorder = getPreorderConfig('mi_note_cards_devnet')!;
      database.prepare(`INSERT INTO commerce_inventory_initializations (
        drop_id, generation, lease_token, authority_revision, manifest_sha256, catalog_sha256, preorder_snapshot_sha256,
        source_preorder_id, source_cluster, source_collection, drop_family, items_per_box, pack_count, max_dude_id,
        excluded_card_ids_json, eligible_card_ids_json, created_at_ms, completed_at_ms
      ) VALUES (?, ?, '00000000-0000-4000-8000-000000000407', 2, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', ?, 1000, ${FIXTURE_NOW_SQL})`)
        .run(config.dropId, FIXTURE_GENERATION, config.inventoryManifest!.sha256, '0'.repeat(64), '0'.repeat(64),
          preorder.preorderId, preorder.cluster, preorder.collection, config.dropFamily, config.itemsPerBox,
          config.inventoryManifest!.cardIds.length / config.itemsPerBox, config.maxDudeId, JSON.stringify(config.inventoryManifest!.cardIds));
    } finally {
      for (const trigger of triggers) database.exec(trigger);
    }
  }
  database.exec("UPDATE commerce_inventory_drops SET ready = 1; UPDATE commerce_authority_control SET dude_inventory_mode = 'rows'");
  return configs[0];
}

function insertRow(database: DatabaseSync, table: string, row: Record<string, string | number | null>): void {
  database.prepare(`INSERT INTO ${table} (${Object.keys(row).join(', ')})
    VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
}

type FixtureDocument = {
  path: string;
  kind: 'claim_code' | 'delivery_order' | 'stripe_checkout';
  dropId: string | null;
  id: string;
  data: Record<string, unknown>;
  processedAt?: number;
};

function insertDocuments(database: DatabaseSync, documents: FixtureDocument[]): void {
  const deliveries = documents.filter((document) => document.kind === 'delivery_order');
  const checkouts = documents.filter((document) => document.kind === 'stripe_checkout');
  database.exec('BEGIN IMMEDIATE');
  try {
    database.prepare(`INSERT INTO commerce_commit_guards (guard_id, expectations_json, created_at_ms,
      delivery_recovery_paths_json, delivery_recovery_expectations_json, stripe_checkout_paths_json)
      VALUES ('checker-fixture', ?, 1000, ?, ?, ?)`).run(
      JSON.stringify(documents.map((document) => ({ path: document.path, version: -1 }))),
      JSON.stringify(deliveries.map((document) => document.path)),
      JSON.stringify(deliveries.map((document) => ({ parentPath: document.path, generation: null, revision: -1 }))),
      JSON.stringify(checkouts.map((document) => document.path)),
    );
    for (const document of documents) {
      const data = document.kind === 'stripe_checkout'
        ? stripeCheckoutStateMetadata(document.data) : document.data;
      database.prepare(`INSERT INTO commerce_documents (document_path, document_kind, drop_id, document_id, document_json,
        version, create_time, update_time, processed_at_seconds, processed_at_nanos)
        VALUES (?, ?, ?, ?, ?, 1, ?, ?, ?, ?)`).run(
        document.path, document.kind, document.dropId, document.id, JSON.stringify(data), FIXTURE_TIME, FIXTURE_TIME,
        document.processedAt ?? null, document.processedAt === undefined ? null : 0,
      );
      if (document.kind === 'delivery_order') insertRow(database, 'commerce_delivery_recovery', deliveryRecoveryRow(
        createDeliveryRecoveryRecord({ parentPath: document.path, receiptRecoveryJson: null,
          generation: FIXTURE_GENERATION, nowMs: Date.parse(FIXTURE_TIME) }),
      ));
      if (document.kind === 'stripe_checkout') insertRow(database, 'commerce_stripe_checkout_state',
        stripeCheckoutStateRow(stripeCheckoutStateFromDocument(document.path, document.data, 1)));
    }
    database.exec(`UPDATE commerce_authority_control SET documents_revision = documents_revision + 1,
      updated_at_ms = updated_at_ms + 1; DELETE FROM commerce_commit_guards WHERE guard_id = 'checker-fixture'; COMMIT`);
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

const currentFixtures = new Map<string, Uint8Array>();

function currentDatabase(seedDocuments = true, migrationCount = commerceMigrations.length): DatabaseSync {
  const key = JSON.stringify([seedDocuments, migrationCount, inventoryDropConfigs()]);
  const snapshot = currentFixtures.get(key);
  if (snapshot) {
    const database = new DatabaseSync(':memory:');
    database.deserialize(snapshot);
    database.exec(`PRAGMA foreign_keys = ON;
      UPDATE ethereum_111k_control SET paused_at_ms = ${FIXTURE_NOW_SQL}, updated_at_ms = ${FIXTURE_NOW_SQL} WHERE singleton = 1`);
    return database;
  }
  const database = rawDatabase(migrationCount);
  seedInventory(database);
  if (migrationCount < 63) for (const table of CONTROL_TABLES) database.exec(`UPDATE ${table}
    SET preparation_state = 'preparing', source_documents_revision = 0;
    UPDATE ${table} SET preparation_state = 'ready', prepared_at_ms = 1;
    UPDATE ${table} SET storage_mode = 'table'`);
  database.exec('DELETE FROM commerce_authority_control_lease');
  if (seedDocuments) seedCurrentDocuments(database);
  currentFixtures.set(key, database.serialize());
  return database;
}

function seedCurrentDocuments(database: DatabaseSync) {
  resumeDatabase(database);
  const documents: FixtureDocument[] = [{ path: 'claimCodes/HEALTHY', kind: 'claim_code', dropId: null,
    id: 'HEALTHY', data: { status: 'unused' } }];
  const ownerCharacters = '123456789ABCDEFG';
  for (let index = 0; index < 256; index += 1) {
    documents.push({ path: `drops/drop/deliveryOrders/${index}`, kind: 'delivery_order', dropId: 'drop', id: String(index),
      processedAt: index, data: {
        owner: ownerCharacters[index % ownerCharacters.length].repeat(32), source: 'stripe_offchain',
        stripeCheckoutSessionId: `cs_live_${index}`,
        status: index % 16 === 0 ? 'ready_to_ship' : index % 16 === 1 ? 'processing' : 'shipped',
        fulfillmentStatus: index % 32 === 0 ? 'pending' : 'complete',
      } });
    documents.push({ path: `drops/drop/stripeCheckouts/${index}`, kind: 'stripe_checkout', dropId: 'drop', id: String(index),
      data: { stripePaymentIntentId: `pi_${index}`, fulfillmentProcessor: 'cloudflare_queue_v1',
        status: index % 32 === 0 ? 'fulfillment_pending' : 'fulfilled', updatedAt: index,
        lastStripeWebhookEventId: `evt_${index}`, manualRefundReviewRequired: index % 32 === 0,
      } });
  }
  insertDocuments(database, documents);
}

function currentPackStatusDatabase(): DatabaseSync {
  const database = currentDatabase(false);
  resumeDatabase(database);
  insertDocuments(database, [{ path: 'drops/card_nft_2/deliveryOrders/1', kind: 'delivery_order', dropId: 'card_nft_2', id: '1',
    data: { deliveryId: 1, dropId: 'card_nft_2', status: 'ready_to_ship', items: [{ kind: 'box' }] } }]);
  insertRow(database, 'commerce_pack_status_outbox', packStatusOutboxRow({
    parentPath: 'drops/card_nft_2/deliveryOrders/1', dropId: 'card_nft_2', generation: FIXTURE_GENERATION,
    state: 'pending', revision: 1, failureCount: 2, nextAttemptAtMs: 17,
    completedAtMs: null, failedAtMs: null, lastErrorCode: 'unavailable',
    createdAtMs: Date.parse(FIXTURE_TIME), updatedAtMs: Date.parse(FIXTURE_TIME),
  }));
  pauseDatabase(database);
  return database;
}

for (const chainId of [11155111, 1] as const) test(`full Commerce audit accepts actual DMX chain ${chainId} paid, fulfilled and failed writes without changing Solana inventory`, async context => {
  const network = dmxStripeNetwork(chainId);
  const unitAmountCents = network.unitAmountCentsDefault;
  const sessionPrefix = network.livemode ? 'cs_live_' : 'cs_test_';
  const database = currentDatabase(false);
  context.after(() => database.close());
  resumeDatabase(database);
  const query = localQuery(database);
  const beforeInventory = query('SELECT * FROM commerce_inventory_drops ORDER BY drop_id');
  const beforeAvailable = query('SELECT * FROM commerce_available_dudes ORDER BY drop_id,dude_id');
  const repository = new D1CommerceRepository(d1Database(database));
  const commerce = { repository, nowMs: Date.now, signal: new AbortController().signal };
  const dmx = { chainId, collectionAddress: network.collectionAddress, controllerAddress: `0x${'55'.repeat(20)}` };
  const identity = createStripeCheckoutIdentity('dmx-audit-customer');
  const sessions = new Map<string, Stripe.Checkout.Session>();
  for (const suffix of ['pending', 'ready', 'failed']) {
    const sessionId = `${sessionPrefix}dmx_audit_${suffix}`;
    const document = buildStripeCheckoutDocument({ ...identity, dmx, dropId: network.dropId, sessionId,
      quantity: 2, unitAmountCents, livemode: network.livemode, createdAt: 0, updatedAt: 0 });
    await createStripeCheckoutDocument(commerce, commerceKeys.stripeCheckout(network.dropId, sessionId), stripeCheckoutCreateInput(document));
    const session = { id: sessionId, livemode: network.livemode, mode: 'payment', payment_status: 'paid', currency: 'usd',
      amount_subtotal: unitAmountCents * 2, amount_total: unitAmountCents * 2, automatic_tax: { enabled: true, status: 'complete' },
      metadata: buildStripeCheckoutSessionMetadata({ dropId: network.dropId, identity, quantity: 2, dmx }),
      customer_details: { email: 'audit@example.com' },
      collected_information: { shipping_details: { name: 'Audit', address: { line1: '1 Main Street', city: 'Yerevan', country: 'AM' } } },
    } as Stripe.Checkout.Session & { metadata: Record<string, string> };
    sessions.set(sessionId, session);
    const action = resolveStripeWebhookAction({ id: `evt_${suffix}`, type: 'checkout.session.completed', data: { object: session } },
      () => ({ kind: DMX_STRIPE_FULFILLMENT_MODE, dropId: network.dropId, chainId }));
    if (action.kind !== 'enqueue') throw new Error('Expected paid checkout');
    await applyStripeCheckoutWebhook(action, commerce);
    const stored = await repository.get(commerceKeys.stripeCheckout(network.dropId, sessionId));
    assert.equal(stored?.data.owner, identity.owner);
    const snapshot = stored?.data.stripeSessionSummary as { metadata: Record<string, unknown> };
    assert.equal(snapshot.metadata.owner, undefined);
    assert.equal(snapshot.metadata.ownerKind, undefined);
    assert.equal(snapshot.metadata.authSubject, undefined);
  }
  assert.equal(checkCommerceD1(query, { forDeployment: true }).stripeCheckoutStateRows, 3);
  for (const suffix of ['ready', 'failed']) {
    const sessionId = `${sessionPrefix}dmx_audit_${suffix}`;
    const result = await processDmxStripeCheckoutFulfillment({ commerce, dropId: network.dropId, sessionId, signal: commerce.signal, apiKeys: [network.livemode ? 'sk_live_test' : 'sk_test_test'],
      encryptAddress: () => ({ encrypted: 'encrypted-audit-address', hint: 'AM' }), isAlreadyExistsError: () => false,
      summarizeError: error => error instanceof Error ? { name: error.name, message: error.message } : String(error),
      fetchSession: async () => ({ session: sessions.get(sessionId)!, stripe: {} as Stripe }),
      fetchLineItems: async () => ({ data: [{ quantity: 2, currency: 'usd', price: { unit_amount: unitAmountCents } }], has_more: false } as Awaited<ReturnType<typeof fetchStripeCheckoutLineItems>>),
      requestAllocation: async input => suffix === 'failed' ? { status: 'failed', reason: 'Allocation sold out.' }
        : { status: 'ready', cardIds: [17, 23], orderId: dmxAllocationOrderId(input), transactionHash: `0x${'77'.repeat(32)}`,
          blockNumber: 50, blockHash: `0x${'88'.repeat(32)}` },
    });
    assert.equal(result.status, suffix === 'failed' ? 'failed' : 'fulfilled');
  }
  const audit = checkCommerceD1(query, { forDeployment: true, recordMigrationAudit: true });
  assert.deepEqual(audit.kindCounts, { delivery_order: 1, offchain_order: 1, stripe_checkout: 3 });
  assert.equal(audit.deliveryRecoveryStateRows, 1);
  assert.equal(audit.notificationOutboxGroups, 2);
  assert.equal(audit.packStatusOutboxRows, 0);
  assert.equal(audit.receiptClaimFailureOutboxRows, 0);
  assert.deepEqual(query('SELECT * FROM commerce_inventory_drops ORDER BY drop_id'), beforeInventory);
  assert.deepEqual(query('SELECT * FROM commerce_available_dudes ORDER BY drop_id,dude_id'), beforeAvailable);
  assert.equal((await checkCommerceReadiness(query)).inventoryDrops, beforeInventory.length);
});

test('Commerce audit and readiness accept a populated 0062 upgrade and reject inconsistent typed journal fields', async t => {
  const database = currentDatabase(true, 62);
  t.after(() => database.close());
  const query = localQuery(database);
  const key = commerceKeys.deliveryOrder('drop', '1');
  const before = query('SELECT * FROM commerce_delivery_recovery ORDER BY parent_path');
  applyMigrations(database, commerceMigrations.slice(62));
  const upgraded = query('SELECT * FROM commerce_delivery_recovery ORDER BY parent_path');
  assert.equal(upgraded.length, before.length);
  for (const [index, row] of before.entries()) {
    for (const [name, value] of Object.entries(row)) assert.equal(upgraded[index][name], value);
    assert.equal(upgraded[index].typed_revision, null);
  }
  const repository = new D1CommerceRepository(d1Database(database));
  await repository.run(5_000, async unit => {
    const snapshot = await unit.getRecoverySnapshot(key);
    assert.ok(snapshot);
    unit.stageRecovery(advanceDeliveryRecovery(snapshot.state, {
      attemptCount: 3, lastAttemptAtMs: 5_000, journal: { lastErrorCode: 'unavailable' },
    }, 5_000));
  });
  const audit = checkCommerceD1(query, { forDeployment: true, recordMigrationAudit: true });
  assert.equal(audit.deliveryRecoveryStateRows, before.length);
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
  for (const change of [{ typed_revision: 1 }, { processing_retry_at_ms: 5_000 },
    { attempt_count: -1 }, { journal_patch_json: '{"leaseExpiresAt":0}' }]) {
    const corrupt = (sql: string) => query(sql).map(row =>
      row.parent_path === key.path && row.typed_revision === 2 ? { ...row, ...change } : row);
    assert.throws(() => checkCommerceD1(corrupt), /delivery recovery/i);
  }
});

test('Commerce audit and recovery inspector validate typed pending submissions while preserving legacy JSON', async t => {
  const database = currentDatabase(false);
  t.after(() => database.close());
  resumeDatabase(database);
  const query = localQuery(database);
  const key = commerceKeys.deliveryOrder('card_nft_2', '1');
  insertDocuments(database, [{ path: key.path, kind: 'delivery_order', dropId: key.dropId, id: key.documentId,
    data: { status: 'processing', deliveryId: 1 } }]);
  const write = (pendingSubmission: unknown) => {
    const patch = pendingSubmission === undefined ? null : JSON.stringify({ pendingSubmission });
    database.exec(`INSERT INTO commerce_commit_guards
      (guard_id, expectations_json, created_at_ms, delivery_recovery_expectations_json)
      SELECT 'journal', '[]', 1000, json_array(json_object('parentPath', parent_path,
        'generation', generation, 'revision', revision)) FROM commerce_delivery_recovery`);
    database.prepare(`UPDATE commerce_delivery_recovery SET revision = revision + 1,
      receipt_recovery_json = '{"pendingSubmission":{}}', journal_patch_json = :patch,
      typed_revision = CASE WHEN :patch IS NOT NULL THEN revision + 1 END`).run({ patch });
    database.exec("DELETE FROM commerce_commit_guards WHERE guard_id = 'journal'");
  };
  const valid = {
    signature: bs58.encode(new Uint8Array(64).fill(1)),
    blockhash: bs58.encode(new Uint8Array(32).fill(2)),
    lastValidBlockHeight: 123,
    assetIds: [bs58.encode(new Uint8Array(32).fill(3))],
  };
  for (const pending of [undefined, valid, null]) {
    write(pending);
    assert.equal(checkCommerceD1(query).deliveryRecoveryStateRows, 1);
    assert.equal((await runDeliveryRecoveryStateControl(['validate'], { query })).validation, 'passed');
  }
  const cleared = await new D1CommerceRepository(d1Database(database)).getRecoverySnapshot(key);
  assert.equal(cleared?.state.receiptRecoveryJson, '{"pendingSubmission":{}}');
  assert.deepEqual(cleared?.order.data.receiptRecovery, {});
  for (const pending of [
    {}, { ...valid, signature: '1'.repeat(64) }, { ...valid, signature: ' ' + valid.signature },
    { ...valid, blockhash: 'bad' }, { ...valid, lastValidBlockHeight: '123' },
    { ...valid, lastValidBlockHeight: 0 }, { ...valid, lastValidBlockHeight: 123.5 },
    { ...valid, lastValidBlockHeight: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, assetIds: [] }, { ...valid, assetIds: ['bad'] },
    { ...valid, assetIds: [...valid.assetIds, ...valid.assetIds] },
    { ...valid, assetIds: [3, 4, 5, 6].map(n => bs58.encode(new Uint8Array(32).fill(n))) },
  ]) {
    write(pending);
    const inspection = await runDeliveryRecoveryStateControl(['validate'], { query });
    assert.equal(inspection.validation, 'failed', JSON.stringify(pending));
    assert.equal(inspection.validationError, 'Invalid delivery recovery journal.');
    assert.throws(() => checkCommerceD1(query), { message: inspection.validationError });
  }
});

test('Commerce audits are read-only by default and can record the verified migration for readiness', async context => {
  const database = currentDatabase(false);
  context.after(() => database.close());
  const query = localQuery(database);
  database.exec('PRAGMA query_only = ON');
  const report = checkCommerceD1(query);
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  database.exec('PRAGMA query_only = OFF');

  assert.deepEqual(checkCommerceD1(query, { recordMigrationAudit: true }), report);
  assert.deepEqual(query('SELECT migration_name FROM commerce_migration_audit'), [
    { migration_name: commerceMigrations.at(-1)!.name },
  ]);
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
});

test('full release starts a new audit before preorder validation and protects a routine retry', async t => {
  const database = currentDatabase(false);
  t.after(() => database.close());
  const query = localQuery(database);
  const plan = (full: boolean) => commerceReleaseAction(full, sequentialD1QueryBatch(query));
  const audit = () => checkCommerceD1(query, { recordMigrationAudit: true });
  audit();
  const card = query('SELECT MIN(card_id) AS id FROM commerce_preorder_cards')[0].id as number;
  database.prepare('DELETE FROM commerce_preorder_cards WHERE card_id = ?').run(card);
  database.exec("INSERT INTO stripe_order_disputes VALUES (1, 'cs_test_history', 'du_history', 'drop', 'ch_history', 'pi_history', 1, 2)");
  assert.equal(plan(true), 'audit');
  assert.throws(audit, /preorder catalog is invalid/);
  database.prepare('INSERT INTO commerce_preorder_cards(card_id) VALUES (?)').run(card);
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  assert.equal(plan(false), 'audit');
  assert.throws(audit, /chargeback history identity is invalid/);
  assert.equal(plan(false), 'audit');
});

test('Commerce audit checks checkout expiry after upgrading a populated database', t => {
  const database = currentDatabase(false, 55);
  t.after(() => database.close());
  const query = localQuery(database);
  const contract = `0x${'12'.repeat(20)}`;
  database.prepare(`UPDATE ethereum_111k_control SET paused = 0, paused_at_ms = NULL, chain_id = 31337,
    contract_address = ?, revision = revision + 1`).run(contract);
  for (const id of ['draft', 'prepared']) {
    database.prepare(`INSERT INTO ethereum_delivery_checkouts (checkout_id, request_id, origin, drop_id,
      chain_id, contract_address, token_ids_json, items_json, callback_url, created_block, created_at_ms, expires_at_ms)
      VALUES (?, ?, 'https://mons.shop', '111k_devnet', 31337, ?, '[]', '[]', 'https://mons.shop', 1, 1, 1000)`)
      .run(id, id, contract);
  }
  database.prepare(`INSERT INTO ethereum_delivery_quotes (chain_id, contract_address, order_id, request_id,
    wallet, address_id, address_json, token_ids_json, items_json, fee_wei, deadline, status, created_at_ms,
    updated_at_ms, checkout_id, config_id)
    VALUES (31337, ?, 1, 'prepared', 'wallet', 'address', '{}', '[]', '[]', '0', 1000, 'prepared', 1, 1, 'prepared', 1)`)
    .run(contract);
  applyMigrations(database, commerceMigrations.slice(55));
  const audit = () => checkCommerceD1(query, { recordMigrationAudit: true });
  audit();
  for (const change of [
    'DELETE FROM ethereum_checkout_expiry',
    'UPDATE ethereum_checkout_expiry SET expires_at_ms = 0',
    'UPDATE ethereum_checkout_expiry SET chain_id = 1',
    `INSERT INTO ethereum_checkout_expiry SELECT 'prepared', chain_id, contract_address, expires_at_ms FROM ethereum_checkout_expiry`,
  ]) {
    database.exec(`SAVEPOINT drift; ${change}`);
    assert.throws(audit, /checkout expiry queue differs from source/);
    database.exec('ROLLBACK TO drift; RELEASE drift');
  }
});

test('a failed integrity check invalidates a previous success until the same migration history passes again', async context => {
  const database = currentDatabase(false);
  context.after(() => database.close());
  const query = localQuery(database);
  const audit = () => checkCommerceD1(query, { forDeployment: true, recordMigrationAudit: true });
  audit();
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
  database.exec(`PRAGMA foreign_keys = OFF;
    INSERT INTO dmx_redemption_cards VALUES (1, 'fixture', 1, 42);
    PRAGMA foreign_keys = ON`);
  assert.throws(audit, /foreign-key check failed/);
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  database.exec("DELETE FROM dmx_redemption_cards WHERE contract_address = 'fixture'");
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
  audit();
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
});

test('interruption before the first integrity read leaves a previous success pending', async context => {
  const database = currentDatabase(false);
  context.after(() => database.close());
  const query = localQuery(database);
  checkCommerceD1(query, { recordMigrationAudit: true });
  assert.throws(() => checkCommerceD1(sql => {
    if (sql === 'PRAGMA quick_check') throw new Error('interrupted');
    return query(sql);
  }, { recordMigrationAudit: true }), /interrupted/);
  await assert.rejects(checkCommerceReadiness(query), /successful full audit/);
});

test('Commerce audits cannot certify migration history changed after the schema check', context => {
  const database = currentDatabase(false);
  context.after(() => database.close());
  const query = localQuery(database);
  assert.throws(() => checkCommerceD1(sql => {
    if (sql.startsWith('UPDATE commerce_migration_audit')) {
      database.exec('UPDATE d1_migrations SET id = id + 1 WHERE id = (SELECT MAX(id) FROM d1_migrations)');
    }
    return query(sql);
  }, { recordMigrationAudit: true }), /migration history changed during the audit/);
  assert.equal(query('SELECT pending_attempt IS NOT NULL AS pending FROM commerce_migration_audit')[0].pending, 1);
});

for (let count = 1; count < commerceMigrations.length; count += 1) {
  test(`Commerce D1 checker rejects historical schema ${commerceMigrations[count - 1].name} for inspection and deployment`, () => {
    const database = rawDatabase(count);
    try {
      const query = localQuery(database);
      let catalogReads = 0;
      const checked: CheckCommerceD1Query = (sql) => {
        if (/\bFROM sqlite_(?:schema|master)\b/i.test(sql)) catalogReads += 1;
        return query(sql);
      };
      assert.throws(() => checkCommerceD1(checked), latestMigrationError);
      assert.throws(() => checkCommerceD1(checked, { forDeployment: true }), latestMigrationError);
      assert.equal(catalogReads, 0);
    } finally { database.close(); }
  });
}

for (const [type, name] of [
  ['index', 'commerce_preorder_active_buyer'],
  ['index', 'commerce_preorder_prepared_expiry'], ['index', 'commerce_preorder_confirmed_recovery'],
  ['index', 'commerce_preorder_inventory_buyer'], ['index', 'commerce_preorder_claim_order'],
  ['index', 'commerce_preorder_asset_lookup_address'],
  ['index', 'commerce_stripe_checkout_state_reconciliation_due'],
  ['index', 'commerce_delivery_orders_visibility_cursor'],
  ['trigger', 'commerce_preorder_order_update_guard'], ['trigger', 'commerce_preorder_confirmation_guard'],
  ['trigger', 'commerce_preorder_claim_insert_guard'], ['trigger', 'commerce_preorder_claim_update_guard'],
  ['trigger', 'commerce_preorder_claim_delete_guard'], ['trigger', 'commerce_preorder_expiry_claim_release'],
  ['trigger', 'commerce_preorder_order_asset_lookup'], ['trigger', 'commerce_preorder_asset_lookup_insert_guard'],
  ['trigger', 'commerce_preorder_asset_lookup_update_guard'], ['trigger', 'commerce_preorder_asset_lookup_delete_guard'],
  ['trigger', 'commerce_stripe_checkout_state_update_guard'], ['trigger', 'commerce_commit_guard_stripe_checkout_finish'],
] as const) {
  test(`Commerce D1 checker rejects missing or weakened current schema object ${name}`, () => {
    const database = currentDatabase(false);
    try {
      database.exec(`DROP ${type} ${name}`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(name));
      database.exec(type === 'index' ? `CREATE INDEX ${name} ON commerce_documents (document_path)`
        : `CREATE TRIGGER ${name} BEFORE INSERT ON commerce_documents BEGIN SELECT 1; END`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(name));
    } finally { database.close(); }
  });
}

test('active checkout health uses authoritative state and rejects missing or stale parent versions', () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    assert.equal(checkCommerceD1(query).stripeCheckoutStateRows, 256);
    assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => sql.startsWith('SELECT checkout.*,')
      ? { ...row, parent_path: 'drops/drop/stripeCheckouts/other' } : row)), /parent or version is invalid/);
    assert.equal(checkCommerceD1((sql) => query(sql).map((row) => sql.startsWith('SELECT checkout.*,')
      ? { ...row, document_version: Number(row.document_version) + 1, parent_version: Number(row.parent_version) + 1 }
      : row)).stripeCheckoutStateRows, 256);
    const guard = String(query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_stripe_checkout_state_update_guard'")[0].sql);
    database.exec(`DROP TRIGGER commerce_stripe_checkout_state_update_guard;
      UPDATE commerce_stripe_checkout_state SET status = 'fulfilled' WHERE document_path = 'drops/drop/stripeCheckouts/0'; ${guard}`);
    assert.equal(checkCommerceD1(query).stripeCheckoutStateMode, 'table');
    database.exec(`DROP TRIGGER commerce_stripe_checkout_state_update_guard;
      UPDATE commerce_stripe_checkout_state SET document_version = 2 WHERE document_path = 'drops/drop/stripeCheckouts/0'; ${guard}`);
    assert.throws(() => checkCommerceD1(query), /parent or version is invalid/);
    const deleteGuard = String(query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_stripe_checkout_state_delete_guard'")[0].sql);
    database.exec(`DROP TRIGGER commerce_stripe_checkout_state_delete_guard;
      DELETE FROM commerce_stripe_checkout_state WHERE document_path = 'drops/drop/stripeCheckouts/0'; ${deleteGuard}`);
    assert.throws(() => checkCommerceD1(query), /differs from source/);
  } finally { database.close(); }
});

test('the full audit checks ready delivery ID aliases within each supported fulfillment drop', t => {
  const database = currentDatabase(false);
  t.after(() => database.close());
  resumeDatabase(database);
  const delivery = (dropId: string, id: string, data: Record<string, unknown>): FixtureDocument => ({
    path: `drops/${dropId}/deliveryOrders/${id}`, kind: 'delivery_order', dropId, id,
    data: { status: 'ready_to_ship', ...data },
  });
  insertDocuments(database, [
    delivery('card_nft_2', '7', { fulfillmentStatus: 'Shipped' }),
    delivery('little_swag_boxes', 'legacy', { deliveryId: '7.0' }),
    delivery('card_nft_2', 'draft', { status: 'processing', deliveryId: 7 }),
    delivery('retired_drop', '7', { fulfillmentStatus: 'Shipped' }),
    delivery('retired_drop', 'legacy', { deliveryId: '7.0' }),
  ]);
  assert.equal(checkCommerceD1(localQuery(database)).authoritativeDocuments, 5);
  insertDocuments(database, [delivery('card_nft_2', 'legacy', { deliveryId: '7.0' })]);
  assert.throws(() => checkCommerceD1(localQuery(database)), /same delivery in one drop/);
});

test('Commerce D1 checker accepts the current schema using complete production queries', () => {
  const database = currentDatabase();
  try {
    const queries: string[] = [];
    const query = localQuery(database);
    assert.deepEqual(checkCommerceD1((sql) => {
      queries.push(sql);
      return query(sql);
    }), {
      authorityState: 'd1',
      authorityRevision: 3,
      inventoryMode: 'rows',
      notificationOutboxMode: 'table',
      notificationOutboxPreparation: 'ready',
      notificationOutboxGroups: 0,
      notificationOutboxFailures: [],
      receiptClaimFailureOutboxRows: 0,
      receiptClaimFailureOutboxStates: [],
      stripeCheckoutStateMode: 'table',
      stripeCheckoutStatePreparation: 'ready',
      stripeCheckoutStateRows: 256,
      packStatusOutboxMode: 'table',
      packStatusOutboxPreparation: 'ready',
      packStatusOutboxRows: 0,
      deliveryRecoveryStateMode: 'table',
      deliveryRecoveryStatePreparation: 'ready',
      deliveryRecoveryStateRows: 256,
      inventoryDrops: inventoryDropConfigs().length,
      availableDudes: fixtureAvailableDudes(),
      authoritativeDocuments: 513,
      deliveryOwnerRevisions: 16,
      documentPathRevisions: 513,
      kindCounts: {
        claim_code: 1,
        delivery_order: 256,
        stripe_checkout: 256,
      },
    });
    const productionPlans = [
      deliveryOrderOwnersQuery({ limit: 501 }),
      deliveryOrderOwnersQuery({ limit: 501, startAfterOwner: '11111111111111111111111111111111' }),
      deliveryRecoveryStateQuery('11111111111111111111111111111111', 1, 1),
      shipmentHistoryPageQuery({ owner: '11111111111111111111111111111111', limit: 51 }),
      shipmentHistoryPageQuery({ owner: '11111111111111111111111111111111', limit: 51,
        startAfter: { version: 1, owner: '11111111111111111111111111111111', sortAtMs: 1,
          documentPath: 'drops/drop/deliveryOrders/1' } }),
      shipmentPresenceQuery({ owner: '11111111111111111111111111111111', stripeSessionIds: ['cs_cursor'] }),
      shipmentPresenceQuery({ owner: '11111111111111111111111111111111', documentPaths: ['drops/drop/deliveryOrders/1'] }),
      shipmentPresenceQuery({ owner: '11111111111111111111111111111111', stripeSessionIds: ['cs_cursor'],
        documentPaths: ['drops/drop/deliveryOrders/1'] }),
      manualReviewCheckoutsQuery({ dropId: 'drop', limit: 26 }),
      manualReviewCheckoutsQuery({
        dropId: 'drop', limit: 26,
        startAfter: {
          version: 1, dropId: 'drop', sortAtMs: 1, sessionId: 'cs_cursor',
          documentPath: 'drops/drop/stripeCheckouts/cs_cursor',
        },
      }),
      fulfillmentOrdersQuery({ dropId: 'drop', limit: 1001 }),
      fulfillmentOrdersQuery({
        dropId: 'drop',
        limit: 1001,
        startAfter: {
          processedAt: { seconds: 1, nanos: 1 },
          documentPath: 'drops/drop/deliveryOrders/1',
        },
      }),
      fulfillmentOrdersQuery({ dropId: 'drop', visibility: 'not_shipped', limit: 1001 }),
      fulfillmentOrdersQuery({ dropId: 'drop', visibility: 'all', limit: 1001,
        startAfter: { processedAt: { seconds: 1, nanos: 1 }, documentPath: 'drops/drop/deliveryOrders/1' } }),
      fulfillmentOrdersQuery({ dropIds: ['drop', 'drop_b'], visibility: 'all', limit: 1001, includeUndated: true,
        startAfter: { processedAt: { seconds: 1, nanos: 1 }, documentPath: 'drops/drop/deliveryOrders/1' } }),
      fulfillmentOrdersQuery({ dropId: 'drop', visibility: 'all', limit: 1001, includeUndated: true,
        startAfter: { processedAt: null, documentPath: 'drops/drop/deliveryOrders/1' } }),
      fulfillmentFigureInputsQuery('little_swag_boxes'),
      pendingReadyNotificationsQuery({ limit: 8, owner: 'owner', startAfterPath: 'drops/a/deliveryOrders/1' }),
      pendingReadyNotificationsQuery({ limit: 8, startAfterPath: 'drops/a/deliveryOrders/1' }),
      packStatusOutboxDueQuery({ dropId: 'drop', dueAtMs: 1, limit: 4 }),
      staleStripeFulfillmentsQuery(1),
      dueReadyNotificationsQuery({ dueAtMs: 1, limit: 8 }),
      dueStripeTerminalNotificationsQuery({ dueAtMs: 1, limit: 20 }),
      stripeChargebackLinkedSessionsQuery('pi_check'),
      stripeChargebackMatchedDocumentsQuery('cs_live_check'),
      adminIrlRedeemWorkflowStatusQuery(`airf-v1-${'0'.repeat(64)}`),
    ];
    for (const productionQuery of productionPlans) {
      const expected = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(productionQuery)}`;
      assert.equal(queries.filter((sql) => sql === expected).length, 1, expected);
    }
    assert.equal(queries.filter((sql) => sql === DMX_REDEMPTION_AUDIT_QUERIES.dmxReconciliationPlan).length, 1);
    assert.equal(queries.filter((sql) => sql === DMX_REDEMPTION_AUDIT_QUERIES.dmxDeliveryIdPlan).length, 1);
    assert.equal(queries.filter((sql) => sql.startsWith('EXPLAIN QUERY PLAN')).length, productionPlans.length + 12);
    const smokeQuery = renderCommerceQuerySql(deliveryOrderOwnersQuery({ limit: 1 }));
    assert.equal(queries.filter((sql) => sql === smokeQuery).length, 1);
    assert.equal(queries.filter((sql) => /\bFROM sqlite_(?:schema|master)\b/i.test(sql)).length, 1);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker reads one schema catalog for the current schema', () => {
  const database = currentDatabase(false);
  try {
    let catalogReads = 0;
    const query = localQuery(database);
    checkCommerceD1((sql) => {
      if (/\bFROM sqlite_(?:schema|master)\b/i.test(sql)) catalogReads += 1;
      return query(sql);
    });
    assert.equal(catalogReads, 1);
  } finally { database.close(); }
});

for (const [label, mutation] of [
  ['missing card', 'DELETE FROM commerce_preorder_cards WHERE card_id = 1419'],
  ['extra card', 'INSERT INTO commerce_preorder_cards (card_id) VALUES (1431)'],
  ['reserved card', 'INSERT INTO commerce_preorder_cards (card_id) VALUES (1401)'],
  ['reserved replacement', `DELETE FROM commerce_preorder_cards WHERE card_id = 1419;
    INSERT INTO commerce_preorder_cards (card_id) VALUES (1408)`],
] as const) {
  test(`Commerce D1 checker rejects preorder catalog drift: ${label}`, () => {
    const database = currentDatabase(false);
    try {
      database.exec(mutation);
      assert.throws(() => checkCommerceD1(localQuery(database)), {
        message: 'Commerce D1 preorder catalog is invalid.',
      });
    } finally {
      database.close();
    }
  });
}

test('Commerce D1 checker fingerprints base tables and guards beyond the old schema subset', () => {
  for (const [name, mutation] of [
    ['commerce_documents', 'ALTER TABLE commerce_documents ADD COLUMN unexpected TEXT'],
    ['commerce_documents_insert_authority_guard', `DROP TRIGGER commerce_documents_insert_authority_guard;
      CREATE TRIGGER commerce_documents_insert_authority_guard BEFORE INSERT ON commerce_documents
      BEGIN SELECT 1; END`],
    ['commerce_documents_kind_path', `DROP INDEX commerce_documents_kind_path;
      CREATE INDEX commerce_documents_kind_path ON commerce_documents (document_path)`],
  ] as const) {
    const database = currentDatabase(false);
    try {
      database.exec(mutation);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(name));
    } finally {
      database.close();
    }
  }
});

test('Commerce D1 checker preserves missing, wrong-type, and duplicate schema object failures', () => {
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    for (const corruption of ['missing', 'wrong-type', 'duplicate'] as const) {
      assert.throws(() => checkCommerceD1((sql) => {
        const rows = query(sql);
        if (!/\bFROM sqlite_schema\b/i.test(sql)) return rows;
        const object = rows.find((row) => row.name === 'commerce_preorder_orders')!;
        if (corruption === 'missing') return rows.filter((row) => row !== object);
        if (corruption === 'wrong-type') return rows.map((row) => row === object ? { ...row, type: 'index' } : row);
        return [...rows, { ...object }];
      }), schemaError('commerce_preorder_orders'));
    }
  } finally {
    database.close();
  }
});

test('Commerce D1 checker propagates catalog query failures without retrying individual reads', () => {
  const database = currentDatabase(false);
  try {
    const failure = new Error('catalog unavailable');
    let catalogReads = 0;
    const query = localQuery(database);
    assert.throws(() => checkCommerceD1((sql) => {
      if (/\bFROM sqlite_(?:schema|master)\b/i.test(sql)) {
        catalogReads += 1;
        throw failure;
      }
      return query(sql);
    }), (error) => error === failure);
    assert.equal(catalogReads, 1);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker reloads its schema catalog between invocations', () => {
  const database = currentDatabase(false);
  try {
    let catalogReads = 0;
    const query: CheckCommerceD1Query = (sql) => {
      if (/\bFROM sqlite_(?:schema|master)\b/i.test(sql)) catalogReads += 1;
      return localQuery(database)(sql);
    };
    checkCommerceD1(query);
    database.exec('DROP INDEX commerce_preorder_inventory_buyer');
    assert.throws(() => checkCommerceD1(query), schemaError('commerce_preorder_inventory_buyer'));
    assert.equal(catalogReads, 2);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker keeps schema loading behind integrity and deployment preconditions', () => {
  const database = rawDatabase(13);
  try {
    let catalogReads = 0;
    const query: CheckCommerceD1Query = (sql) => {
      if (/\bFROM sqlite_(?:schema|master)\b/i.test(sql)) catalogReads += 1;
      return localQuery(database)(sql);
    };
    assert.throws(() => checkCommerceD1((sql) => sql === 'PRAGMA quick_check'
      ? [{ quick_check: 'invalid' }] : query(sql)), /Commerce D1 quick check failed/);
    assert.throws(() => checkCommerceD1((sql) => sql === 'PRAGMA foreign_key_check'
      ? [{ table: 'commerce_preorder_claims', rowid: 1, parent: 'commerce_preorder_orders', fkid: 0 }] : query(sql)),
    /Commerce D1 foreign-key check failed/);
    assert.throws(() => checkCommerceD1(query, { forDeployment: true }), latestMigrationError);
    database.exec("UPDATE d1_migrations SET name = 'unexpected.sql' WHERE id = 1");
    assert.throws(() => checkCommerceD1(query), latestMigrationError);
    assert.equal(catalogReads, 0);
  } finally {
    database.close();
  }
});

test('Commerce D1 schema catalog preserves SQLite trigger inventory matching', () => {
  const database = currentDatabase(false);
  try {
    database.exec(`CREATE TRIGGER COMMERCEaunexpected BEFORE INSERT ON commerce_documents
      BEGIN SELECT 1; END`);
    assert.throws(() => checkCommerceD1(localQuery(database)), /Commerce D1 trigger inventory is invalid/);
  } finally {
    database.close();
  }
});

test('pack-status outbox schema checks reject missing and weakened indexes and write guards', () => {
  for (const [type, name] of [
    ['INDEX', 'commerce_pack_status_outbox_due'],
    ['TRIGGER', 'commerce_pack_status_outbox_update_guard'],
    ['TRIGGER', 'commerce_pack_status_legacy_update_fence'],
    ['TRIGGER', 'commerce_pack_status_control_update_guard'],
  ]) {
    const database = currentDatabase(false);
    try {
      database.exec(`DROP ${type} ${name}`);
      const error = schemaError(name);
      assert.throws(() => checkCommerceD1(localQuery(database)), error);
      database.exec(type === 'INDEX'
        ? `CREATE INDEX ${name} ON commerce_pack_status_outbox (parent_path)`
        : `CREATE TRIGGER ${name} BEFORE UPDATE ON commerce_pack_status_outbox BEGIN SELECT 1; END`);
      assert.throws(() => checkCommerceD1(localQuery(database)), error);
    } finally {
      database.close();
    }
  }
});

test('pack-status outbox checks accept authoritative state without frozen markers', () => {
  const database = currentPackStatusDatabase();
  try {
    const query = localQuery(database);
    const paused = checkCommerceD1(query, { forDeployment: true });
    assert.equal(paused.packStatusOutboxMode, 'table');
    assert.equal(paused.packStatusOutboxPreparation, 'ready');
    assert.equal(paused.packStatusOutboxRows, 1);
    resumeDatabase(database);
    database.exec(`UPDATE commerce_pack_status_outbox SET state = 'completed', next_attempt_at_ms = NULL,
      completed_at_ms = updated_at_ms + 1, updated_at_ms = updated_at_ms + 1, revision = revision + 1`);
    assert.equal(checkCommerceD1(query, { forDeployment: true }).packStatusOutboxMode, 'table');
    assert.equal(JSON.parse(String(query('SELECT document_json FROM commerce_documents')[0].document_json))
      .packStatusProjectionState, undefined);
  } finally { database.close(); }
});
test('active pack-status checks reject frozen markers and allow unmarked historical parents', () => {
  const database = currentPackStatusDatabase();
  try {
    database.exec('DELETE FROM commerce_pack_status_outbox');
    const query = localQuery(database);
    const expectedError = /Commerce D1 contains frozen pack-status metadata: drops\/card_nft_2\/deliveryOrders\/1/;
    const unmarked = { deliveryId: 1, dropId: 'card_nft_2', status: 'ready_to_ship', items: [{ kind: 'box' }] };
    const withFields = (fields: Record<string, unknown>): CheckCommerceD1Query => (sql) => query(sql).map((row) =>
      sql.startsWith('SELECT document.document_path, document.document_kind,')
        ? { ...row, document_json: JSON.stringify({ ...unmarked, ...fields }) } : row);
    for (const field of [
      'packStatusProjectionState', 'packStatusProjectionNextAttemptAtMs', 'packStatusProjectionFailureCount',
      'packStatusProjectionCompletedAt', 'packStatusProjectionFailedAt', 'packStatusProjectionLastErrorCode',
    ]) {
      assert.throws(() => checkCommerceD1(withFields({ [field]: null })), expectedError);
    }
    assert.equal(checkCommerceD1(withFields({})).packStatusOutboxRows, 0);
  } finally {
    database.close();
  }
});

test('pack-status outbox checker rejects malformed current rows without legacy source markers', () => {
  const database = currentPackStatusDatabase();
  try {
    const query = localQuery(database);
    for (const corruption of [{ failure_count: -1 }, { generation: 'invalid' }, { revision: 0 }]) {
      assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) =>
        sql.startsWith('SELECT outbox.*,') && sql.includes('FROM commerce_pack_status_outbox AS outbox') ? { ...row, ...corruption } : row)),
      /Invalid pack-status outbox/);
    }
    assert.equal(checkCommerceD1((sql) => query(sql).map((row) =>
      sql.startsWith('SELECT outbox.*,') && sql.includes('FROM commerce_pack_status_outbox AS outbox')
        ? { ...row, failure_count: 3, revision: 2, updated_at_ms: Number(row.updated_at_ms) + 1 } : row)).packStatusOutboxRows, 1);
  } finally { database.close(); }
});

test('Commerce D1 checker rejects every frozen notification and checkout field including null', () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    for (const [kind, fields, error] of [
      ['delivery_order', LEGACY_NOTIFICATION_FIELDS, /frozen notification metadata/],
      ['stripe_checkout', STRIPE_CHECKOUT_STATE_FIELDS, /frozen Stripe checkout metadata/],
    ] as const) {
      for (const field of fields) assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) =>
        sql.startsWith('SELECT document.document_path, document.document_kind,') && row.document_kind === kind
          ? { ...row, document_json: JSON.stringify({ ...JSON.parse(String(row.document_json)), [field]: null }) } : row)), error);
    }
    assert.doesNotThrow(() => checkCommerceD1(query));
  } finally { database.close(); }
});
test('pack-status outbox checker rejects invalid controls, orphan rows, and malformed retry state', () => {
  const database = currentPackStatusDatabase();
  try {
    const query = localQuery(database);
    for (const changes of [
      { storage_mode: 'unknown' }, { storage_mode: 'table', preparation_state: 'idle' },
      { source_documents_revision: null }, { prepared_at_ms: null }, { singleton: 2 },
    ]) {
      assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) =>
        sql === 'SELECT * FROM commerce_pack_status_outbox_control' ? { ...row, ...changes } : row)),
      /Pack-status outbox control is invalid/);
    }
    assert.throws(() => checkCommerceD1((sql) => sql === 'SELECT * FROM commerce_pack_status_outbox_control'
      ? [] : query(sql)), /Pack-status outbox control is invalid/);
    assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) =>
      sql.startsWith('SELECT outbox.*,') && sql.includes('FROM commerce_pack_status_outbox AS outbox')
        ? { ...row, parent_document_path: 'drops/card_nft_2/deliveryOrders/999' } : row)),
    /Pack-status outbox parent identity is invalid/);
    assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) =>
      sql.startsWith('SELECT outbox.*,') && sql.includes('FROM commerce_pack_status_outbox AS outbox')
        ? { ...row, next_attempt_at_ms: null } : row)), /Invalid pack-status outbox/);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects every inactive control state for inspection and deployment', () => {
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    for (const table of CONTROL_TABLES) {
      for (const state of [
        { storage_mode: 'legacy', preparation_state: 'idle' },
        { storage_mode: 'legacy', preparation_state: 'preparing' },
        { storage_mode: 'legacy', preparation_state: 'ready' },
        { storage_mode: 'table', preparation_state: 'preparing' },
        { source_documents_revision: 1 }, { prepared_at_ms: null },
      ]) {
        const invalid: CheckCommerceD1Query = (sql) => query(sql).map((row) =>
          sql === `SELECT * FROM ${table}` ? { ...row, ...state } : row);
        assert.throws(() => checkCommerceD1(invalid), /control is invalid/, `${table}: ${JSON.stringify(state)}`);
        assert.throws(() => checkCommerceD1(invalid, { forDeployment: true }), /control is invalid/);
      }
    }
  } finally { database.close(); }
});
test('pack-status outbox query plan must search by drop and due time without a temporary sort', () => {
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    const sql = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(packStatusOutboxDueQuery({
      dropId: 'drop', dueAtMs: 1, limit: 4,
    }))}`;
    for (const plan of [
      [{ detail: 'SCAN commerce_pack_status_outbox USING INDEX commerce_pack_status_outbox_due' }],
      [{ detail: 'SEARCH commerce_pack_status_outbox USING INDEX commerce_pack_status_outbox_due (drop_id=?)' }],
      [...query(sql), { detail: 'USE TEMP B-TREE FOR ORDER BY' }],
    ]) {
      assert.throws(() => checkCommerceD1((requested) => requested === sql ? plan : query(requested)),
        /does not search commerce_pack_status_outbox_due|does not seek the full drop-due prefix|uses a temporary B-tree/);
    }
  } finally {
    database.close();
  }
});

test('Commerce D1 checker validates chargeback history independently of commerce documents', () => {
  const database = currentDatabase(false);
  try {
    database.prepare(`INSERT INTO stripe_order_disputes VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(1, 'cs_live_history', 'du_history', 'retired_drop', 'ch_history', 'pi_history', 1, 2);
    assert.doesNotThrow(() => checkCommerceD1(localQuery(database)));
    database.exec('DROP INDEX stripe_order_disputes_drop_session');
    assert.throws(() => checkCommerceD1(localQuery(database)), schemaError('stripe_order_disputes_drop_session'));
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects mismatched Stripe mode without recording a successful migration audit', () => {
  const database = currentDatabase(false);
  try {
    database.prepare(`INSERT INTO stripe_order_disputes VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(1, 'cs_test_history', 'du_history', 'drop', 'ch_history', 'pi_history', 1, 2);
    const query = localQuery(database);
    assert.throws(() => checkCommerceD1(query, { recordMigrationAudit: true }), /chargeback history identity is invalid/);
    assert.equal(query('SELECT pending_attempt IS NOT NULL AS pending FROM commerce_migration_audit')[0].pending, 1);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker still requires initialized inventory after storage is ready', () => {
  const uninitialized = rawDatabase();
  try {
    assert.throws(() => checkCommerceD1(localQuery(uninitialized)), /requires initialized figure inventory/);
    assert.throws(() => checkCommerceD1(localQuery(uninitialized), { forDeployment: true }), /requires initialized figure inventory/);
  } finally { uninitialized.close(); }
  const database = currentDatabase(false);
  try {
    assert.deepEqual(checkCommerceD1(localQuery(database)), {
      authorityState: 'paused', authorityRevision: 2, inventoryMode: 'rows',
      notificationOutboxMode: 'table', notificationOutboxPreparation: 'ready', notificationOutboxGroups: 0,
      notificationOutboxFailures: [], receiptClaimFailureOutboxRows: 0, receiptClaimFailureOutboxStates: [],
      stripeCheckoutStateMode: 'table', stripeCheckoutStatePreparation: 'ready',
      stripeCheckoutStateRows: 0, packStatusOutboxMode: 'table', packStatusOutboxPreparation: 'ready',
      packStatusOutboxRows: 0, deliveryRecoveryStateMode: 'table', deliveryRecoveryStatePreparation: 'ready',
      deliveryRecoveryStateRows: 0, inventoryDrops: inventoryDropConfigs().length, availableDudes: fixtureAvailableDudes(),
      authoritativeDocuments: 0, deliveryOwnerRevisions: 0, documentPathRevisions: 0, kindCounts: {},
    });
  } finally { database.close(); }
});

test('Commerce D1 checker rejects a weakened manual-review cursor index', () => {
  const database = currentDatabase(false);
  try {
    database.exec(`DROP INDEX commerce_stripe_checkouts_manual_review_cursor;
      CREATE INDEX commerce_stripe_checkouts_manual_review_cursor ON commerce_documents (document_path)`);
    assert.throws(() => checkCommerceD1(localQuery(database)), schemaError('commerce_stripe_checkouts_manual_review_cursor'));
  } finally {
    database.close();
  }
});

test('receipt Workflow readiness checks retain indexed searches before any operations exist', () => {
  const database = currentDatabase();
  try {
    database.exec(`DELETE FROM sqlite_stat1 WHERE idx = 'commerce_receipt_claim_workflow_operation';
      INSERT INTO sqlite_stat1 (tbl, idx, stat) VALUES ('commerce_documents', 'commerce_receipt_claim_workflow_operation', '1000000 1000000');
      ANALYZE sqlite_schema;`);
    assert.doesNotThrow(() => checkCommerceD1(localQuery(database)));
  } finally { database.close(); }
});

for (const index of ['commerce_receipt_claim_workflow_operation', 'commerce_receipt_claim_workflow_due']) {
  test(`Commerce D1 checker rejects a weakened ${index}`, () => {
    const database = currentDatabase(false);
    try {
      database.exec(`DROP INDEX ${index}; CREATE INDEX ${index} ON commerce_documents (document_path)`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(index));
    } finally {
      database.close();
    }
  });
}

for (const index of ['commerce_delivery_orders_shipment_cursor', 'commerce_delivery_orders_shipment_session']) {
  test(`Commerce D1 checker rejects a weakened ${index}`, () => {
    const database = currentDatabase(false);
    try {
      database.exec(`DROP INDEX ${index}; CREATE INDEX ${index} ON commerce_documents (document_path)`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(index));
    } finally {
      database.close();
    }
  });
}

test('Commerce D1 checker rejects shipment scans, partial cursor seeks, and temporary sorts', () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    const owner = '11111111111111111111111111111111';
    const sql = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(shipmentHistoryPageQuery({ owner, limit: 51,
      startAfter: { version: 1, owner, sortAtMs: 1, documentPath: 'drops/drop/deliveryOrders/1' } }))}`;
    const plan = query(sql);
    for (const replacement of [
      [{ detail: 'SCAN commerce_documents USING INDEX commerce_delivery_orders_shipment_cursor' }],
      [{ detail: 'SEARCH commerce_documents USING INDEX commerce_delivery_orders_shipment_cursor (owner=?)' }],
      [...plan, { detail: 'USE TEMP B-TREE FOR ORDER BY' }],
    ]) {
      assert.throws(() => checkCommerceD1((requestedSql) => requestedSql === sql ? replacement : query(requestedSql)),
        /does not search commerce_delivery_orders_shipment_cursor|does not seek the full cursor|uses a temporary B-tree/);
    }
    const presenceSql = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(shipmentPresenceQuery({ owner, stripeSessionIds: ['cs_cursor'] }))}`;
    assert.throws(() => checkCommerceD1((requestedSql) => requestedSql === presenceSql
      ? [{ detail: 'SEARCH commerce_documents USING INDEX commerce_delivery_orders_shipment_session (owner=?)' }]
      : query(requestedSql)), /does not search by owner and Stripe session/);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker requires full index seeks in both fulfillment visibility branches', context => {
  const database = currentDatabase();
  context.after(() => database.close());
  const query = localQuery(database);
  for (const target of [
    fulfillmentOrdersQuery({ dropId: 'drop', visibility: 'all', limit: 1001,
      startAfter: { processedAt: { seconds: 1, nanos: 1 }, documentPath: 'drops/drop/deliveryOrders/1' } }),
    fulfillmentOrdersQuery({ dropIds: ['drop', 'drop_b'], visibility: 'all', limit: 1001, includeUndated: true,
      startAfter: { processedAt: { seconds: 1, nanos: 1 }, documentPath: 'drops/drop/deliveryOrders/1' } }),
    fulfillmentFigureInputsQuery('little_swag_boxes'),
  ]) {
    const sql = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(target)}`;
    const plan = query(sql);
    const branch = plan.find(row => String(row.detail).includes('commerce_delivery_orders_visibility_cursor'));
    assert.ok(branch);
    branch.detail = 'SEARCH commerce_documents USING INDEX commerce_delivery_orders_visibility_cursor (drop_id=?)';
    assert.throws(() => checkCommerceD1(requested => requested === sql ? plan : query(requested)),
      /does not seek each visibility and cursor range/);
  }
});

test('Commerce D1 checker rejects fulfillment scans, partial cursor seeks, and temporary sorts', () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    for (const startAfter of [undefined, {
      processedAt: { seconds: 1, nanos: 1 },
      documentPath: 'drops/drop/deliveryOrders/1',
    }]) {
      const sql = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(fulfillmentOrdersQuery({
        dropId: 'drop', limit: 1001, startAfter,
      }))}`;
      const plan = query(sql);
      const searches = plan.filter((row) => String(row.detail).startsWith(
        'SEARCH commerce_documents USING INDEX commerce_documents_drop_processed_cursor ',
      ));
      assert.equal(searches.length, startAfter ? 2 : 1);
      const replacements = [
        [...plan, { detail: 'USE TEMP B-TREE FOR ORDER BY' }],
        ...searches.map((search) => plan.map((row) => row === search
          ? { ...row, detail: String(row.detail).replace(/^SEARCH /, 'SCAN ') } : row)),
        ...(startAfter ? searches.map((search) => plan.map((row) => row === search
          ? { ...row, detail: 'SEARCH commerce_documents USING INDEX commerce_documents_drop_processed_cursor (document_kind=? AND drop_id=? AND status=?)' }
          : row)) : []),
      ];
      for (const replacement of replacements) {
        assert.throws(() => checkCommerceD1((requestedSql) => requestedSql === sql ? replacement : query(requestedSql)),
          /does not search commerce_documents_drop_processed_cursor|does not seek the full cursor|does not search the null-timestamp tail|uses a temporary B-tree/);
      }
    }
  } finally {
    database.close();
  }
});

for (const index of [
  'commerce_delivery_orders_buyer_notifications_pending',
  'commerce_delivery_orders_shipper_notifications_pending',
  'commerce_delivery_orders_buyer_notifications_pending_owner_path',
  'commerce_delivery_orders_shipper_notifications_pending_owner_path',
  'commerce_ready_notifications_due',
  'commerce_stripe_terminal_notifications_due',
]) {
  test(`Commerce D1 checker rejects retired index ${index} after migration 0014`, () => {
    const database = currentDatabase(false);
    try {
      database.exec(`CREATE INDEX ${index} ON commerce_documents (document_path)`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(index));
    } finally {
      database.close();
    }
  });
}

for (const mutation of [
  "UPDATE d1_migrations SET name = '0014_unexpected.sql' WHERE id = 14",
  'DELETE FROM d1_migrations WHERE id = 4',
  "INSERT INTO d1_migrations (name) VALUES ('0015_unexpected.sql')",
  `UPDATE d1_migrations SET id = -1 WHERE id = 1;
    UPDATE d1_migrations SET id = 1 WHERE id = 2;
    UPDATE d1_migrations SET id = 2 WHERE id = -1`,
  "INSERT INTO d1_migrations (name) VALUES ('9999_future.sql')",
]) {
  test(`Commerce D1 checker rejects migration history mutation: ${mutation}`, () => {
    const database = currentDatabase(false);
    try {
      database.exec(mutation);
      const query = localQuery(database);
      let catalogReads = 0;
      assert.throws(() => checkCommerceD1((sql) => {
        if (/\bFROM sqlite_(?:schema|master)\b/i.test(sql)) catalogReads += 1;
        return query(sql);
      }), /schema baseline is invalid|requires the latest migration/);
      assert.equal(catalogReads, 0);
    } finally {
      database.close();
    }
  });
}

test('Commerce D1 checker rejects legacy inventory for inspection and deployment', () => {
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    const legacy: CheckCommerceD1Query = (sql) => query(sql).map((row) =>
      sql === 'SELECT * FROM commerce_authority_control' ? { ...row, dude_inventory_mode: 'legacy' } : row);
    assert.throws(() => checkCommerceD1(legacy), /requires initialized figure inventory/);
    assert.throws(() => checkCommerceD1(legacy, { forDeployment: true }), /requires initialized figure inventory/);
  } finally { database.close(); }
});

test('Commerce readiness and full audit reject the same inventory header drift', async () => {
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    const configs = inventoryDropConfigs();
    const sparse = configs.find(config => config.inventoryManifest)!;
    const regular = configs.find(config => !config.inventoryManifest)!;
    for (const [dropId, patch, readinessError, auditError = readinessError] of [
      [regular.dropId, { ready: 2 }, /differs from the registry/, /inventory state is invalid/],
      [regular.dropId, { available_count: 1, sampled_available: 1, assigned_count: regular.maxDudeId, sampled_assigned: regular.maxDudeId },
        /inventory counts are invalid/, /inventory sampling counts are invalid/],
      [regular.dropId, { manifest_sha256: '0'.repeat(64) }, /unconfigured inventory manifest/],
      [sparse.dropId, { initialized_at_ms: -1 }, /inventory initialization timestamp is invalid/],
      [sparse.dropId, { completed_at_ms: -1 }, /inventory completion timestamp is invalid/],
      [sparse.dropId, { eligible_card_ids_json: JSON.stringify(sparse.inventoryManifest!.cardIds.toReversed()) },
        /inventory manifest header is invalid/, /committed inventory manifest is invalid/],
    ] as const) {
      const altered: CheckCommerceD1Query = sql => query(sql).map(row =>
        sql.startsWith('SELECT inventory.*') && row.drop_id === dropId ? { ...row, ...patch } : row);
      await assert.rejects(checkCommerceReadiness(altered), readinessError);
      assert.throws(() => checkCommerceD1(altered), auditError);
    }
  } finally { database.close(); }
});

test('Commerce D1 deployment audit validates committed sparse manifests during concurrent allocation', () => {
  const dropId = 'mi_note_sparse_audit_fixture';
  DEPLOYMENT_DROPS[dropId] = {
    ...miNoteDropFixture(), dropId, maxSupply: 2,
    inventoryManifest: { sha256: 'a'.repeat(64), cardIds: [2, 3, 1401, 1430] },
  };
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    assert.equal(checkCommerceD1(query).inventoryDrops, inventoryDropConfigs().length);
    for (const mutate of [
      (row: Record<string, unknown>) => { row.manifest_sha256 = 'b'.repeat(64); },
      (row: Record<string, unknown>) => { row.initialization_generation = 'wrong'; },
      (row: Record<string, unknown>) => { row.completed_at_ms = null; },
      (row: Record<string, unknown>) => { row.eligible_card_ids_json = '[1,3,1401,1430]'; },
      (row: Record<string, unknown>) => { row.invalid_manifest_available_count = 1; },
    ]) {
      assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => {
        if (sql.startsWith('SELECT inventory.*') && row.drop_id === dropId) mutate(row);
        return row;
      })), /inventory manifest|exactly match/);
    }
    const insertGuard = String(query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_available_dude_insert_guard'")[0].sql);
    database.exec('DROP TRIGGER commerce_available_dude_insert_guard');
    database.prepare('INSERT INTO commerce_available_dudes VALUES (?, 1, 4)').run(dropId);
    database.exec(insertGuard);
    assert.throws(() => checkCommerceD1(query), /exactly match the inventory manifest/);
    pauseDatabase(database);
    database.prepare('DELETE FROM commerce_available_dudes WHERE drop_id = ? AND dude_id = 1').run(dropId);
    resumeDatabase(database);
    let assignedAfterSnapshot = false;
    const result = checkCommerceD1((sql) => {
      const rows = query(sql);
      if (!assignedAfterSnapshot && sql.startsWith('SELECT inventory.*')) {
        assignedAfterSnapshot = true;
        database.exec('BEGIN');
        database.prepare(`INSERT INTO commerce_documents (
          document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
        ) VALUES (?, 'dude_assignment', ?, '2', ?, 1, ?, ?)`).run(
          `drops/${dropId}/dudeAssignments/2`, dropId,
          JSON.stringify({ dudeId: 2, boxAssetId: 'assigned-after-audit-read', inventoryGeneration: FIXTURE_GENERATION }),
          FIXTURE_TIME, FIXTURE_TIME,
        );
        database.exec('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1, updated_at_ms = updated_at_ms + 1; COMMIT');
      }
      return rows;
    });
    assert.equal(assignedAfterSnapshot, true);
    assert.equal(result.authorityState, 'd1');
    assert.equal(checkCommerceD1(query).inventoryDrops, inventoryDropConfigs().length);
  } finally {
    database.close();
    delete DEPLOYMENT_DROPS[dropId];
  }
});

test('Commerce audit rejects stale inventory masks, counts and assignment generations', t => {
  const database = currentDatabase(false);
  t.after(() => database.close());
  const query = localQuery(database);
  const manifest = inventoryDropConfigs().find(config => config.inventoryManifest)!;
  const id = manifest.inventoryManifest!.cardIds[0];
  resumeDatabase(database);
  database.exec('BEGIN');
  database.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
  ) VALUES (?, 'dude_assignment', ?, ?, ?, 1, ?, ?)`).run(
    `drops/${manifest.dropId}/dudeAssignments/${id}`, manifest.dropId, String(id),
    JSON.stringify({ dudeId: id, boxAssetId: 'box', inventoryGeneration: FIXTURE_GENERATION }), FIXTURE_TIME, FIXTURE_TIME);
  database.exec('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1, updated_at_ms = updated_at_ms + 1; COMMIT');
  checkCommerceD1(query);
  const corrupt = (triggers: string[], sql: string, expected: RegExp) => {
    database.exec('SAVEPOINT corrupt');
    try {
      const saved = triggers.map(name =>
        String(database.prepare("SELECT sql FROM sqlite_schema WHERE type = 'trigger' AND name = ?").get(name)!.sql));
      for (const name of triggers) database.exec(`DROP TRIGGER ${name}`);
      database.prepare(sql).run(manifest.dropId);
      database.exec('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1, updated_at_ms = updated_at_ms + 1');
      for (const trigger of saved) database.exec(trigger);
      assert.throws(() => checkCommerceD1(query), expected);
    } finally {
      database.exec('ROLLBACK TO corrupt; RELEASE corrupt');
    }
  };
  corrupt(['commerce_inventory_word_update_guard'],
    'UPDATE commerce_inventory_words SET mapped = available - mapped WHERE drop_id = ? AND word = 0', /sampling masks/);
  corrupt(['commerce_inventory_word_insert_guard'],
    'INSERT INTO commerce_inventory_words VALUES (?, 999, 0, 0, 0, 0)', /sampling masks/);
  corrupt(['commerce_inventory_sampling_update_guard'],
    'UPDATE commerce_inventory_sampling SET assigned_count = 0 WHERE drop_id = ?', /sampling counts/);
  corrupt(['commerce_dude_assignment_update_guard', 'commerce_inventory_manifest_assignment_update_guard'],
    `UPDATE commerce_documents SET document_json = json_set(document_json, '$.inventoryGeneration', 'wrong'),
       version = version + 1 WHERE drop_id = ? AND document_kind = 'dude_assignment'`, /assignment generation/);
});

test('Commerce D1 checker rejects duplicate marker owners that hide an inconsistent box assignment', () => {
  const database = currentDatabase(false, 54);
  try {
    resumeDatabase(database);
    const config = inventoryDropConfigs().find((value) => value.inventoryManifest)!;
    const [orphan, ...assigned] = config.inventoryManifest!.cardIds.slice(0, config.itemsPerBox + 1);
    const insert = database.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
    ) VALUES (?, ?, ?, ?, ?, 1, ?, ?)`);
    database.exec('BEGIN');
    for (const id of [orphan, ...assigned]) {
      const json = id === orphan
        ? `{"dudeId":${id},"boxAssetId":"missing","boxAssetId":"box","inventoryGeneration":"${FIXTURE_GENERATION}"}`
        : JSON.stringify({ dudeId: id, boxAssetId: 'box', inventoryGeneration: FIXTURE_GENERATION });
      insert.run(`drops/${config.dropId}/dudeAssignments/${id}`, 'dude_assignment', config.dropId, String(id),
        json, FIXTURE_TIME, FIXTURE_TIME);
    }
    insert.run(`drops/${config.dropId}/boxAssignments/box`, 'box_assignment', config.dropId, 'box',
      JSON.stringify({ dudeIds: assigned }), FIXTURE_TIME, FIXTURE_TIME);
    database.exec(`UPDATE commerce_authority_control SET documents_revision = documents_revision + 1,
      updated_at_ms = updated_at_ms + 1; COMMIT`);
    applyMigrations(database, commerceMigrations.slice(54));
    assert.throws(() => checkCommerceD1(localQuery(database)), /invalid figure marker/);
  } finally { database.close(); }
});

test('Commerce D1 checker rejects native mode with missing or unready inventory', () => {
  const database = currentDatabase(false);
  try {
    const config = seedInventory(database);
    database.exec("UPDATE commerce_authority_control SET dude_inventory_mode = 'rows' WHERE singleton = 1");
    const updateGuard = String(database.prepare(`SELECT sql FROM sqlite_schema
      WHERE name = 'commerce_inventory_drop_update_guard'`).get()!.sql);
    database.exec('DROP TRIGGER commerce_inventory_drop_update_guard');
    database.prepare('UPDATE commerce_inventory_drops SET ready = 0 WHERE drop_id = ?').run(config.dropId);
    database.exec(updateGuard);
    assert.throws(() => checkCommerceD1(localQuery(database)), /inventory initialization is incomplete/);
    assert.throws(() => checkCommerceD1(localQuery(database), { forDeployment: true }), /inventory initialization is incomplete/);
    database.prepare('DELETE FROM commerce_inventory_drops WHERE drop_id = ?').run(config.dropId);
    assert.throws(() => checkCommerceD1(localQuery(database)), /inventory initialization is incomplete/);
    assert.throws(() => checkCommerceD1(localQuery(database), { forDeployment: true }), /inventory initialization is incomplete/);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects inventory configuration drift', () => {
  const database = currentDatabase(false);
  try {
    const config = seedInventory(database);
    const updateGuard = String(database.prepare(`SELECT sql FROM sqlite_schema
      WHERE name = 'commerce_inventory_drop_update_guard'`).get()!.sql);
    database.exec('DROP TRIGGER commerce_inventory_drop_update_guard');
    database.prepare("UPDATE commerce_inventory_drops SET drop_family = 'wrong-family' WHERE drop_id = ?")
      .run(config.dropId);
    database.exec(updateGuard);
    assert.throws(() => checkCommerceD1(localQuery(database)), /inventory state is invalid/);
  } finally {
    database.close();
  }
});

for (const column of ['dude_id', 'pool_position'] as const) {
  test(`Commerce D1 checker rejects out-of-range inventory ${column}`, () => {
    const database = currentDatabase(false);
    try {
      const config = inventoryDropConfigs()[0];
      const guard = String(database.prepare("SELECT sql FROM sqlite_schema WHERE name = 'commerce_available_dude_update_guard'").get()!.sql);
      database.exec('DROP TRIGGER commerce_available_dude_update_guard');
      database.prepare(`UPDATE commerce_available_dudes SET ${column} = ? WHERE drop_id = ?`)
        .run(config.maxDudeId + 1, config.dropId);
      database.exec(guard);
      assert.throws(() => checkCommerceD1(localQuery(database)), /inventory state is invalid/);
    } finally { database.close(); }
  });
}

test('Commerce D1 checker rejects figures that are both available and assigned', () => {
  const database = currentDatabase(false);
  try {
    const config = seedInventory(database);
    database.exec(`UPDATE commerce_authority_control SET dude_inventory_mode = 'rows' WHERE singleton = 1;
      UPDATE commerce_authority_control
      SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1;
      BEGIN IMMEDIATE`);
    database.prepare(`INSERT INTO commerce_documents (
      document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
    ) VALUES (?, 'dude_assignment', ?, '1', ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
      .run(`drops/${config.dropId}/dudeAssignments/1`, config.dropId, JSON.stringify({
        dudeId: 1,
        boxAssetId: 'box',
        inventoryGeneration: '00000000-0000-4000-8000-000000000408',
      }));
    database.exec(`UPDATE commerce_authority_control SET documents_revision = documents_revision + 1,
      updated_at_ms = updated_at_ms + 1 WHERE singleton = 1; COMMIT`);
    const insertGuard = String(database.prepare(`SELECT sql FROM sqlite_schema
      WHERE name = 'commerce_available_dude_insert_guard'`).get()!.sql);
    database.exec('DROP TRIGGER commerce_available_dude_insert_guard');
    database.prepare('INSERT INTO commerce_available_dudes (drop_id, dude_id, pool_position) VALUES (?, 1, 0)')
      .run(config.dropId);
    database.exec(insertGuard);
    assert.throws(() => checkCommerceD1(localQuery(database)), /inventory state is invalid/);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a weakened native inventory trigger', () => {
  const database = currentDatabase(false);
  try {
    database.exec(`DROP TRIGGER commerce_dude_pool_insert_fence;
      CREATE TRIGGER commerce_dude_pool_insert_fence BEFORE INSERT ON commerce_documents
      BEGIN SELECT 1; END`);
    assert.throws(() => checkCommerceD1(localQuery(database)), schemaError('commerce_dude_pool_insert_fence'));
  } finally {
    database.close();
  }
});

test('Commerce D1 checker accepts the Workflow index after upgrading with existing statistics', () => {
  const database = currentDatabase();
  try {
    database.exec(`DROP INDEX commerce_admin_irl_redeem_workflow_operation;
      BEGIN IMMEDIATE;
      INSERT INTO commerce_documents (
        document_path, document_kind, drop_id, document_id, document_json,
        version, create_time, update_time
      ) VALUES (
        'drops/drop/adminIrlRedeemRequests/workflow', 'admin_irl_redeem_request', 'drop', 'workflow',
        '{"workflowFinalizeV1":{"operationId":"airf-v1-${'a'.repeat(64)}"}}',
        1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z'
      );
      UPDATE commerce_authority_control
      SET documents_revision = documents_revision + 1, updated_at_ms = updated_at_ms + 1
      WHERE singleton = 1;
      COMMIT;
      ANALYZE commerce_documents;`);

    database.exec(readFileSync(
      new URL('../../cloud/workers/api/commerce-migrations/0008_admin_irl_redeem_workflow_operation.sql', import.meta.url),
      'utf8',
    ));

    assert.equal(checkCommerceD1(localQuery(database)).authoritativeDocuments, 514);
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a future document-path revision', () => {
  const database = currentDatabase();
  try {
    database.exec(`UPDATE commerce_document_path_revisions
      SET revision = revision + 1
      WHERE document_path = 'claimCodes/HEALTHY'`);
    assert.throws(
      () => checkCommerceD1(localQuery(database)),
      /Commerce D1 contains noncanonical schema or identity state/,
    );
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a missing live document-path revision', () => {
  const database = currentDatabase();
  try {
    const deleteGuardSql = String(database.prepare(`SELECT sql FROM sqlite_schema
      WHERE type = 'trigger' AND name = 'commerce_document_path_revision_delete_guard'`).get()!.sql);
    database.exec(`DROP TRIGGER commerce_document_path_revision_delete_guard;
      DELETE FROM commerce_document_path_revisions
      WHERE document_path = 'claimCodes/HEALTHY';
      ${deleteGuardSql}`);
    assert.throws(
      () => checkCommerceD1(localQuery(database)),
      /Commerce D1 contains noncanonical schema or identity state/,
    );
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a malformed Stripe reconciliation index', () => {
  const database = currentDatabase();
  try {
    database.exec(`DROP INDEX commerce_stripe_checkout_state_reconciliation_due;
      CREATE INDEX commerce_stripe_checkout_state_reconciliation_due
      ON commerce_stripe_checkout_state (document_path)`);
    assert.throws(
      () => checkCommerceD1(localQuery(database)),
      schemaError('commerce_stripe_checkout_state_reconciliation_due'),
    );
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a missing or malformed due ready-notification index', () => {
  const database = currentDatabase();
  try {
    database.exec('DROP INDEX commerce_notification_outbox_family_due');
    assert.throws(() => checkCommerceD1(localQuery(database)), schemaError('commerce_notification_outbox_family_due'));
    database.exec('CREATE INDEX commerce_notification_outbox_family_due ON commerce_notification_outbox (parent_path)');
    assert.throws(() => checkCommerceD1(localQuery(database)), schemaError('commerce_notification_outbox_family_due'));
  } finally { database.close(); }
});
test('Commerce D1 checker rejects due ready-notification scans and temporary sorts', () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    for (const details of [
      ['SCAN outbox USING INDEX commerce_notification_outbox_family_due'],
      ['SEARCH outbox USING INDEX commerce_notification_outbox_family_due (family=? AND next_attempt_at_ms<?)', 'USE TEMP B-TREE FOR ORDER BY'],
    ]) {
      assert.throws(() => checkCommerceD1((sql) => {
        if (sql.includes('EXPLAIN QUERY PLAN') && sql.includes('INDEXED BY commerce_notification_outbox_family_due') && sql.includes("outbox.family = 'ready'")) {
          return details.map((detail) => ({ detail }));
        }
        return query(sql);
      }), /does not search commerce_notification_outbox_family_due|due ready-notification query plan uses a temporary B-tree/);
    }
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a malformed Stripe terminal-notification index', () => {
  const database = currentDatabase();
  try {
    database.exec(`DROP INDEX commerce_notification_outbox_stripe_due_at;
      CREATE INDEX commerce_notification_outbox_stripe_due_at ON commerce_notification_outbox_stripe_due (parent_path)`);
    assert.throws(() => checkCommerceD1(localQuery(database)), schemaError('commerce_notification_outbox_stripe_due_at'));
  } finally { database.close(); }
});
test('Commerce D1 checker rejects missing, malformed, or unique Stripe identity indexes', () => {
  for (const name of [
    'commerce_documents_stripe_payment_intent',
    'commerce_stripe_checkouts_session_id',
    'commerce_stripe_delivery_orders_session_id',
  ]) {
    const database = currentDatabase(false);
    try {
      const originalSql = String(database.prepare(`SELECT sql FROM sqlite_schema WHERE name = ?`).get(name)!.sql);
      database.exec(`DROP INDEX ${name}`);
      const expectedError = schemaError(name);
      assert.throws(() => checkCommerceD1(localQuery(database)), expectedError);
      database.exec(`CREATE INDEX ${name} ON commerce_documents (document_kind, document_path)`);
      assert.throws(() => checkCommerceD1(localQuery(database)), expectedError);
      database.exec(`DROP INDEX ${name}`);
      database.exec(originalSql.replace('CREATE INDEX', 'CREATE UNIQUE INDEX'));
      assert.throws(() => checkCommerceD1(localQuery(database)), expectedError);
    } finally {
      database.close();
    }
  }
});

for (const [scenario, deliveries, checkouts, linked] of [
  ['one Stripe checkout', 20, 1, true],
  ['one delivery order', 1, 20, true],
  ['no payment intents', 30, 3, false],
] as const) {
  test(`Commerce audit after 0054 retains Stripe identity searches with ${scenario}`, context => {
    const beforePartialIndexes = 53;
    const database = currentDatabase(false, beforePartialIndexes);
    context.after(() => database.close());
    resumeDatabase(database);
    const documents: FixtureDocument[] = Array.from({ length: 20 }, (_, i) => ({
      path: `claimCodes/ID${i}`, kind: 'claim_code', dropId: null, id: `ID${i}`, data: { status: 'unused' },
    }));
    for (let i = 0; i < deliveries; i++) documents.push({
      path: `drops/drop/deliveryOrders/${i}`, kind: 'delivery_order', dropId: 'drop', id: String(i),
      data: { status: 'ready_to_ship', ...(linked && i < checkouts
        ? { source: 'stripe_offchain', stripeCheckoutSessionId: `cs_live_${i}` } : {}) },
    });
    for (let i = 0; i < checkouts; i++) documents.push({
      path: `drops/drop/stripeCheckouts/cs_live_${i}`, kind: 'stripe_checkout', dropId: 'drop', id: `cs_live_${i}`,
      data: linked ? { status: 'fulfilled', stripePaymentIntentId: `pi_${i}` } : { status: 'created' },
    });
    insertDocuments(database, documents);
    applyMigrations(database, commerceMigrations.slice(beforePartialIndexes));
    const audit = checkCommerceD1(localQuery(database), { forDeployment: true, recordMigrationAudit: true });
    assert.deepEqual(audit.kindCounts, { claim_code: 20, delivery_order: deliveries, stripe_checkout: checkouts });
  });
}

test('Commerce D1 checker rejects Stripe identity scans and kind-only searches', () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    for (const [productionQuery, expectedSearches] of [
      [stripeChargebackLinkedSessionsQuery('pi_check'), ['commerce_documents_stripe_payment_intent (<expr>=?)']],
      [stripeChargebackMatchedDocumentsQuery('cs_live_check'), [
        'commerce_stripe_checkouts_session_id (document_id=?)',
        'commerce_stripe_delivery_orders_session_id (source=? AND <expr>=?)',
      ]],
    ] as const) {
      const sql = `EXPLAIN QUERY PLAN ${renderCommerceQuerySql(productionQuery)}`;
      const plan = query(sql);
      for (const expected of expectedSearches) {
        const search = plan.find(row => String(row.detail).startsWith('SEARCH ') && String(row.detail).includes(expected));
        assert.ok(search, `Missing Stripe identity search for ${expected}`);
        const detail = String(search.detail);
        for (const replacement of [
          'SCAN commerce_documents',
          detail.replace(/^SEARCH /, 'SCAN '),
          detail.replace(/\([^)]*\)$/, '(document_kind=?)'),
          detail.replace(/\([^)]*\)$/, '(source=?)'),
          'SEARCH commerce_documents USING INDEX commerce_documents_owner (document_kind=?)',
        ]) {
          assert.throws(() => checkCommerceD1((requestedSql) => {
            if (requestedSql !== sql) return query(requestedSql);
            return plan.map((row) => row === search ? { ...row, detail: replacement } : row);
          }), /does not search .* by Stripe identity/);
        }
      }
    }
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a missing Admin IRL Workflow operation index', () => {
  const database = currentDatabase();
  try {
    database.exec('DROP INDEX commerce_admin_irl_redeem_workflow_operation');
    assert.throws(
      () => checkCommerceD1(localQuery(database)),
      schemaError('commerce_admin_irl_redeem_workflow_operation'),
    );
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects a malformed Admin IRL Workflow operation index', () => {
  const database = currentDatabase();
  try {
    database.exec(`DROP INDEX commerce_admin_irl_redeem_workflow_operation;
      CREATE INDEX commerce_admin_irl_redeem_workflow_operation
      ON commerce_documents (document_path)
      WHERE document_kind = 'admin_irl_redeem_request'`);
    assert.throws(
      () => checkCommerceD1(localQuery(database)),
      schemaError('commerce_admin_irl_redeem_workflow_operation'),
    );
  } finally {
    database.close();
  }
});

test('Commerce D1 checker rejects weakened notification fences and outbox indexes', () => {
  for (const name of ['commerce_notification_legacy_update_fence', 'commerce_notification_outbox_control_update_guard', 'commerce_notification_outbox_family_due']) {
    const database = currentDatabase(false);
    try {
      const type = name.endsWith('_due') ? 'INDEX' : 'TRIGGER';
      database.exec(`DROP ${type} ${name}`);
      if (type === 'INDEX') database.exec(`CREATE INDEX ${name} ON commerce_notification_outbox (family)`);
      else database.exec(`CREATE TRIGGER ${name} BEFORE UPDATE ON commerce_documents BEGIN SELECT 1; END`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(name));
    } finally { database.close(); }
  }
});

test('Commerce D1 checker rejects missing or stale pending-owner lookup entries', () => {
  for (const corruption of ['missing', 'wrong-owner', 'terminal-row'] as const) {
    const database = currentDatabase();
    try {

      database.prepare(`INSERT INTO commerce_notification_outbox (
        parent_path, family, drop_id, generation, outcome, state, entries_json, revision,
        attempt_count, next_attempt_at_ms, claim_id, claim_expires_at_ms, retry_until_ms, created_at_ms, updated_at_ms, last_error_code
      ) VALUES ('drops/drop/deliveryOrders/16', 'ready', 'drop',
        '00000000-0000-4000-8000-000000000408', NULL, 'pending', ?, 1, 0, 0, NULL, NULL, 10000, 0, 0, NULL)`)
        .run(JSON.stringify([{ kind: 'buyer_order_received', jobId: '00000000-0000-4000-8000-000000000409',
          idempotencyKey: 'drop:16:order_received', state: 'pending' }]));
      assert.doesNotThrow(() => checkCommerceD1(localQuery(database)));
      if (corruption === 'missing') database.exec('DELETE FROM commerce_notification_outbox_pending_owners');
      else if (corruption === 'wrong-owner') database.exec("UPDATE commerce_notification_outbox_pending_owners SET owner = 'wrong-owner'");
      else {
        database.exec(`UPDATE commerce_notification_outbox SET state = 'queued', next_attempt_at_ms = NULL,
          entries_json = json_set(entries_json, '$[0].state', 'queued'), revision = revision + 1;
        INSERT INTO commerce_notification_outbox_pending_owners VALUES ('drops/drop/deliveryOrders/16', 'ready', 'stale-owner')`);
      }
      assert.throws(() => checkCommerceD1(localQuery(database)), /pending-owner lookup is inconsistent/);
    } finally { database.close(); }
  }
});

test('Commerce D1 checker rejects missing or stale Stripe due lookup entries', () => {
  for (const corruption of ['missing', 'wrong-due', 'terminal-row'] as const) {
    const database = currentDatabase();
    try {

      database.prepare(`INSERT INTO commerce_notification_outbox (
        parent_path, family, drop_id, generation, outcome, state, entries_json, revision,
        attempt_count, next_attempt_at_ms, claim_id, claim_expires_at_ms, retry_until_ms, created_at_ms, updated_at_ms, last_error_code
      ) VALUES ('drops/drop/stripeCheckouts/1', 'stripe_terminal', 'drop',
        '00000000-0000-4000-8000-000000000408', 'fulfilled', 'pending', ?, 1, 0, 0, NULL, NULL, 10000, 0, 0, NULL)`)
        .run(JSON.stringify([{ kind: 'buyer_order_received', jobId: '00000000-0000-4000-8000-000000000409',
          idempotencyKey: 'drop:1:order_received', state: 'pending' }]));
      assert.doesNotThrow(() => checkCommerceD1(localQuery(database)));
      if (corruption === 'missing') database.exec('DELETE FROM commerce_notification_outbox_stripe_due');
      else if (corruption === 'wrong-due') database.exec('UPDATE commerce_notification_outbox_stripe_due SET next_attempt_at_ms = 1');
      else {
        database.exec(`UPDATE commerce_notification_outbox SET state = 'queued', next_attempt_at_ms = NULL,
          entries_json = json_set(entries_json, '$[0].state', 'queued'), revision = revision + 1;
        INSERT INTO commerce_notification_outbox_stripe_due (parent_path, next_attempt_at_ms)
          VALUES ('drops/drop/stripeCheckouts/1', 0)`);
      }
      assert.throws(() => checkCommerceD1(localQuery(database)), /Stripe due lookup is inconsistent/);
    } finally { database.close(); }
  }
});

test('upgrading active Commerce indexes existing recovery inputs without changing orders or revisions', async t => {
  const database = currentDatabase(false, 61);
  t.after(() => database.close());
  const query = localQuery(database);
  resumeDatabase(database);
  const owner = '11111111111111111111111111111111';
  insertDocuments(database, [
    { path: 'drops/card_nft_2/deliveryOrders/1', kind: 'delivery_order', dropId: 'card_nft_2', id: '1',
      data: { owner, status: 'prepared', dropId: '\uFEFFCARD_NFT_2 ', deliveryId: '\u20001', createdAt: 750.5 } },
    { path: 'drops/card_nft_2/deliveryOrders/2', kind: 'delivery_order', dropId: 'card_nft_2', id: '2',
      data: { owner, status: 'processing', deliveryId: '02' } },
    { path: 'drops/retired/deliveryOrders/3', kind: 'delivery_order', dropId: 'retired', id: '3',
      data: { owner, status: 'processing', createdAt: '10' } },
  ]);
  const snapshot = () => [
    query('SELECT document_path, document_json, version, create_time, update_time FROM commerce_documents ORDER BY document_path'),
    query('SELECT * FROM commerce_delivery_recovery ORDER BY parent_path'),
    query('SELECT * FROM commerce_document_path_revisions ORDER BY document_path'),
    query('SELECT * FROM commerce_delivery_owner_revisions ORDER BY owner'),
    query('SELECT * FROM commerce_authority_control'),
  ];
  const before = snapshot();
  applyMigrations(database, commerceMigrations.slice(61, 62));
  assert.deepEqual(snapshot(), before);
  applyMigrations(database, commerceMigrations.slice(62));
  const repository = new D1CommerceRepository(d1Database(database));
  assert.deepEqual(await repository.queryDeliveryRecoveryState({ owner, nowMs: 100, preparedNowMs: 200 }),
    { remainingProcessing: 2, nextCheckAt: 30_750.5 });
  assert.equal(checkCommerceD1(query, { forDeployment: true, recordMigrationAudit: true }).deliveryRecoveryStateRows, 3);
  assert.equal((await checkCommerceReadiness(query)).schema, 'current');
  for (const patch of [{ recovery_delivery_id: null }, { recovery_created_at_ms: 750 }, { recovery_metadata_valid: 0 }]) {
    const corrupt = (sql: string) => query(sql).map(row => sql.startsWith('SELECT recovery.*,') && row.document_id === '1'
      ? { ...row, ...patch } : row);
    const validation = await runDeliveryRecoveryStateControl(['validate'], { query: corrupt });
    assert.equal(validation.validation, 'failed');
    assert.match(validation.validationError!, /Invalid delivery recovery order projections/);
    assert.throws(() => checkCommerceD1(corrupt), { message: validation.validationError });
  }
});

test('delivery recovery validation and full audit reject the same frozen metadata, including JSON null', async () => {
  const database = currentDatabase();
  try {
    const query = localQuery(database);
    const updateGuard = String(query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_delivery_recovery_parent_update_guard'")[0].sql);
    database.exec(`DROP TRIGGER commerce_delivery_recovery_parent_update_guard;
      UPDATE commerce_documents SET document_json = json_set(document_json, '$.receiptRecovery', null), version = version + 1
        WHERE document_path = 'drops/drop/deliveryOrders/0';
      UPDATE commerce_authority_control SET documents_revision = documents_revision + 1;
      ${updateGuard}`);
    const summary = await runDeliveryRecoveryStateControl(['summary'], { query });
    assert.equal(summary.legacyMetadataCount, 1);
    assert.equal(summary.validation, 'not_run');
    assert.equal(summary.validationError, null);
    const { validation, ...result } = await runDeliveryRecoveryStateControl(['validate'], { query });
    assert.equal(validation, 'failed');
    assert.equal(result.legacyMetadataCount, 1);
    assert.equal(result.deliveryCount, summary.deliveryCount);
    assert.match(result.validationError!, /delivery recovery metadata is not canonical/);
    assert.deepEqual(await runDeliveryRecoveryStateControl(['status'], { query }), result);
    assert.throws(() => checkCommerceD1(query), { message: result.validationError });
  } finally { database.close(); }
});

test('delivery recovery checker validates all fences and the altered commit and wipe guard schemas', () => {
  for (const name of [
    'commerce_delivery_recovery_control_update_guard', 'commerce_delivery_recovery_insert_guard',
    'commerce_delivery_recovery_update_guard', 'commerce_delivery_recovery_parent_update_guard',
    'commerce_delivery_recovery_parent_delete_guard', 'commerce_wipe_guard_delivery_recovery_validate',
    'commerce_commit_guard_delivery_recovery_validate', 'commerce_commit_guard_delivery_recovery_finish',
  ]) {
    const database = currentDatabase(false);
    try {
      database.exec(`DROP TRIGGER ${name}`);
      assert.throws(() => checkCommerceD1(localQuery(database)), schemaError(name));
    } finally { database.close(); }
  }
  const database = currentDatabase(false);
  try {
    const query = localQuery(database);
    for (const name of ['commerce_commit_guards', 'commerce_wipe_guards', 'commerce_delivery_recovery']) {
      assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => row.name === name && row.type === 'table'
        ? { ...row, sql: String(row.sql).replace('STRICT', '') } : row)), schemaError(name));
    }
  } finally { database.close(); }
});

test('delivery recovery checker rejects missing, malformed, and orphan authoritative rows', () => {
  const database = currentPackStatusDatabase();
  try {
    const query = localQuery(database);
    assert.equal(checkCommerceD1(query, { forDeployment: true }).deliveryRecoveryStateRows, 1);
    assert.throws(() => checkCommerceD1((sql) => sql.includes('AND recovery.parent_path IS NULL LIMIT 1')
      ? [{ document_path: 'drops/card_nft_2/deliveryOrders/999' }] : query(sql)), /state is missing/);
    for (const corruption of [{ revision: 0 }, { generation: 'broken' }, { prepared_delay_ms: 120000 }]) {
      assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => sql.startsWith('SELECT recovery.*,')
        ? { ...row, ...corruption } : row)), /Invalid delivery recovery/);
    }
    assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => sql.startsWith('SELECT recovery.*,')
      ? { ...row, document_path: 'drops/card_nft_2/deliveryOrders/999' } : row)), /parent is invalid/);
    assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => sql.startsWith('SELECT recovery.*,')
      ? { ...row, document_path: null, document_kind: null } : row)), /parent is invalid/);
    const updateGuard = String(query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_delivery_recovery_update_guard'")[0].sql);
    database.exec(`DROP TRIGGER commerce_delivery_recovery_update_guard;
      UPDATE commerce_delivery_recovery SET prepared_delay_ms = 120000; ${updateGuard}`);
    assert.throws(() => checkCommerceD1(query), /Invalid delivery recovery projections/);
    database.exec(`DROP TRIGGER commerce_delivery_recovery_update_guard;
      UPDATE commerce_delivery_recovery SET prepared_delay_ms = 30000; ${updateGuard}`);
    const deleteGuard = String(query("SELECT sql FROM sqlite_schema WHERE name = 'commerce_delivery_recovery_delete_guard'")[0].sql);
    database.exec(`DROP TRIGGER commerce_delivery_recovery_delete_guard;
      DELETE FROM commerce_delivery_recovery; ${deleteGuard}`);
    assert.throws(() => checkCommerceD1(query), /state is missing/);
  } finally { database.close(); }
});

for (const change of ['creation', 'cleanup'] as const) {
  test(`delivery recovery checker accepts concurrent prepared delivery ${change}`, () => {
    const database = currentPackStatusDatabase();
    try {
      resumeDatabase(database);
      const parentPath = 'drops/card_nft_2/deliveryOrders/2';
      const recovery = createDeliveryRecoveryRecord({
        parentPath, receiptRecoveryJson: null, generation: '00000000-0000-4000-8000-000000000002', nowMs: 1_000,
      });
      const writeOrder = (remove: boolean) => {
        database.exec('BEGIN IMMEDIATE');
        database.prepare(`INSERT INTO commerce_commit_guards (
          guard_id, expectations_json, created_at_ms, delivery_recovery_paths_json, delivery_recovery_expectations_json
        ) VALUES ('concurrent-prepared', ?, 1000, ?, ?)`).run(
          JSON.stringify([{ path: parentPath, version: remove ? 1 : -1 }]),
          JSON.stringify([parentPath]),
          JSON.stringify([{ parentPath, generation: remove ? recovery.generation : null, revision: remove ? 1 : -1 }]),
        );
        if (remove) database.prepare('DELETE FROM commerce_documents WHERE document_path = ?').run(parentPath);
        else {
          database.prepare(`INSERT INTO commerce_documents (
            document_path, document_kind, drop_id, document_id, document_json, version, create_time, update_time
          ) VALUES (?, 'delivery_order', 'card_nft_2', '2', '{"status":"prepared","createdAt":1000}', 1,
            '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).run(parentPath);
          const row = deliveryRecoveryRow(recovery);
          database.prepare(`INSERT INTO commerce_delivery_recovery (${Object.keys(row).join(', ')})
            VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
        }
        database.exec(`UPDATE commerce_authority_control SET documents_revision = documents_revision + 1;
          DELETE FROM commerce_commit_guards WHERE guard_id = 'concurrent-prepared'; COMMIT`);
      };
      if (change === 'cleanup') writeOrder(false);
      const query = localQuery(database);
      assert.doesNotThrow(() => checkCommerceD1(query, { forDeployment: true }));
      let changed = false;
      const checked = checkCommerceD1((sql) => {
        const rows = query(sql);
        if (sql.startsWith('SELECT document.document_path, document.document_kind,') && !changed) {
          changed = true;
          writeOrder(change === 'cleanup');
        }
        return rows;
      }, { forDeployment: true });
      assert.equal(changed, true);
      assert.equal(checked.deliveryRecoveryStateRows, change === 'creation' ? 2 : 1);
      assert.doesNotThrow(() => checkCommerceD1(query, { forDeployment: true }));
    } finally { database.close(); }
  });
}


test('Commerce D1 batches small checks and preserves paged payload validation in both modes', () => {
  const database = currentDatabase();
  try {
    for (let index = 0; index < 256; index += 1) {
      const parentPath = `drops/drop/deliveryOrders/${index}`;
      insertRow(database, 'commerce_pack_status_outbox', packStatusOutboxRow({
        parentPath, dropId: 'drop', generation: FIXTURE_GENERATION, state: 'pending', revision: 1,
        failureCount: 0, nextAttemptAtMs: 0, completedAtMs: null, failedAtMs: null, lastErrorCode: null,
        createdAtMs: 0, updatedAtMs: 0,
      }));
      for (const family of ['ready', 'shipped']) {
        if (index === 0 && family === 'ready') continue;
        database.prepare(`INSERT INTO commerce_notification_outbox (
          parent_path, family, drop_id, generation, outcome, state, entries_json, revision,
          attempt_count, next_attempt_at_ms, claim_id, claim_expires_at_ms, retry_until_ms,
          created_at_ms, updated_at_ms, last_error_code
        ) VALUES (?, ?, 'drop', ?, NULL, 'failed', ?, 1, 0, NULL, NULL, NULL, 10000, 0, 0, 'fixture')`).run(
          parentPath, family, FIXTURE_GENERATION, JSON.stringify([{
            kind: family === 'ready' ? 'buyer_order_received' : 'buyer_order_shipped',
            jobId: FIXTURE_GENERATION, idempotencyKey: `drop:${index}:${family}`, state: 'failed',
          }]),
        );
      }
    }
    for (let index = 0; index < 201; index += 1) {
      database.prepare('INSERT INTO stripe_order_disputes VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
        index < 150 ? 0 : 1, index < 150 ? 'cs_test_history' : 'cs_live_history',
        `du_${String(index).padStart(3, '0')}`, 'drop', 'ch_history', 'pi_history', 1, 2,
      );
    }
    const query = localQuery(database);
    const expected = checkCommerceD1(query);
    assert.equal(expected.authoritativeDocuments, 513);
    assert.equal(expected.notificationOutboxGroups, 511);
    assert.equal(expected.packStatusOutboxRows, 256);
    assert.deepEqual(expected.notificationOutboxFailures, [
      { family: 'ready', last_error_code: 'fixture', count: 255 },
      { family: 'shipped', last_error_code: 'fixture', count: 256 },
    ]);
    for (const forDeployment of [false, true]) {
      let commands = 0;
      let batches = 0;
      let inventoryPages = 0;
      const pages = new Map<string, number[]>();
      const runner = createD1MaintenanceRunner('commerce', (_file, _args, options) => {
        commands += 1;
        const sql = String(options.input);
        const statements = sql.split(';\n');
        if (statements.length > 1) batches += 1;
        return JSON.stringify(statements.map((statement) => {
          const results = query(statement);
          if (statement.startsWith('SELECT ') && statement.endsWith('LIMIT 100')) {
            assert.ok(results.length <= 100);
            if (statement.startsWith('SELECT expected.value AS manifest_id')) inventoryPages += 1;
            else {
              const table = /FROM (\w+) AS/.exec(statement)![1];
              pages.set(table, [...(pages.get(table) ?? []), results.length]);
            }
          }
          return { success: true, results };
        }));
      });
      assert.deepEqual(checkCommerceD1(runner.query, { queryBatch: runner.queryBatch, forDeployment }), expected);
      assert.equal(batches, 5);
      const manifestConfigs = inventoryDropConfigs().filter((config) => config.inventoryManifest);
      assert.equal(inventoryPages, manifestConfigs.reduce((count, config) =>
        count + Math.ceil(config.inventoryManifest!.cardIds.length / 100), 0));
      assert.ok(commands < 40 + inventoryPages + 3 * manifestConfigs.length, String(commands));
      assert.deepEqual(Object.fromEntries(pages), {
        stripe_order_disputes: [100, 100, 1],
        commerce_documents: [100, 100, 100, 100, 100, 13],
        commerce_notification_outbox: [100, 100, 100, 100, 100, 11],
        commerce_delivery_recovery: [100, 100, 56],
        commerce_pack_status_outbox: [100, 100, 56],
        commerce_stripe_checkout_state: [100, 100, 56],
      });
      for (const [table, corruption, error] of [
        ['commerce_documents', { document_json: '{"nested":{"authSubject":"invalid"}}' }, /invalid identity document/],
        ['commerce_notification_outbox', { entries_json: '[]' }, /Invalid notification outbox/],
        ['commerce_pack_status_outbox', { revision: 0 }, /Invalid pack-status outbox/],
        ['commerce_stripe_checkout_state', { document_version: -1 }, /Invalid Stripe checkout state/],
        ['commerce_delivery_recovery', { prepared_delay_ms: -1 }, /Invalid delivery recovery projections/],
        ['stripe_order_disputes', { payment_intent_id: 'invalid' }, /chargeback history identity is invalid/],
      ] as const) {
        let changed = false;
        assert.throws(() => checkCommerceD1((sql) => query(sql).map((row) => {
          if (sql.includes(`FROM ${table} AS`) && sql.includes(' > ') && sql.endsWith('LIMIT 100')) {
            changed = true;
            return { ...row, ...corruption };
          }
          return row;
        }), { forDeployment }), error);
        assert.equal(changed, true, table);
      }
    }
  } finally { database.close(); }
});

test('Commerce D1 rejects lossy UTF-8 high-water keys in both audit modes', () => {
  const database = currentDatabase(false);
  try {
    database.exec(`INSERT INTO stripe_order_disputes VALUES
      (1, CAST(X'63735f6c6976655fff' AS TEXT), 'dp_valid', 'drop', 'ch_valid', 'pi_valid', 0, 0)`);
    assert.equal(database.prepare('PRAGMA quick_check').get()!.quick_check, 'ok');
    for (const forDeployment of [false, true]) {
      assert.throws(() => checkCommerceD1(localQuery(database), { forDeployment }),
        /Commerce D1 audit page is invalid for stripe_order_disputes/);
    }
  } finally { database.close(); }
});

test('Commerce D1 validates cursor bytes before yielding rows and preserves valid Unicode', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('CREATE TABLE audit_rows (id TEXT PRIMARY KEY) STRICT');
    const insert = database.prepare('INSERT INTO audit_rows VALUES (?)');
    for (const id of [...Array.from({ length: 101 }, (_, index) => `${index}-é\uFFFD😀`), '\uE000', '𐀀']) insert.run(id);
    assert.deepEqual([...commerceD1AuditRows(localQuery(database), { table: 'audit_rows', keys: ['id'] })],
      localQuery(database)('SELECT id FROM audit_rows ORDER BY id'));
    database.exec('DELETE FROM audit_rows');
    for (let index = 0; index < 99; index += 1) insert.run(`a${String(index).padStart(2, '0')}`);
    insert.run('z');
    database.exec("INSERT INTO audit_rows VALUES (CAST(X'61ff' AS TEXT))");
    const rows = commerceD1AuditRows(localQuery(database), { table: 'audit_rows', keys: ['id'] });
    for (let index = 0; index < 99; index += 1) assert.equal(rows.next().value!.id, `a${String(index).padStart(2, '0')}`);
    assert.throws(() => rows.next(), /Commerce D1 audit page is invalid for audit_rows/);
  } finally { database.close(); }
});

for (const count of [0, 100, 101, 200]) {
  test(`Commerce D1 audit handles ${count} rows and escaped cursor values`, () => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec('CREATE TABLE audit_rows (id TEXT PRIMARY KEY, payload TEXT) STRICT');
      for (let index = 0; index < count; index += 1) {
        database.prepare('INSERT INTO audit_rows VALUES (?, ?)').run(`key\'${String(index).padStart(3, '0')}`, 'payload');
      }
      let pages = 0;
      const rows = [...commerceD1AuditRows((sql) => {
        if (sql.endsWith('LIMIT 100')) pages += 1;
        return localQuery(database)(sql);
      }, { table: 'audit_rows', keys: ['id'] })];
      assert.equal(rows.length, count);
      assert.equal(new Set(rows.map((row) => row.id)).size, count);
      assert.equal(pages, Math.ceil(count / 100));
    } finally { database.close(); }
  });
}

test('Commerce D1 audit defers appended keys and tolerates deletion of its high-water row', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('CREATE TABLE audit_rows (id INTEGER PRIMARY KEY, payload TEXT) STRICT');
    for (let index = 0; index < 201; index += 1) database.prepare('INSERT INTO audit_rows VALUES (?, ?)').run(index, 'payload');
    let pages = 0;
    const rows = [...commerceD1AuditRows((sql) => {
      const result = localQuery(database)(sql);
      if (sql.endsWith('LIMIT 100')) {
        pages += 1;
        database.prepare('INSERT INTO audit_rows VALUES (?, ?)').run(200 + pages, 'appended');
        if (pages === 1) database.exec('DELETE FROM audit_rows WHERE id IN (0, 150, 200)');
      }
      return result;
    }, { table: 'audit_rows', keys: ['id'] })];
    assert.equal(pages, 2);
    assert.equal(rows.length, 199);
    assert.ok(rows.some((row) => row.id === 0));
    assert.ok(rows.every((row) => Number(row.id) < 200 && row.id !== 150));
  } finally { database.close(); }
});

test('Commerce D1 scoped audit applies the same predicate to its high-water key and pages', () => {
  const database = new DatabaseSync(':memory:');
  try {
    database.exec('CREATE TABLE audit_rows (id TEXT PRIMARY KEY, scope TEXT) STRICT');
    for (let index = 0; index < 101; index += 1) {
      database.prepare('INSERT INTO audit_rows VALUES (?, ?)').run(`key-${String(index).padStart(3, '0')}`, 'selected');
    }
    database.exec("INSERT INTO audit_rows VALUES ('zzzz', 'other')");
    let pages = 0;
    const rows = [...commerceD1AuditRows((sql) => {
      assert.match(sql, /item\.scope = 'selected'/);
      if (sql.endsWith('LIMIT 100')) pages += 1;
      return localQuery(database)(sql);
    }, { table: 'audit_rows', alias: 'item', keys: ['id'], where: "item.scope = 'selected'" })];
    assert.equal(pages, 2);
    assert.equal(rows.length, 101);
    assert.ok(rows.every((row) => row.scope === 'selected'));
    assert.deepEqual([...commerceD1AuditRows(localQuery(database), {
      table: 'audit_rows', alias: 'item', keys: ['id'], where: "item.scope = 'missing'",
    })], []);
  } finally { database.close(); }
});

test('Commerce D1 audit rejects malformed, oversized, out-of-range, or nonadvancing pages', () => {
  for (const result of [
    null, {}, [null], [[]], [{ id: null }], [{ id: 101 }],
    [{ id: 1 }, { id: 1 }], [{ id: 2 }, { id: 1 }],
    Array.from({ length: 101 }, (_, id) => ({ id })),
  ]) {
    const query = (sql: string) => sql.endsWith('LIMIT 1') ? [{ id: 100 }] : result;
    assert.throws(() => [...commerceD1AuditRows(query as CheckCommerceD1Query, {
      table: 'audit_rows', keys: ['id'],
    })], /Commerce D1 audit page is invalid/);
  }
  let pages = 0;
  assert.throws(() => [...commerceD1AuditRows((sql) => {
    if (sql.endsWith('LIMIT 1')) return [{ id: 199 }];
    pages += 1;
    return Array.from({ length: 100 }, (_, id) => ({ id }));
  }, { table: 'audit_rows', keys: ['id'] })], /Commerce D1 audit page is invalid/);
  assert.equal(pages, 2);
});
