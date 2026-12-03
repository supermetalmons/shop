import { createDeliveryRecoveryRecord, parseDeliveryRecoveryRow, updateDeliveryRecoveryRecord, deliveryRecoveryRow } from '../../../../shared/deliveryRecoveryState.ts';
import { readFileSync } from 'node:fs';
import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite';
import { readCommerceMigrations } from '../../../../scripts/shared/commerceMigrationReplay.ts';
import { parseNotificationOutboxRecord, type NotificationOutboxRecord } from '../../../../shared/notificationOutbox.ts';
import { packStatusOutboxRow, type PackStatusOutboxRecord } from '../../../../shared/packStatusOutbox.ts';
import { stripeCheckoutStateFromDocument, stripeCheckoutStateMetadata, stripeCheckoutStateRow } from '../../../../shared/stripeCheckoutState.ts';
import type {
  CommerceDocumentData,
  CommerceDocumentKey,
  CommerceTimestamp,
} from '../src/commerceRepository.ts';

class PreparedStatement {
  private values: SQLInputValue[] = [];

  constructor(
    private readonly database: DatabaseSync,
    private readonly sql: string,
    private readonly observeStatement?: CommerceD1StatementObserver,
    private readonly observeCall?: CommerceD1CallObserver,
  ) {}

  bind(...values: unknown[]): D1PreparedStatement {
    const statement = new PreparedStatement(
      this.database,
      this.sql,
      this.observeStatement,
      this.observeCall,
    );
    statement.values = values as SQLInputValue[];
    return statement as unknown as D1PreparedStatement;
  }

  async first<T>(): Promise<T | null> {
    this.observeCall?.({ method: 'first', sql: this.sql });
    const result = (this.statement().get(...this.values) as T | undefined) ?? null;
    this.observeStatement?.({ method: 'first', sql: this.sql });
    return result;
  }

  async all<T>(): Promise<D1Result<T>> {
    this.observeCall?.({ method: 'all', sql: this.sql });
    const result: D1Result<T> = {
      success: true,
      results: this.statement().all(...this.values) as T[],
      meta: {} as D1Result<T>['meta'],
    };
    this.observeStatement?.({ method: 'all', sql: this.sql });
    return result;
  }

  async run<T>(): Promise<D1Result<T>> {
    this.observeCall?.({ method: 'run', sql: this.sql });
    return this.runInBatch<T>();
  }

  runInBatch<T>(): D1Result<T> {
    const statement = this.statement();
    let result: D1Result<T>;
    if (statement.columns().length) {
      result = {
        success: true,
        results: statement.all(...this.values) as T[],
        meta: {} as D1Result<T>['meta'],
      };
    } else {
      const execution = statement.run(...this.values);
      result = {
        success: true,
        results: [],
        meta: {
          changes: Number(execution.changes),
          last_row_id: Number(execution.lastInsertRowid),
        } as D1Result<T>['meta'],
      };
    }
    this.observeStatement?.({ method: 'run', sql: this.sql });
    return result;
  }

  batchObservation(): CommerceD1BatchStatementObservation {
    return { sql: this.sql };
  }

  private statement(): StatementSync {
    return this.database.prepare(this.sql);
  }
}

export type CommerceD1StatementObservation = Readonly<{
  method: 'all' | 'first' | 'run';
  sql: string;
}>;

export type CommerceD1StatementObserver = (observation: CommerceD1StatementObservation) => void;

export type CommerceD1BatchStatementObservation = Readonly<{
  sql: string;
}>;

export type CommerceD1BatchObservation = Readonly<{
  statements: readonly CommerceD1BatchStatementObservation[];
}>;

export type CommerceD1BatchObserver = (observation: CommerceD1BatchObservation) => void | Promise<void>;

export type CommerceD1CallObservation =
  | CommerceD1StatementObservation
  | Readonly<{
    method: 'batch';
    statements: readonly CommerceD1BatchStatementObservation[];
  }>;

export type CommerceD1CallObserver = (observation: CommerceD1CallObservation) => void;

export type CommerceD1Harness = {
  database: DatabaseSync;
  db: D1Database;
};

function resumeFreshCommerce(database: DatabaseSync, notificationOutboxMode: 'legacy' | 'table', checkoutStateMode: 'legacy' | 'table', packStatusOutboxMode: 'legacy' | 'table', recoveryMode: 'legacy' | 'table'): void {
  database.exec('BEGIN IMMEDIATE');
  try {
    database.exec(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (
      1, '00000000-0000-4000-8000-000000000106',
      CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000
    );
    UPDATE commerce_authority_control
    SET paused_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE singleton = 1 AND authority_state = 'paused' AND paused_at_ms IS NULL;
    ${notificationOutboxMode === 'table' ? `UPDATE commerce_notification_outbox_control
      SET preparation_state = 'preparing' WHERE singleton = 1;
    UPDATE commerce_notification_outbox_control SET preparation_state = 'ready', source_documents_revision = 0,
      prepared_at_ms = 0 WHERE singleton = 1;
    UPDATE commerce_notification_outbox_control SET storage_mode = 'table' WHERE singleton = 1;` : ''}
    ${checkoutStateMode === 'table' ? `UPDATE commerce_stripe_checkout_state_control
      SET preparation_state = 'preparing', source_documents_revision = 0 WHERE singleton = 1;
    UPDATE commerce_stripe_checkout_state_control SET preparation_state = 'ready',
      prepared_at_ms = 0 WHERE singleton = 1;
    UPDATE commerce_stripe_checkout_state_control SET storage_mode = 'table' WHERE singleton = 1;` : ''}
    ${packStatusOutboxMode === 'table' ? `UPDATE commerce_pack_status_outbox_control
      SET preparation_state = 'preparing', source_documents_revision = 0 WHERE singleton = 1;
    UPDATE commerce_pack_status_outbox_control SET preparation_state = 'ready', prepared_at_ms = 0 WHERE singleton = 1;
    UPDATE commerce_pack_status_outbox_control SET storage_mode = 'table' WHERE singleton = 1;` : ''}
    ${recoveryMode === 'table' ? `UPDATE commerce_delivery_recovery_control
      SET preparation_state = 'preparing', source_documents_revision = 0 WHERE singleton = 1;
    UPDATE commerce_delivery_recovery_control SET preparation_state = 'ready', prepared_at_ms = 0 WHERE singleton = 1;
    UPDATE commerce_delivery_recovery_control SET storage_mode = 'table' WHERE singleton = 1;` : ''}
    UPDATE commerce_authority_control
    SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
      updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
    WHERE singleton = 1 AND authority_state = 'paused';
    DELETE FROM commerce_authority_control_lease
    WHERE singleton = 1 AND lease_token = '00000000-0000-4000-8000-000000000106';`);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

export function d1Database(
  database: DatabaseSync,
  observeStatement?: CommerceD1StatementObserver,
  observeBatchAfterCommit?: CommerceD1BatchObserver,
  observeCall?: CommerceD1CallObserver,
  observeBatchBeforeBegin?: CommerceD1BatchObserver,
): D1Database {
  return {
    prepare: (sql: string) => new PreparedStatement(
      database,
      sql,
      observeStatement,
      observeCall,
    ) as unknown as D1PreparedStatement,
    async batch<T>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
      const preparedStatements = statements.map((statement) => {
        if (!(statement instanceof PreparedStatement)) throw new TypeError('Invalid commerce D1 statement.');
        return statement;
      });
      const observation = {
        statements: preparedStatements.map((statement) => statement.batchObservation()),
      };
      observeCall?.({ method: 'batch', ...observation });
      if (observeBatchBeforeBegin) await observeBatchBeforeBegin(observation);
      const results: D1Result<T>[] = [];
      database.exec('BEGIN');
      try {
        for (const statement of preparedStatements) results.push(statement.runInBatch<T>());
        database.exec('COMMIT');
      } catch (error) {
        database.exec('ROLLBACK');
        throw error;
      }
      if (observeBatchAfterCommit) await observeBatchAfterCommit(observation);
      return results;
    },
  } as unknown as D1Database;
}

export function createCommerceD1Harness(
  options: Readonly<{
    observeBatchBeforeBegin?: CommerceD1BatchObserver;
    observeBatchAfterCommit?: CommerceD1BatchObserver;
    observeCall?: CommerceD1CallObserver;
    observeStatement?: CommerceD1StatementObserver;
    notificationOutboxMode?: 'legacy' | 'table';
    stripeCheckoutStateMode?: 'legacy' | 'table';
    packStatusOutboxMode?: 'legacy' | 'table';
    deliveryRecoveryMode?: 'legacy' | 'table';
    deliveryRecoveryMetadataCleanupMigration?: boolean;
    obsoleteIndexesMigration?: boolean;
    preorderEthereumMigration?: boolean;
    preorderConfirmationMigration?: boolean;
    preorderCardRangeMigration?: boolean;
    preorderCardRange1400Migration?: boolean;
    preorderExpiryClaimReleaseMigration?: boolean;
    preorderCardRange1413Migration?: boolean;
    preorderCardRange1419Migration?: boolean;
    preorderCatalogMigration?: boolean;
    ethereumControlMigration?: boolean;
    preorderAssetLookupMigration?: boolean;
    frozenCommerceMetadataCleanupMigration?: boolean;
    ethereumDeliveryRoutingMigration?: boolean;
    dmxRedemptionDeliveryLookupMigration?: boolean;
    dmxRedemptionStateLookupMigration?: boolean;
  }> = {},
): CommerceD1Harness {
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0001_current_schema.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0002_authority_control_lease.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0003_wipe_readiness_guard.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0004_ready_notification_owner_indexes.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0005_delivery_owner_query_revisions.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0006_document_path_revisions.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0007_stripe_terminal_notifications.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0008_admin_irl_redeem_workflow_operation.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0009_ready_notification_due_index.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0010_dude_inventory.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0011_stripe_order_disputes.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0012_stripe_identity_lookup_indexes.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0013_notification_outbox.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0014_drop_legacy_notification_indexes.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0015_manual_review_pagination.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0016_shipment_history_pagination.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0017_receipt_claim_workflow.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0018_preorders.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0019_preorder_buyer_index.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0020_preorder_expiry_index.sql', 'utf8'));
  if (options.preorderEthereumMigration !== false) {
    database.exec(readFileSync('cloud/workers/api/commerce-migrations/0021_preorder_ethereum_ownership.sql', 'utf8'));
    if (options.preorderConfirmationMigration !== false) {
      database.exec(readFileSync('cloud/workers/api/commerce-migrations/0022_preorder_confirmation.sql', 'utf8'));
      if (options.preorderCardRangeMigration !== false) {
        database.exec(readFileSync('cloud/workers/api/commerce-migrations/0023_preorder_card_range.sql', 'utf8'));
        if (options.preorderCardRange1400Migration !== false) {
          database.exec(readFileSync('cloud/workers/api/commerce-migrations/0024_preorder_card_range_1400.sql', 'utf8'));
          database.exec(readFileSync('cloud/workers/api/commerce-migrations/0025_preorder_scoped_expiry.sql', 'utf8'));
        }
      }
    }
  }
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0026_stripe_checkout_state.sql', 'utf8'));
  if (options.preorderEthereumMigration !== false && options.preorderConfirmationMigration !== false &&
    options.preorderCardRangeMigration !== false && options.preorderCardRange1400Migration !== false &&
    options.preorderExpiryClaimReleaseMigration !== false) {
    database.exec(readFileSync('cloud/workers/api/commerce-migrations/0027_preorder_expiry_claim_release.sql', 'utf8'));
    if (options.preorderCardRange1413Migration !== false) {
      database.exec(readFileSync('cloud/workers/api/commerce-migrations/0028_preorder_card_range_1413.sql', 'utf8'));
    }
  }
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0029_pack_status_outbox.sql', 'utf8'));
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0030_delivery_recovery.sql', 'utf8'));
  if (options.preorderEthereumMigration !== false && options.preorderConfirmationMigration !== false &&
    options.preorderCardRangeMigration !== false && options.preorderCardRange1400Migration !== false &&
    options.preorderExpiryClaimReleaseMigration !== false && options.preorderCardRange1413Migration !== false &&
    options.preorderCardRange1419Migration !== false) {
    database.exec(readFileSync('cloud/workers/api/commerce-migrations/0031_preorder_card_range_1419.sql', 'utf8'));
    if (options.preorderCatalogMigration !== false) {
      for (const migration of readCommerceMigrations().slice(31)) {
        if (options.deliveryRecoveryMetadataCleanupMigration === false && migration.name >= '0033_') break;
        if (options.obsoleteIndexesMigration === false && migration.name >= '0034_') break;
        if (options.ethereumControlMigration === false && migration.name >= '0041_') break;
        if (options.preorderAssetLookupMigration === false && migration.name >= '0045_') break;
        if (options.frozenCommerceMetadataCleanupMigration === false && migration.name >= '0046_') break;
        if (options.ethereumDeliveryRoutingMigration === false && migration.name >= '0047_') break;
        if (options.dmxRedemptionDeliveryLookupMigration === false && migration.name >= '0050_') break;
        if (options.dmxRedemptionStateLookupMigration === false && migration.name >= '0051_') break;
        database.exec(migration.sql);
      }
    }
  }
  resumeFreshCommerce(database, options.notificationOutboxMode ?? 'table', options.stripeCheckoutStateMode ?? 'table', options.packStatusOutboxMode ?? 'table', options.deliveryRecoveryMode ?? 'table');
  return {
    database,
    db: d1Database(
      database,
      options.observeStatement,
      options.observeBatchAfterCommit,
      options.observeCall,
      options.observeBatchBeforeBegin,
    ),
  };
}

export function createCommerceD1(): D1Database {
  return createCommerceD1Harness().db;
}

export function initializeCommerceInventory(harness: CommerceD1Harness, args: {
  dropId: string;
  dropFamily: string;
  itemsPerBox: number;
  maxDudeId: number;
  available?: readonly number[];
  activate?: boolean;
}): string {
  const { database } = harness;
  const generation = crypto.randomUUID();
  const leaseToken = crypto.randomUUID();
  const legacyPool = database.prepare(`SELECT document_json FROM commerce_documents
    WHERE document_kind = 'dude_pool' AND drop_id = ?`).get(args.dropId);
  const rawPool = args.available ?? (legacyPool ? JSON.parse(String(legacyPool.document_json)).available : undefined);
  const pool = Array.isArray(rawPool)
    ? [...new Set(rawPool.map((value) => Math.floor(Number(value))).filter((id) => Number.isFinite(id) && id >= 1 && id <= args.maxDudeId))]
    : Array.from({ length: args.maxDudeId }, (_, index) => index + 1);
  const assigned = new Set(database.prepare(`SELECT document_id FROM commerce_documents
    WHERE document_kind = 'dude_assignment' AND drop_id = ?`).all(args.dropId)
    .map((row) => Number(row.document_id)));
  database.exec('BEGIN');
  try {
    database.prepare(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, ?, CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000)`).run(leaseToken);
    database.exec(`UPDATE commerce_authority_control
      SET authority_state = 'paused', revision = revision + 1, paused_at_ms = NULL,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1 AND authority_state = 'd1';
      UPDATE commerce_authority_control
      SET paused_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1 AND paused_at_ms IS NULL;`);
    database.prepare('DELETE FROM commerce_inventory_drops WHERE drop_id = ?').run(args.dropId);
    database.prepare(`INSERT INTO commerce_inventory_drops (
      drop_id, generation, ready, drop_family, items_per_box, max_dude_id, initialized_at_ms
    ) VALUES (?, ?, 0, ?, ?, ?, 100)`).run(
      args.dropId, generation, args.dropFamily, args.itemsPerBox, args.maxDudeId,
    );
    const insert = database.prepare(`INSERT INTO commerce_available_dudes (drop_id, dude_id, pool_position)
      VALUES (?, ?, ?)`);
    pool.forEach((id, position) => {
      if (!assigned.has(id)) insert.run(args.dropId, id, position);
    });
    database.prepare('UPDATE commerce_inventory_drops SET ready = 1 WHERE drop_id = ?').run(args.dropId);
    if (args.activate !== false) {
      database.exec("UPDATE commerce_authority_control SET dude_inventory_mode = 'rows' WHERE singleton = 1");
    }
    database.exec(`UPDATE commerce_authority_control
      SET documents_revision = documents_revision + 1,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1;
      UPDATE commerce_authority_control
      SET authority_state = 'd1', revision = revision + 1, paused_at_ms = NULL,
        updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000
      WHERE singleton = 1;`);
    database.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1 AND lease_token = ?').run(leaseToken);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
  return generation;
}

export function availableCommerceDudeIds(harness: CommerceD1Harness, dropId: string): number[] {
  return harness.database.prepare(`SELECT dude_id FROM commerce_available_dudes
    WHERE drop_id = ? ORDER BY pool_position`).all(dropId).map((row) => Number(row.dude_id));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function decodeLegacyFirestoreFixtureValue(value: unknown): unknown {
  if (!isRecord(value) || Object.keys(value).length !== 1) return undefined;
  if (Object.hasOwn(value, 'nullValue')) return null;
  if (typeof value.booleanValue === 'boolean') return value.booleanValue;
  if (typeof value.stringValue === 'string') return value.stringValue;
  if (typeof value.timestampValue === 'string') {
    const milliseconds = Date.parse(value.timestampValue);
    return Number.isFinite(milliseconds) ? milliseconds : undefined;
  }
  if (typeof value.integerValue === 'string' && /^-?\d+$/.test(value.integerValue)) {
    const integer = Number(value.integerValue);
    return Number.isSafeInteger(integer) ? integer : value.integerValue;
  }
  if (typeof value.doubleValue === 'number' && Number.isFinite(value.doubleValue)) return value.doubleValue;
  if (typeof value.bytesValue === 'string') return value.bytesValue;
  if (typeof value.referenceValue === 'string') return value.referenceValue;
  if (isRecord(value.arrayValue)) {
    if (value.arrayValue.values === undefined) return [];
    if (!Array.isArray(value.arrayValue.values)) return undefined;
    const decoded = value.arrayValue.values.map(decodeLegacyFirestoreFixtureValue);
    return decoded.some((entry) => entry === undefined) ? undefined : decoded;
  }
  if (isRecord(value.mapValue)) {
    if (value.mapValue.fields === undefined) return {};
    if (!isRecord(value.mapValue.fields)) return undefined;
    const decoded: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value.mapValue.fields)) {
      const result = decodeLegacyFirestoreFixtureValue(entry);
      if (result === undefined) return undefined;
      decoded[key] = result;
    }
    return decoded;
  }
  return undefined;
}

export function decodeLegacyFirestoreFixtureFields(fields: unknown): Record<string, unknown> | null {
  if (!isRecord(fields)) return null;
  const decoded: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(fields)) {
    const result = decodeLegacyFirestoreFixtureValue(entry);
    if (result === undefined) return null;
    decoded[key] = result;
  }
  return decoded;
}

export type CommerceDocumentSeed = {
  key: CommerceDocumentKey;
  data: CommerceDocumentData;
  version?: number;
  createTime?: string;
  updateTime?: string;
  processedAt?: CommerceTimestamp | null;
};

export type CommerceDocumentFixtureMutation =
  | Readonly<{ type: 'upsert'; seed: CommerceDocumentSeed }>
  | Readonly<{ type: 'delete'; key: CommerceDocumentKey }>;

function writeCommerceDocument(
  harness: CommerceD1Harness,
  seed: CommerceDocumentSeed,
): void {
  const updateTime = seed.updateTime || '2026-01-01T00:00:00.000Z';
  const createTime = seed.createTime || updateTime;
  const version = seed.version ?? 1;
  const typedCheckout = seed.key.kind === 'stripe_checkout' && harness.database.prepare(
    'SELECT storage_mode FROM commerce_stripe_checkout_state_control WHERE singleton = 1',
  ).get()?.storage_mode === 'table';
  const guardId = crypto.randomUUID();
  let data = seed.data;
  const typedRecovery = seed.key.kind === 'delivery_order' && harness.database.prepare(
    'SELECT storage_mode FROM commerce_delivery_recovery_control WHERE singleton = 1').get()?.storage_mode === 'table';
  const oldRecoveryRow = typedRecovery ? harness.database.prepare('SELECT * FROM commerce_delivery_recovery WHERE parent_path = ?').get(seed.key.path) : null;
  const previousRecovery = oldRecoveryRow ? parseDeliveryRecoveryRow(oldRecoveryRow) : null;
  if (typedRecovery) {
    data = { ...seed.data };
    delete data.receiptRecovery;
    harness.database.prepare(`INSERT INTO commerce_commit_guards
      (guard_id, expectations_json, expected_documents_revision, created_at_ms, delivery_recovery_paths_json, delivery_recovery_expectations_json)
      VALUES (?, '[]', NULL, 0, ?, ?)`).run(guardId, JSON.stringify([seed.key.path]), JSON.stringify([
        { parentPath: seed.key.path, generation: previousRecovery?.generation ?? null, revision: previousRecovery?.revision ?? -1 },
      ]));
  }
  if (typedCheckout) {
    data = stripeCheckoutStateMetadata(seed.data);
    harness.database.prepare(`INSERT INTO commerce_commit_guards
      (guard_id, expectations_json, expected_documents_revision, created_at_ms, stripe_checkout_paths_json)
      VALUES (?, '[]', NULL, 0, ?)`).run(guardId, JSON.stringify([seed.key.path]));
  }
  harness.database.prepare(`INSERT INTO commerce_documents (
    document_path, document_kind, drop_id, document_id, document_json,
    version, create_time, update_time, processed_at_seconds, processed_at_nanos
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(document_path) DO UPDATE SET
    document_kind = excluded.document_kind,
    drop_id = excluded.drop_id,
    document_id = excluded.document_id,
    document_json = excluded.document_json,
    version = excluded.version,
    create_time = excluded.create_time,
    update_time = excluded.update_time,
    processed_at_seconds = excluded.processed_at_seconds,
    processed_at_nanos = excluded.processed_at_nanos`).run(
    seed.key.path,
    seed.key.kind,
    seed.key.dropId,
    seed.key.documentId,
    JSON.stringify(data),
    version,
    createTime,
    updateTime,
    seed.processedAt?.seconds ?? null,
    seed.processedAt?.nanos ?? null,
  );
  if (typedRecovery) {
    const receiptRecoveryJson = Object.hasOwn(seed.data, 'receiptRecovery') ? JSON.stringify(seed.data.receiptRecovery) : null;
    const record = previousRecovery
      ? updateDeliveryRecoveryRecord(previousRecovery, { receiptRecoveryJson }, previousRecovery.updatedAtMs)
      : createDeliveryRecoveryRecord({ parentPath: seed.key.path, receiptRecoveryJson, generation: crypto.randomUUID(), nowMs: 0 });
    const row = deliveryRecoveryRow(record);
    const columns = Object.keys(row);
    if (previousRecovery) {
      const updates = columns.filter((column) => column !== 'parent_path');
      harness.database.prepare(`UPDATE commerce_delivery_recovery SET ${updates.map((column) => `${column} = ?`).join(', ')} WHERE parent_path = ?`)
        .run(...updates.map((column) => row[column]), seed.key.path);
    } else {
      harness.database.prepare(`INSERT INTO commerce_delivery_recovery (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`)
        .run(...columns.map((column) => row[column]));
    }
    harness.database.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').run(guardId);
  }
  if (typedCheckout) {
    const row = stripeCheckoutStateRow(stripeCheckoutStateFromDocument(seed.key.path, seed.data, version));
    const columns = Object.keys(row);
    harness.database.prepare(`INSERT INTO commerce_stripe_checkout_state (${columns.join(', ')})
      VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT(document_path) DO UPDATE SET
      ${columns.filter((column) => column !== 'document_path').map((column) => `${column} = excluded.${column}`).join(', ')}`)
      .run(...columns.map((column) => row[column]));
    harness.database.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').run(guardId);
  }
}

export function applyCommerceDocumentFixtureEpoch(
  harness: CommerceD1Harness,
  mutations: readonly CommerceDocumentFixtureMutation[],
): void {
  if (!mutations.length) throw new TypeError('A commerce fixture epoch requires at least one mutation.');
  harness.database.exec('BEGIN');
  try {
    const fences = harness.database.prepare(`SELECT name, sql FROM sqlite_schema
      WHERE type = 'trigger' AND name IN ('commerce_notification_legacy_insert_fence', 'commerce_notification_legacy_update_fence',
        'commerce_pack_status_legacy_insert_fence', 'commerce_pack_status_legacy_update_fence')`).all();
    for (const fence of fences) harness.database.exec(`DROP TRIGGER ${String(fence.name)}`);
    for (const mutation of mutations) {
      if (mutation.type === 'upsert') writeCommerceDocument(harness, mutation.seed);
      else {
        const recovery = harness.database.prepare('SELECT * FROM commerce_delivery_recovery WHERE parent_path = ?').get(mutation.key.path);
        const guardId = crypto.randomUUID();
        if (recovery) harness.database.prepare(`INSERT INTO commerce_commit_guards
          (guard_id, expectations_json, expected_documents_revision, created_at_ms, delivery_recovery_paths_json, delivery_recovery_expectations_json)
          VALUES (?, '[]', NULL, 0, ?, ?)`).run(guardId, JSON.stringify([mutation.key.path]), JSON.stringify([
            { parentPath: mutation.key.path, generation: recovery.generation, revision: recovery.revision },
          ]));
        harness.database.prepare('DELETE FROM commerce_documents WHERE document_path = ?').run(mutation.key.path);
        if (recovery) harness.database.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').run(guardId);
      }
    }
    harness.database.exec(`UPDATE commerce_authority_control
      SET documents_revision = documents_revision + 1,
        updated_at_ms = updated_at_ms + 1
      WHERE singleton = 1`);
    const invalid = harness.database.prepare(`SELECT EXISTS (
      SELECT 1
      FROM commerce_delivery_owner_revisions AS owner_revision
      JOIN commerce_authority_control AS control ON control.singleton = 1
      WHERE owner_revision.revision > control.documents_revision
    ) AS invalid`).get()!.invalid;
    if (invalid) throw new Error('Commerce fixture owner revision exceeds the global revision.');
    for (const fence of fences) harness.database.exec(String(fence.sql));
    harness.database.exec('COMMIT');
  } catch (error) {
    harness.database.exec('ROLLBACK');
    throw error;
  }
}

export function seedCommerceDocuments(
  harness: CommerceD1Harness,
  seeds: readonly CommerceDocumentSeed[],
): void {
  applyCommerceDocumentFixtureEpoch(
    harness,
    seeds.map((seed) => ({ type: 'upsert', seed })),
  );
}

export function seedCommerceDocument(
  harness: CommerceD1Harness,
  seed: CommerceDocumentSeed,
): void {
  seedCommerceDocuments(harness, [seed]);
}

export function seedNotificationOutbox(harness: CommerceD1Harness, value: NotificationOutboxRecord): void {
  const row = parseNotificationOutboxRecord(value);
  harness.database.prepare(`INSERT INTO commerce_notification_outbox (
    parent_path, family, drop_id, generation, outcome, state, entries_json, revision,
    attempt_count, next_attempt_at_ms, claim_id, claim_expires_at_ms, retry_until_ms,
    created_at_ms, updated_at_ms, last_error_code
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  ON CONFLICT(parent_path, family) DO UPDATE SET
    generation = excluded.generation, outcome = excluded.outcome, state = excluded.state,
    entries_json = excluded.entries_json, revision = excluded.revision, attempt_count = excluded.attempt_count,
    next_attempt_at_ms = excluded.next_attempt_at_ms, claim_id = excluded.claim_id,
    claim_expires_at_ms = excluded.claim_expires_at_ms, retry_until_ms = excluded.retry_until_ms,
    created_at_ms = excluded.created_at_ms, updated_at_ms = excluded.updated_at_ms,
    last_error_code = excluded.last_error_code`).run(
    row.parentPath, row.family, row.dropId, row.generation, row.outcome, row.state, JSON.stringify(row.entries),
    row.revision, row.attemptCount, row.nextAttemptAtMs, row.claimId, row.claimExpiresAtMs, row.retryUntilMs,
    row.createdAtMs, row.updatedAtMs, row.lastErrorCode,
  );
}

export function seedPackStatusOutbox(harness: CommerceD1Harness, value: PackStatusOutboxRecord): void {
  const row = packStatusOutboxRow(value);
  const columns = Object.keys(row);
  harness.database.prepare(`INSERT INTO commerce_pack_status_outbox (${columns.join(', ')})
    VALUES (${columns.map(() => '?').join(', ')}) ON CONFLICT(parent_path) DO UPDATE SET
    ${columns.filter((column) => column !== 'parent_path').map((column) => `${column} = excluded.${column}`).join(', ')}`)
    .run(...columns.map((column) => row[column]));
}
