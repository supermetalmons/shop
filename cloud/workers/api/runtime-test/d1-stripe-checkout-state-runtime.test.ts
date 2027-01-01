import { activateHistoricalStorage, createD1RuntimeServer, stageCommerceMigrations } from './d1Runtime.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import { CommerceWriteConflict, D1CommerceRepository, commerceFieldValue, commerceKeys } from '../src/commerceRepository.ts';
import { stripeCheckoutStateFromDocument } from '../../../../shared/stripeCheckoutState.ts';
import { stripeCheckoutStateWriteStatement } from '../src/stripeCheckoutStateStore.ts';

function lease(db: D1Database): D1PreparedStatement {
  return db.prepare(`INSERT INTO commerce_authority_control_lease (singleton, lease_token, acquired_at_ms, expires_at_ms)
    VALUES (1, '00000000-0000-4000-8000-000000000026', CAST(strftime('%s', 'now') AS INTEGER) * 1000,
      CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000)`);
}

function drained(db: D1Database): D1PreparedStatement {
  return db.prepare(`UPDATE commerce_authority_control SET paused_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000,
    updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1`);
}

function resume(db: D1Database): D1PreparedStatement[] {
  return [db.prepare(`UPDATE commerce_authority_control SET authority_state = 'd1', revision = revision + 1,
    paused_at_ms = NULL, updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1`),
  db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1')];
}

test('real D1 expands checkout storage without disrupting legacy writes, then activates atomic typed state', async (context) => {
  const migrations = stageCommerceMigrations(context, 25);
  const server = await createD1RuntimeServer(migrations.directory);
  try {
    await server.listen();
    const worker = server.getWorker<Env>('mons-shop-api');
    await worker.applyD1Migrations('COMMERCE_DB');
    const { COMMERCE_DB: db } = await worker.getEnv();
    await db.batch([lease(db), drained(db),
      ...activateHistoricalStorage(db, ['commerce_notification_outbox_control']),
      ...resume(db),
    ]);
    const key = commerceKeys.stripeCheckout('drop', 'cs_legacy');
    const legacy = { status: 'processing', processingAttemptId: 'legacy-attempt', nextFulfillmentRetryAt: 300,
      updatedAt: 100, retained: { provider: true } };
    await db.batch([
      db.prepare(`INSERT INTO commerce_documents (document_path, document_kind, drop_id, document_id, document_json,
        version, create_time, update_time) VALUES (?, 'stripe_checkout', 'drop', 'cs_legacy', ?, 1,
        '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`).bind(key.path, JSON.stringify(legacy)),
      db.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    migrations.stageThrough(26);
    await worker.applyD1Migrations('COMMERCE_DB');
    await db.batch([
      db.prepare("UPDATE commerce_documents SET document_json = json_set(document_json, '$.updatedAt', 200), version = version + 1 WHERE document_path = ?").bind(key.path),
      db.prepare('UPDATE commerce_authority_control SET documents_revision = documents_revision + 1 WHERE singleton = 1'),
    ]);
    const repository = new D1CommerceRepository(db);
    await assert.rejects(repository.get(key), { code: 'unavailable' });
    await assert.rejects(repository.stripeCheckouts.get(key), { code: 'unavailable' });
    const sourceJson = (await db.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').bind(key.path).first<{ document_json: string }>())!.document_json;
    await db.batch([lease(db),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1`),
      drained(db),
      db.prepare(`UPDATE commerce_stripe_checkout_state_control SET preparation_state = 'preparing',
        source_documents_revision = (SELECT documents_revision FROM commerce_authority_control WHERE singleton = 1) WHERE singleton = 1`),
    ]);
    const imported = stripeCheckoutStateFromDocument(key.path, JSON.parse(sourceJson), 2);
    await stripeCheckoutStateWriteStatement(db, imported).run();
    await assert.rejects(db.batch(resume(db)), /cutover is incomplete/);
    await db.prepare("UPDATE commerce_stripe_checkout_state_control SET preparation_state = 'ready', prepared_at_ms = 0 WHERE singleton = 1").run();
    await db.prepare("UPDATE commerce_stripe_checkout_state_control SET storage_mode = 'table' WHERE singleton = 1").run();
    await db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1').run();
    migrations.stageThrough(30);
    await worker.applyD1Migrations('COMMERCE_DB');
    await db.batch([lease(db), ...activateHistoricalStorage(db, ['commerce_pack_status_outbox_control', 'commerce_delivery_recovery_control']),
      db.prepare('DELETE FROM commerce_authority_control_lease WHERE singleton = 1')]);
    migrations.stageThrough();
    await worker.applyD1Migrations('COMMERCE_DB');
    await db.batch([lease(db), ...resume(db)]);
    const first = await repository.begin(Date.now());
    const stale = await repository.begin(Date.now());
    const checkout = await first.stripeCheckouts.get(key);
    assert.ok(checkout);
    assert.deepEqual(checkout.state, imported);
    assert.deepEqual(checkout.metadata, { retained: { provider: true } });
    await stale.get(key);
    await first.stripeCheckouts.update(key, { status: 'processing', processingAttemptId: 'winner', updatedAt: commerceFieldValue.serverTimestamp() });
    await stale.update(key, { processingAttemptId: 'loser' });
    await first.commit();
    await assert.rejects(stale.commit(), CommerceWriteConflict);
    await repository.run(Date.now(), async (unit) => {
      assert.equal((await unit.stripeCheckouts.get(key))?.state.processingAttemptId, 'winner');
      await unit.stripeCheckouts.update(key, { status: 'fulfilled', processingAttemptId: commerceFieldValue.delete(),
        nextFulfillmentRetryAt: commerceFieldValue.delete(), updatedAt: commerceFieldValue.serverTimestamp() });
      await unit.enqueueNotificationOutbox({ parentPath: key.path, family: 'stripe_terminal', dropId: 'drop',
        generation: crypto.randomUUID(), outcome: 'fulfilled', retryUntilMs: Date.now() + 60000,
        entries: [{ kind: 'buyer_order_received', jobId: crypto.randomUUID(), idempotencyKey: 'drop:1:order_received', state: 'pending' }] });
    });
    const record = (await repository.get(key))!;
    const completed = await repository.stripeCheckouts.get(key);
    assert.ok(completed);
    assert.equal(completed.state.documentVersion, record.version);
    assert.equal(completed.state.status, 'fulfilled');
    assert.equal(completed.state.processingAttemptId, null);
    assert.equal(Object.hasOwn(completed.metadata, 'nextFulfillmentRetryAt'), false);
    assert.equal(record.version, 4);
    assert.equal(record.data.status, 'fulfilled');
    assert.equal(Object.hasOwn(record.data, 'processingAttemptId'), false);
    assert.equal(Object.hasOwn(record.data, 'nextFulfillmentRetryAt'), false);
    const metadata = await db.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').bind(key.path).first<string>('document_json');
    assert.deepEqual(JSON.parse(metadata!), { retained: legacy.retained });
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_notification_outbox_stripe_due').first<{ count: number }>())!.count, 1);
    const guardId = crypto.randomUUID();
    await assert.rejects(db.batch([
      db.prepare(`INSERT INTO commerce_commit_guards (guard_id, expectations_json, created_at_ms, stripe_checkout_paths_json)
        VALUES (?, '[]', 0, ?)`).bind(guardId, JSON.stringify([key.path])),
      db.prepare('UPDATE commerce_documents SET version = version + 1 WHERE document_path = ?').bind(key.path),
      db.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').bind(guardId),
    ]), /stripe checkout state commit is incomplete/);
    assert.equal((await repository.get(key))!.version, 4);
    await assert.rejects(db.prepare("UPDATE commerce_documents SET document_json = json_set(document_json, '$.status', 'processing'), version = version + 1 WHERE document_path = ?").bind(key.path).run(), /legacy stripe checkout state writes are disabled/);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_commit_guards').first<{ count: number }>())!.count, 0);
    const projectionKey = commerceKeys.stripeCheckout('drop', 'cs_projection');
    await repository.run(Date.now(), (unit) => unit.create(projectionKey, {
      status: 'created', processedAt: commerceFieldValue.timestamp(1, 1),
    }));
    await repository.run(Date.now(), (unit) => unit.update(projectionKey, {
      processedAt: commerceFieldValue.timestamp(1, 2),
    }));
    assert.deepEqual((await repository.get(projectionKey))!.processedAt, { seconds: 1, nanos: 2 });
    await repository.run(Date.now(), (unit) => unit.delete(projectionKey));
    await db.batch([lease(db),
      db.prepare(`UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
        paused_at_ms = NULL, updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1`),
      drained(db), db.prepare('DELETE FROM commerce_documents WHERE document_path = ?').bind(key.path),
    ]);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_stripe_checkout_state').first<{ count: number }>())!.count, 0);
    assert.equal((await db.prepare('SELECT COUNT(*) AS count FROM commerce_notification_outbox').first<{ count: number }>())!.count, 0);
    assert.deepEqual((await db.prepare('PRAGMA foreign_key_check').all()).results, []);
  } finally {
    await server.close();
  }
});
