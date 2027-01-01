import { activateHistoricalStorage, createD1RuntimeServer, stageCommerceMigrations } from './d1Runtime.ts';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { CommerceWriteConflict, D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';
import { deliveryRecoveryWriteStatement } from '../src/deliveryRecoveryPersistence.ts';
import { deliveryRecoveryPageQuery, deliveryRecoveryStateQuery } from '../src/commerceQueries.ts';
import { advanceDeliveryRecovery, createDeliveryRecoveryRecord } from '../../../../shared/deliveryRecoveryState.ts';

const SQL_NOW = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
const LEASE = '00000000-0000-4000-8000-000000000030';

function lease(db: D1Database): D1PreparedStatement {
  return db.prepare(`INSERT INTO commerce_authority_control_lease (singleton, lease_token, acquired_at_ms, expires_at_ms)
    VALUES (1, '${LEASE}', ${SQL_NOW}, ${SQL_NOW} + 60000)`);
}

function drained(db: D1Database): D1PreparedStatement {
  return db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = ${SQL_NOW}, updated_at_ms = ${SQL_NOW} WHERE singleton = 1`);
}

function pause(db: D1Database): D1PreparedStatement[] {
  return [lease(db), db.prepare(`UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
    paused_at_ms = NULL, updated_at_ms = ${SQL_NOW} WHERE singleton = 1`), drained(db)];
}

function resume(db: D1Database): D1PreparedStatement[] {
  return [db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
    paused_at_ms = NULL, updated_at_ms = ${SQL_NOW} WHERE singleton = 1`),
  db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1')];
}

test('native D1 delivery recovery cutover preserves state, fences old writers and commits independent CAS atomically', async (context) => {
  const migrations = stageCommerceMigrations(context, 29);
  const server = await createD1RuntimeServer(migrations.directory);
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const { COMMERCE_DB: db } = await worker.getEnv();
    await db.batch([lease(db), drained(db),
      ...activateHistoricalStorage(db, ['commerce_notification_outbox_control', 'commerce_stripe_checkout_state_control', 'commerce_pack_status_outbox_control']),
      ...resume(db),
    ]);
    const key = commerceKeys.deliveryOrder('card_nft_2', '7');
    const legacy = { preparedProbeCount: '2.9', leaseExpiresAt: 2_000.5, nextPreparedProbeAt: 90_000.5,
      pendingSubmission: { signature: 'pending', unknown: true }, unknown: [true, null] };
    await db.batch([
      db.prepare(`INSERT INTO commerce_documents (document_path, document_kind, drop_id, document_id,
        document_json, version, create_time, update_time)
        VALUES (?, 'delivery_order', ?, ?, ?, 1, '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`)
        .bind(key.path, key.dropId, key.documentId, JSON.stringify({ owner: 'owner', status: 'prepared', createdAt: 1_000, receiptRecovery: legacy })),
      db.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    migrations.stageThrough(30);
    await worker.applyD1Migrations('COMMERCE_DB');
    assert.deepEqual(await db.prepare('SELECT storage_mode, preparation_state FROM commerce_delivery_recovery_control').first(),
      { storage_mode: 'legacy', preparation_state: 'idle' });
    const repository = new D1CommerceRepository(db);
    await assert.rejects(repository.getRecoverySnapshot(key), { code: 'unavailable' });
    await db.batch([
      db.prepare("UPDATE commerce_documents SET document_json = json_set(document_json, '$.legacyMetadata', 1), version = version + 1 WHERE document_path = ?").bind(key.path),
      db.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    await db.batch([...pause(db), db.prepare(`UPDATE commerce_delivery_recovery_control SET preparation_state = 'preparing',
      source_documents_revision = (SELECT documents_revision FROM commerce_authority_control WHERE singleton = 1)`)]);
    await assert.rejects(db.batch(resume(db)), /delivery recovery cutover is incomplete/);
    await db.prepare("UPDATE commerce_delivery_recovery_control SET preparation_state = 'ready', prepared_at_ms = 0").run();
    await assert.rejects(db.prepare("UPDATE commerce_delivery_recovery_control SET storage_mode = 'table'").run(), /preparation is incomplete/);
    await db.prepare("UPDATE commerce_delivery_recovery_control SET preparation_state = 'preparing'").run();
    const imported = createDeliveryRecoveryRecord({ parentPath: key.path, receiptRecoveryJson: JSON.stringify(legacy),
      generation: crypto.randomUUID(), nowMs: 1_000 });
    await deliveryRecoveryWriteStatement(db, imported, null).run();
    await db.batch([
      db.prepare("UPDATE commerce_delivery_recovery_control SET preparation_state = 'ready', prepared_at_ms = 0"),
      db.prepare("UPDATE commerce_delivery_recovery_control SET storage_mode = 'table'"),
      db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1'),
    ]);
    migrations.stageThrough(32);
    await worker.applyD1Migrations('COMMERCE_DB');
    const { name: cleanupName, sql: cleanup } = migrations.stageThrough(33);
    const beforeCleanup = await db.prepare('SELECT * FROM commerce_documents WHERE document_path = ?').bind(key.path).first<Record<string, unknown>>();
    const guardsBeforeCleanup = (await db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all()).results;
    const revisionsBeforeCleanup = (await db.prepare('SELECT * FROM commerce_document_path_revisions ORDER BY document_path').all()).results;
    const authorityBeforeCleanup = await db.prepare('SELECT * FROM commerce_authority_control').first();
    writeFileSync(join(migrations.directory, cleanupName), `${cleanup}\nINSERT INTO commerce_preorder_cards (card_id) VALUES (0);`);
    await assert.rejects(worker.applyD1Migrations('COMMERCE_DB'), /CHECK constraint failed/);
    assert.deepEqual(await db.prepare('SELECT * FROM commerce_documents WHERE document_path = ?').bind(key.path).first(), beforeCleanup);
    assert.deepEqual((await db.prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' ORDER BY name").all()).results, guardsBeforeCleanup);
    assert.equal(await db.prepare('SELECT name FROM d1_migrations WHERE name = ?').bind(cleanupName).first(), null);
    writeFileSync(join(migrations.directory, cleanupName), cleanup);
    await worker.applyD1Migrations('COMMERCE_DB');
    const cleaned = await db.prepare('SELECT * FROM commerce_documents WHERE document_path = ?').bind(key.path).first<Record<string, unknown>>();
    const originalMetadata = JSON.parse(String(beforeCleanup!.document_json));
    delete originalMetadata.receiptRecovery;
    assert.deepEqual(JSON.parse(String(cleaned!.document_json)), originalMetadata);
    assert.deepEqual({ ...cleaned, document_json: null }, { ...beforeCleanup, document_json: null });
    assert.deepEqual((await db.prepare('SELECT * FROM commerce_document_path_revisions ORDER BY document_path').all()).results, revisionsBeforeCleanup);
    assert.deepEqual(await db.prepare('SELECT * FROM commerce_authority_control').first(), authorityBeforeCleanup);
    migrations.stageThrough(61);
    await worker.applyD1Migrations('COMMERCE_DB');
    const recoveryBefore = await db.prepare('SELECT * FROM commerce_delivery_recovery WHERE parent_path = ?').bind(key.path).first();
    migrations.stageThrough(62);
    await worker.applyD1Migrations('COMMERCE_DB');
    assert.deepEqual(await db.prepare('SELECT * FROM commerce_delivery_recovery WHERE parent_path = ?').bind(key.path).first(), recoveryBefore);
    assert.deepEqual(await db.prepare(`SELECT recovery_delivery_id, recovery_created_at_ms, recovery_metadata_valid
      FROM commerce_documents WHERE document_path = ?`).bind(key.path).first(),
      { recovery_delivery_id: 7, recovery_created_at_ms: 1_000, recovery_metadata_valid: 1 });
    migrations.stageThrough();
    await worker.applyD1Migrations('COMMERCE_DB');
    assert.deepEqual(await db.prepare('SELECT * FROM commerce_authority_control').first(), authorityBeforeCleanup);
    await db.batch([lease(db), ...resume(db)]);
    const snapshot = await repository.getRecoverySnapshot(key);
    assert.ok(snapshot);
    assert.deepEqual(snapshot.state, imported);
    assert.deepEqual(snapshot.order.data.receiptRecovery, legacy);
    assert.equal((await repository.get(key))?.data.receiptRecovery, undefined);
    await assert.rejects(db.prepare('UPDATE commerce_documents SET version = version + 1 WHERE document_path = ?').bind(key.path).run(), /guarded write/);
    await assert.rejects(db.prepare('DELETE FROM commerce_documents WHERE document_path = ?').bind(key.path).run(), /guarded deletion/);
    const before = await db.prepare('SELECT document_json, version, update_time FROM commerce_documents WHERE document_path = ?').bind(key.path).first();
    const authorityBefore = await db.prepare('SELECT documents_revision FROM commerce_authority_control').first();
    const first = await repository.begin(2_000);
    const second = await repository.begin(2_000);
    const firstSnapshot = await first.getRecoverySnapshot(key);
    const secondSnapshot = await second.getRecoverySnapshot(key);
    assert.ok(firstSnapshot && secondSnapshot);
    const promoted = advanceDeliveryRecovery(firstSnapshot.state, {
      leaseId: LEASE, leaseExpiresAtMs: 90_000, attemptCount: 1, lastAttemptAtMs: 2_000,
    }, 2_000);
    first.stageRecovery(promoted);
    second.stageRecovery(advanceDeliveryRecovery(secondSnapshot.state, { journal: { pendingSubmission: null } }, 2_000));
    await first.commit();
    await assert.rejects(second.commit(), CommerceWriteConflict);
    assert.deepEqual(await db.prepare('SELECT document_json, version, update_time FROM commerce_documents WHERE document_path = ?').bind(key.path).first(), before);
    assert.deepEqual(await db.prepare('SELECT documents_revision FROM commerce_authority_control').first(), authorityBefore);
    const current = await repository.getRecoverySnapshot(key);
    assert.ok(current);
    assert.deepEqual(current.state, promoted);
    assert.deepEqual(current.order.data.receiptRecovery, { ...legacy, leaseExpiresAt: 90_000, attemptCount: 1, lastAttemptAt: 2_000 });
    assert.deepEqual(await db.prepare(`SELECT revision, typed_revision, lease_id, lease_expires_at_ms, attempt_count, last_attempt_at_ms,
      processing_retry_at_ms, prepared_probe_count, receipt_recovery_json FROM commerce_delivery_recovery WHERE parent_path = ?`)
      .bind(key.path).first(), {
      revision: 2, typed_revision: 2, lease_id: LEASE, lease_expires_at_ms: 90_000, attempt_count: 1, last_attempt_at_ms: 2_000,
      processing_retry_at_ms: 32_000, prepared_probe_count: 2, receipt_recovery_json: JSON.stringify(legacy),
    });

    const rollbackState = advanceDeliveryRecovery(current.state, {
      leaseId: null, leaseExpiresAtMs: null, journal: { pendingSubmission: null, lastErrorCode: 'retry' },
    }, 3_000);
    await assert.rejects(db.batch([
      db.prepare(`INSERT INTO commerce_commit_guards (guard_id, expectations_json, created_at_ms,
        delivery_recovery_expectations_json, delivery_recovery_paths_json) VALUES ('rollback', ?, 3000, ?, ?)`)
        .bind(JSON.stringify([{ path: key.path, version: current.order.version }]), JSON.stringify([{
          parentPath: key.path, generation: current.state.generation, revision: current.state.revision,
        }]), JSON.stringify([key.path])),
      db.prepare("UPDATE commerce_documents SET document_json = json_set(document_json, '$.status', 'processing'), version = version + 1 WHERE document_path = ?").bind(key.path),
      deliveryRecoveryWriteStatement(db, rollbackState, current.state),
      db.prepare("SELECT json('invalid json')"),
    ]), /malformed JSON/);
    assert.deepEqual(await repository.getRecoverySnapshot(key), current);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_commit_guards').first<{ count: number }>())!.count, 0);

    await db.prepare('ANALYZE').run();
    const pageQuery = deliveryRecoveryPageQuery({ owner: 'owner', phase: 'prepared', limit: 9 });
    const plan = (await db.prepare(`EXPLAIN QUERY PLAN ${pageQuery.sql}`).bind(...pageQuery.bindings)
      .all<{ detail: string }>()).results.map((row) => row.detail).join('\n');
    assert.match(plan, /SEARCH document USING INDEX commerce_documents_delivery_owner_status/);
    assert.doesNotMatch(plan, /USE TEMP B-TREE/);
    const summary = deliveryRecoveryStateQuery('owner', 3_000, 3_000);
    const program = await db.prepare(`EXPLAIN ${summary.sql}`).bind(...summary.bindings).all<{ p4: string | null }>();
    assert.ok(!program.results.some(row => /json_(extract|type)\(/i.test(row.p4 ?? '')));
    const summaryRow = await db.prepare(summary.sql).bind(...summary.bindings).first();
    assert.deepEqual(summaryRow, { remaining_processing: 0, next_check_at: 90_000.5, invalid_count: 0 });

    const skipped = [
      { key: commerceKeys.deliveryOrder('card_nft_2', '8'), dropId: ' ' },
      { key: commerceKeys.deliveryOrder('Card_Nft_2', '9'), dropId: 'card_nft_2' },
      { key: commerceKeys.deliveryOrder('retired_drop', '10'), dropId: 'retired_drop' },
    ];
    await repository.run(3_500, async unit => {
      for (const { key, dropId } of skipped) await unit.create(key, { owner: 'owner', status: 'processing', deliveryId: null, dropId });
    });
    assert.deepEqual(await db.prepare(summary.sql).bind(...summary.bindings).first(),
      { remaining_processing: 3, next_check_at: 90_000.5, invalid_count: 0 });
    await repository.run(3_600, async unit => {
      for (const { key } of skipped) await unit.delete(key, { mustExist: true });
    });

    const temporary = commerceKeys.deliveryOrder('runtime', 'temporary');
    await repository.run(4_000, (unit) => unit.create(temporary, { status: 'prepared', receiptRecovery: null }));
    assert.equal((await repository.getRecoverySnapshot(temporary))?.state.receiptRecoveryJson, 'null');
    await repository.run(5_000, (unit) => unit.delete(temporary, { mustExist: true }));
    assert.equal(await repository.get(temporary), null);
    assert.equal(await db.prepare('SELECT parent_path FROM commerce_delivery_recovery WHERE parent_path = ?').bind(temporary.path).first(), null);
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
    await db.batch(pause(db));
    await assert.rejects(repository.getRecoverySnapshot(key), { code: 'unavailable' });
    await assert.rejects(db.prepare('DELETE FROM commerce_documents WHERE document_path = ?').bind(key.path).run(), /guarded deletion/);
  } finally {
    await server.close();
  }
});
