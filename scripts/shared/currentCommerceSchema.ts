import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { accountId, databases } from '../../cloud/workers/api/resources.ts';
import { PREORDER_CARD_IDS } from '../../shared/preorderCardIds.generated.ts';
import { COMMERCE_D1_NOW_MS_SQL, queryRemoteCommerceD1Batch, sqlString, type CommerceD1Row, type queryRemoteCommerceD1 } from './commerceD1Maintenance.ts';
import { sequentialD1QueryBatch } from './commerceD1Audit.ts';
import { sqlSchemaFingerprint } from './sqlSchemaFingerprint.ts';
import { readCommerceSchemaManifest, selectCommerceSchemaCheckpoint, type CommerceSchemaManifest, type CommerceSchemaCheckpoint } from './commerceSchemaManifest.ts';
import type { D1MaintenanceQueryBatch } from './d1MaintenanceRunner.ts';

type CheckCommerceD1Query = typeof queryRemoteCommerceD1;
function fail(message: string): never { throw new Error(message); }

const MIGRATIONS_SQL = 'SELECT id, name FROM d1_migrations ORDER BY id';
const PREORDER_CARDS_SQL = 'SELECT card_id FROM commerce_preorder_cards ORDER BY card_id';
const INTEGRITY_QUERIES = { quick: 'PRAGMA quick_check', foreignKeys: 'PRAGMA foreign_key_check' };
const SCHEMA_QUERIES = {
  catalog: `SELECT type, name, sql FROM sqlite_schema
    WHERE sql IS NOT NULL AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
      AND NOT (type = 'table' AND name = 'd1_migrations')
    ORDER BY name`,
  tables: `SELECT name, strict
    FROM pragma_table_list
    WHERE schema = 'main' AND type <> 'view' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*'
      AND name <> 'd1_migrations'
    ORDER BY name`,
};

function validateCommerceSchema(
  checkpoint: CommerceSchemaCheckpoint,
  { catalog, tables }: Record<keyof typeof SCHEMA_QUERIES, CommerceD1Row[]>,
  migration: string,
): void {
  const invalidObject = (name: string): never => fail(`Commerce D1 schema ${name} is invalid at ${migration}.`);
  const objects = new Map<string, CommerceD1Row>();
  for (const row of catalog) {
    const key = `${String(row.type)}:${String(row.name)}`;
    if (objects.has(key)) invalidObject(String(row.name));
    objects.set(key, row);
  }
  for (const { type, name, fingerprint } of checkpoint.objects) {
    const key = `${type}:${name}`;
    const row = objects.get(key);
    if (typeof row?.sql !== 'string' || sqlSchemaFingerprint(row.sql) !== fingerprint) invalidObject(name);
    objects.delete(key);
  }
  const expectedTables = checkpoint.objects.filter(({ type }) => type === 'table').map(({ name }) => name).sort();
  if (tables.length !== expectedTables.length || tables.some((row, index) => row.name !== expectedTables[index] || row.strict !== 1)) {
    fail('Commerce D1 authoritative strict table inventory is invalid.');
  }
  for (const row of objects.values()) {
    if (row.type === 'trigger') fail('Commerce D1 trigger inventory is invalid.');
    invalidObject(String(row.name));
  }
}

export function validateCommercePreorderCards(rows: CommerceD1Row[], expected = PREORDER_CARD_IDS): void {
  if (!isDeepStrictEqual(rows.map(row => row.card_id), expected)) fail('Commerce D1 preorder catalog is invalid.');
}

export function commercePreorderCardsSql(expected = PREORDER_CARD_IDS): string {
  return `${PREORDER_CARDS_SQL} LIMIT ${expected.length + 1}`;
}

function auditTarget(manifest: CommerceSchemaManifest, rows: CommerceD1Row[]) {
  const ledger = rows.map(({ id, name }) => [id, name]);
  const key = createHash('sha256').update(JSON.stringify([
    accountId, databases.commerce.id, manifest.migrations, ledger,
  ])).digest('hex');
  const name = manifest.migrations.at(-1)!.name;
  const matches = `singleton = 1 AND migration_name = ${sqlString(name)} AND audit_key = '${key}'`;
  const current = `(SELECT json_group_array(json_array(id, name))
    FROM (${MIGRATIONS_SQL} LIMIT ${rows.length + 1})) = ${sqlString(JSON.stringify(ledger))}`;
  return {
    statusSql: `SELECT ${current} AS current_ledger, EXISTS (
      SELECT 1 FROM commerce_migration_audit WHERE ${matches} AND pending_attempt IS NULL
    ) AS audited`,
    begin(query: CheckCommerceD1Query) {
      const attempt = randomUUID();
      const result = query(`INSERT INTO commerce_migration_audit (singleton, migration_name, audit_key, updated_at_ms, pending_attempt)
        SELECT 1, ${sqlString(name)}, '${key}', ${COMMERCE_D1_NOW_MS_SQL}, '${attempt}' WHERE ${current}
        ON CONFLICT(singleton) DO UPDATE SET migration_name = excluded.migration_name,
          audit_key = excluded.audit_key, updated_at_ms = excluded.updated_at_ms, pending_attempt = excluded.pending_attempt
        RETURNING pending_attempt`);
      if (result.length !== 1 || result[0].pending_attempt !== attempt) fail('Commerce migration history changed before the audit.');
      return function complete() {
        const updated = query(`UPDATE commerce_migration_audit SET pending_attempt = NULL, updated_at_ms = ${COMMERCE_D1_NOW_MS_SQL}
          WHERE ${matches} AND pending_attempt = '${attempt}' AND ${current} RETURNING audit_key`);
        if (updated.length !== 1 || updated[0].audit_key !== key) {
          fail('Commerce migration history changed during the audit or a newer audit started.');
        }
      };
    },
  };
}

function checkpointFor(manifest: CommerceSchemaManifest, migrations: CommerceD1Row[]): CommerceSchemaCheckpoint {
  const checkpoint = selectCommerceSchemaCheckpoint(manifest, migrations.map(migration => migration.name));
  if (migrations.length === manifest.migrations.length && !isDeepStrictEqual(checkpoint.preorderCardIds, PREORDER_CARD_IDS)) {
    fail('Commerce D1 catalog differs from the generated application catalog.');
  }
  return checkpoint;
}

export function checkCommerceDeploymentSchema(queryBatch: D1MaintenanceQueryBatch) {
  const manifest = readCommerceSchemaManifest();
  const migrations = `${MIGRATIONS_SQL} LIMIT ${manifest.migrations.length + 1}`;
  const rows = queryBatch({ migrations, ...SCHEMA_QUERIES });
  const checkpoint = checkpointFor(manifest, rows.migrations);
  const applied = manifest.migrations[rows.migrations.length - 1].name;
  validateCommerceSchema(checkpoint, rows, applied);
  if (rows.migrations.length < manifest.migrations.length) {
    const cards = checkpoint.preorderCardIds;
    const queries: Record<string, string> = { migrations };
    if (cards) queries.preorderCards = commercePreorderCardsSql(cards);
    if (applied === '0062_delivery_recovery_inputs.sql') {
      queries.wipe = 'SELECT EXISTS (SELECT 1 FROM commerce_wipe_guards) AS pending';
    }
    const confirmed = queryBatch(queries);
    if (!isDeepStrictEqual(confirmed.migrations, rows.migrations)) fail('Commerce migration history changed during preflight.');
    if (cards) validateCommercePreorderCards(confirmed.preorderCards, cards);
    if (queries.wipe) {
      const pending = confirmed.wipe?.length === 1 ? confirmed.wipe[0].pending : undefined;
      if (pending === 1) {
        fail('Keep Commerce paused. Resume wipe-drop with the original 0062 tooling before applying 0063. See scripts/docs/commerce_operations.md#resume-a-wipe-before-0063.');
      }
      if (pending !== 0) fail('Could not verify Commerce wipe state.');
    }
    return null;
  }
  return auditTarget(manifest, rows.migrations);
}

export function commerceReleaseAction(full: boolean, queryBatch = queryRemoteCommerceD1Batch) {
  const target = checkCommerceDeploymentSchema(queryBatch);
  if (!target) return 'migrate';
  if (full) return 'audit';
  const { audit } = queryBatch({ audit: target.statusSql });
  if (audit.length !== 1 || audit[0].current_ledger !== 1) fail('Commerce migration history changed during preflight.');
  return audit[0].audited === 1 ? 'ready' : 'audit';
}

function validateIntegrity({ quick, foreignKeys }: Record<keyof typeof INTEGRITY_QUERIES, CommerceD1Row[]>): void {
  if (quick.length !== 1 || quick[0].quick_check !== 'ok') fail('Commerce D1 quick check failed.');
  if (foreignKeys.length !== 0) fail('Commerce D1 foreign-key check failed.');
}

export function checkCurrentCommerceSchema(
  query: CheckCommerceD1Query,
  queryBatch: D1MaintenanceQueryBatch = sequentialD1QueryBatch(query),
  recordMigrationAudit = false,
) {
  if (recordMigrationAudit) {
    const target = checkCommerceDeploymentSchema(queryBatch);
    if (!target) fail('Commerce D1 requires the latest migration before auditing.');
    const complete = target.begin(query);
    const results = queryBatch({ ...INTEGRITY_QUERIES, preorderCards: PREORDER_CARDS_SQL });
    validateIntegrity(results);
    validateCommercePreorderCards(results.preorderCards);
    return complete;
  }
  const integrity = queryBatch({ ...INTEGRITY_QUERIES, migrations: MIGRATIONS_SQL });
  validateIntegrity(integrity);
  const manifest = readCommerceSchemaManifest();
  if (integrity.migrations.length !== manifest.migrations.length) {
    fail(`Commerce D1 requires the latest migration: ${manifest.migrations.at(-1)!.name}.`);
  }
  const checkpoint = checkpointFor(manifest, integrity.migrations);
  const rows = queryBatch({ ...SCHEMA_QUERIES, preorderCards: PREORDER_CARDS_SQL });
  validateCommerceSchema(checkpoint, rows, manifest.migrations.at(-1)!.name);
  validateCommercePreorderCards(rows.preorderCards);
}
