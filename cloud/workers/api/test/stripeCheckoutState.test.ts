import assert from 'node:assert/strict';
import test from 'node:test';
import {
  hydrateStripeCheckoutState,
  parseStripeCheckoutStateRow,
  stripeCheckoutStateFromDocument,
  stripeCheckoutStateMetadata,
  stripeCheckoutStateRow,
} from '../../../../shared/stripeCheckoutState.ts';
import { CommerceWriteConflict, D1CommerceRepository, commerceFieldValue, commerceKeys, type CommerceDocumentWriteData } from '../src/commerceRepository.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';

const key = commerceKeys.stripeCheckout('drop', 'cs_state');

test('checkout state validates exact scalars and hydration never revives cleared historical fields', () => {
  const legacy = { status: 'processing', processingAttemptId: 'old', nextFulfillmentRetryAt: 300, updatedAt: 100,
    stripeSessionSummary: { id: 'cs_state' } };
  const state = stripeCheckoutStateFromDocument(key.path, { status: 'fulfilled', updatedAt: 200 }, 2);
  assert.deepEqual(parseStripeCheckoutStateRow(stripeCheckoutStateRow(state)), state);
  const hydrated = hydrateStripeCheckoutState(legacy, state);
  assert.equal(hydrated.status, 'fulfilled');
  assert.equal(Object.hasOwn(hydrated, 'processingAttemptId'), false);
  assert.equal(Object.hasOwn(hydrated, 'nextFulfillmentRetryAt'), false);
  assert.deepEqual(stripeCheckoutStateMetadata(hydrated), { stripeSessionSummary: { id: 'cs_state' } });
  assert.equal(legacy.status, 'processing');
  for (const fields of [{ status: 'other' }, { status: 'created', updatedAt: '100' },
    { status: 'processing', processingAttemptCount: -1 }, { status: 'processing', processingLeaseExpiresAt: 0.5 }]) {
    assert.throws(() => stripeCheckoutStateFromDocument(key.path, fields, 1), /Invalid Stripe checkout state/);
  }
  assert.throws(() => parseStripeCheckoutStateRow({ document_path: key.path, document_version: 1, status: 'created' }),
    /Invalid Stripe checkout state/);
});

test('checkout state-only writes preserve metadata JSON and bump the parent without rewriting its payload', async () => {
  const writes: string[] = [];
  const harness = createCommerceD1Harness({
    observeStatement: ({ method, sql }) => { if (method === 'run') writes.push(sql); } });
  seedCommerceDocument(harness, { key, data: { status: 'processing', processingAttemptId: 'old',
    nextFulfillmentRetryAt: 400, updatedAt: 100, metadata: { kept: true } } });
  const original = harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').get(key.path)!.document_json;
  const repository = new D1CommerceRepository(harness.db);
  await repository.run(Date.now(), (unit) => unit.update(key, {
    status: 'fulfilled', processingAttemptId: commerceFieldValue.delete(),
    nextFulfillmentRetryAt: commerceFieldValue.delete(), updatedAt: commerceFieldValue.serverTimestamp(),
  }));
  const current = await repository.get(key);
  assert.equal(current?.version, 2);
  assert.equal(current?.data.status, 'fulfilled');
  assert.equal(Object.hasOwn(current!.data, 'processingAttemptId'), false);
  assert.equal(Object.hasOwn(current!.data, 'nextFulfillmentRetryAt'), false);
  assert.equal(harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').get(key.path)!.document_json, original);
  const parentWrites = writes.filter((sql) => /(?:INSERT INTO|UPDATE) commerce_documents\b/.test(sql));
  assert.equal(parentWrites.length, 1);
  assert.doesNotMatch(parentWrites[0], /document_json/);
  assert.equal(harness.database.prepare('SELECT document_version FROM commerce_stripe_checkout_state WHERE document_path = ?').get(key.path)!.document_version, 2);
  await repository.run(Date.now(), (unit) => unit.update(key, { metadata: { changed: true }, updatedAt: commerceFieldValue.serverTimestamp() }));
  const raw = JSON.parse(String(harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').get(key.path)!.document_json));
  assert.equal(raw.status, undefined);
  assert.equal(raw.processingAttemptId, undefined);
  assert.deepEqual(raw.metadata, { changed: true });
  assert.equal((await repository.get(key))?.data.status, 'fulfilled');
});

test('checkout updates persist timestamp projections even when the metadata JSON is unchanged', async (context) => {
  for (const clear of [false, true]) {
    const writes: string[] = [];
    const harness = createCommerceD1Harness({
      observeStatement: ({ method, sql }) => { if (method === 'run') writes.push(sql); },
    });
    context.after(() => harness.database.close());
    seedCommerceDocument(harness, { key,
      data: { status: 'created', ...(clear ? {} : { processedAt: 1000 }) },
      processedAt: { seconds: 1, nanos: 1 },
    });
    const repository = new D1CommerceRepository(harness.db);
    const before = harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').get(key.path)!.document_json;
    await repository.run(Date.now(), (unit) => unit.update(key, {
      processedAt: clear ? commerceFieldValue.delete() : commerceFieldValue.timestamp(1, 2),
    }));
    const current = (await repository.get(key))!;
    assert.deepEqual(current.processedAt, clear ? null : { seconds: 1, nanos: 2 });
    assert.equal(current.version, 2);
    assert.equal(harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?').get(key.path)!.document_json, before);
    const parentWrites = writes.filter((sql) => /(?:INSERT INTO|UPDATE) commerce_documents\b/.test(sql));
    assert.equal(parentWrites.length, 1);
    assert.doesNotMatch(parentWrites[0], /document_json/);
  }
});

test('checkout creation and replacement preserve literal dotted keys while patches guard lifecycle fields', async context => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const metadata = { 'status.tag': 'legacy', 'updatedAt.source': 'import' };
  const data = { ...metadata, status: 'created', updatedAt: 100 };
  await repository.run(100, unit => unit.create(key, data));
  const created = await repository.get(key);
  assert.ok(created);
  assert.deepEqual(created.data, data);
  await repository.run(200, unit => unit.set(key, { ...created.data, status: 'processing' }));
  const replaced = await repository.stripeCheckouts.get(key);
  assert.deepEqual(replaced?.metadata, metadata);
  assert.equal(replaced?.state.status, 'processing');
  assert.equal(replaced?.state.updatedAt, 100);

  const patch = { 'status.tag': 'changed' };
  const invalid = { code: 'invalid-argument', message: 'Invalid Stripe checkout state.' };
  await repository.run(300, async unit => {
    await unit.get(key);
    assert.throws(() => unit.previewUpdate(key, patch), invalid);
    await assert.rejects(unit.update(key, patch), invalid);
    await assert.rejects(unit.set(key, patch, { merge: true }), invalid);
  });
  assert.deepEqual(await repository.stripeCheckouts.get(key), replaced);
});

test('checkout mutations reject invalid state before changing either persisted row', async (context) => {
  const invalidData: CommerceDocumentWriteData[] = [
    { status: 'other' },
    { status: 'processing', processingAttemptId: '' },
    { status: 'processing', processingAttemptCount: -1 },
    { status: 'processing', processingLeaseExpiresAt: 0.5 },
    { status: 'created', updatedAt: '100' },
  ];
  for (const operation of ['create', 'replace', 'merge', 'update'] as const) {
    const harness = createCommerceD1Harness();
    context.after(() => harness.database.close());
    if (operation !== 'create') seedCommerceDocument(harness, { key, data: { status: 'created', metadata: { kept: true } } });
    const repository = new D1CommerceRepository(harness.db);
    const parent = harness.database.prepare('SELECT * FROM commerce_documents WHERE document_path = ?').get(key.path);
    const state = harness.database.prepare('SELECT * FROM commerce_stripe_checkout_state WHERE document_path = ?').get(key.path);
    for (const data of invalidData) {
      await assert.rejects(repository.run(Date.now(), async (unit) => {
        if (operation === 'create') await unit.create(key, data);
        else if (operation === 'update') await unit.update(key, data);
        else await unit.set(key, data, { merge: operation === 'merge' });
      }), { code: 'invalid-argument', message: 'Invalid Stripe checkout state.' });
      assert.deepEqual(harness.database.prepare('SELECT * FROM commerce_documents WHERE document_path = ?').get(key.path), parent);
      assert.deepEqual(harness.database.prepare('SELECT * FROM commerce_stripe_checkout_state WHERE document_path = ?').get(key.path), state);
    }
    if (operation === 'merge' || operation === 'update') {
      await assert.rejects(repository.run(Date.now(), (unit) => operation === 'update'
        ? unit.update(key, { 'status.nested': 'processing' })
        : unit.set(key, { 'status.nested': 'processing' }, { merge: true })),
      { code: 'invalid-argument', message: 'Invalid Stripe checkout state.' });
    }
  }
});

test('checkout version overflow is rejected even for state-only updates', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  seedCommerceDocument(harness, { key, data: { status: 'created' }, version: Number.MAX_SAFE_INTEGER });
  const repository = new D1CommerceRepository(harness.db);
  await assert.rejects(repository.run(Date.now(), (unit) => unit.update(key, { status: 'processing' })),
    { code: 'invalid-argument', message: 'Invalid Stripe checkout state.' });
  assert.equal((await repository.get(key))?.version, Number.MAX_SAFE_INTEGER);
  assert.equal(harness.database.prepare('SELECT document_version FROM commerce_stripe_checkout_state WHERE document_path = ?')
    .get(key.path)!.document_version, Number.MAX_SAFE_INTEGER);
});

test('checkout staged creation and metadata patches survive subsequent state-only updates', async (context) => {
  for (const create of [true, false]) {
    const harness = createCommerceD1Harness();
    context.after(() => harness.database.close());
    const initial = { status: 'created', metadata: { count: 1, tags: ['initial'], removed: true } };
    if (!create) seedCommerceDocument(harness, { key, data: initial });
    const repository = new D1CommerceRepository(harness.db);
    await repository.run(Date.now(), async (unit) => {
      const original = create ? await unit.create(key, initial) : (await unit.get(key))!;
      await unit.update(key, { 'metadata.count': commerceFieldValue.increment(2),
        'metadata.tags': commerceFieldValue.arrayUnion('initial', 'added'),
        'metadata.removed': commerceFieldValue.delete(), status: 'fulfillment_pending' });
      await unit.update(key, { status: 'processing', processingAttemptCount: commerceFieldValue.increment(1),
        updatedAt: commerceFieldValue.serverTimestamp() });
      assert.deepEqual(original.data, initial);
    });
    const record = (await repository.get(key))!;
    const metadata = { count: 3, tags: ['initial', 'added'] };
    assert.deepEqual(record.data.metadata, metadata);
    assert.equal(record.data.status, 'processing');
    assert.equal(record.data.processingAttemptCount, 1);
    assert.equal(record.version, 3);
    assert.deepEqual(JSON.parse(String(harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?')
      .get(key.path)!.document_json)), { metadata });
    assert.equal(harness.database.prepare('SELECT document_version FROM commerce_stripe_checkout_state WHERE document_path = ?')
      .get(key.path)!.document_version, record.version);
  }
});

test('checkout replacement and delete-recreate keep lifecycle state out of metadata', async (context) => {
  for (const recreate of [false, true]) {
    const harness = createCommerceD1Harness();
    context.after(() => harness.database.close());
    seedCommerceDocument(harness, { key, data: { status: 'processing', processingAttemptId: 'historical',
      updatedAt: 100, metadata: { old: true }, removed: true } });
    const repository = new D1CommerceRepository(harness.db);
    const replacement = { status: 'fulfilled', updatedAt: 200, metadata: { replaced: true } };
    await repository.run(Date.now(), async (unit) => {
      if (recreate) {
        await unit.delete(key);
        await unit.create(key, replacement);
      } else await unit.set(key, replacement);
    });
    const record = (await repository.get(key))!;
    assert.deepEqual(record.data, replacement);
    assert.equal(record.version, 2);
    assert.deepEqual(JSON.parse(String(harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?')
      .get(key.path)!.document_json)), { metadata: { replaced: true } });
    assert.equal(harness.database.prepare('SELECT document_version FROM commerce_stripe_checkout_state WHERE document_path = ?')
      .get(key.path)!.document_version, record.version);
  }
});

test('checkout state shares optimistic conflicts and commits terminal outbox rows atomically', async () => {
  const harness = createCommerceD1Harness();
  seedCommerceDocument(harness, { key, data: { status: 'fulfillment_pending', updatedAt: 100 } });
  const repository = new D1CommerceRepository(harness.db);
  const first = await repository.begin(Date.now());
  const second = await repository.begin(Date.now());
  await first.get(key);
  await second.get(key);
  await first.update(key, { status: 'processing', processingAttemptId: 'winner' });
  await second.update(key, { status: 'processing', processingAttemptId: 'loser' });
  await first.commit();
  await assert.rejects(second.commit(), CommerceWriteConflict);
  assert.equal((await repository.get(key))?.data.processingAttemptId, 'winner');
  await repository.run(Date.now(), async (unit) => {
    await unit.get(key);
    await unit.update(key, { status: 'fulfilled', processingAttemptId: commerceFieldValue.delete() });
    await unit.enqueueNotificationOutbox({ parentPath: key.path, family: 'stripe_terminal', dropId: 'drop',
      generation: crypto.randomUUID(), outcome: 'fulfilled', retryUntilMs: Date.now() + 60000,
      entries: [{ kind: 'buyer_order_received', jobId: crypto.randomUUID(), idempotencyKey: 'drop:1:order_received', state: 'pending' }] });
  });
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_notification_outbox_stripe_due').get()!.count, 1);
  await repository.run(Date.now(), (unit) => unit.update(key, { status: 'fulfillment_pending' }));
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_notification_outbox_stripe_due').get()!.count, 0);
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_commit_guards').get()!.count, 0);
});

test('checkout batches reject omitted typed-state writes and stale legacy writers without partial changes', async () => {
  const harness = createCommerceD1Harness();
  seedCommerceDocument(harness, { key, data: { status: 'created', updatedAt: 100 } });
  const guard = crypto.randomUUID();
  await assert.rejects(harness.db.batch([
    harness.db.prepare(`INSERT INTO commerce_commit_guards (guard_id, expectations_json, created_at_ms, stripe_checkout_paths_json)
      VALUES (?, '[]', 0, ?)`).bind(guard, JSON.stringify([key.path])),
    harness.db.prepare('UPDATE commerce_documents SET version = version + 1 WHERE document_path = ?').bind(key.path),
    harness.db.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').bind(guard),
  ]), /stripe checkout state commit is incomplete/);
  assert.equal(harness.database.prepare('SELECT version FROM commerce_documents WHERE document_path = ?').get(key.path)!.version, 1);
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_commit_guards').get()!.count, 0);
  await assert.rejects(harness.db.prepare("UPDATE commerce_documents SET version = version + 1, document_json = json_set(document_json, '$.status', 'fulfilled') WHERE document_path = ?").bind(key.path).run(), /legacy stripe checkout state writes are disabled/);
  await assert.rejects(harness.db.prepare("UPDATE commerce_stripe_checkout_state SET status = 'fulfilled' WHERE document_path = ?").bind(key.path).run(), /stripe checkout state is unavailable/);
  await new D1CommerceRepository(harness.db).run(Date.now(), (unit) => unit.delete(key));
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_stripe_checkout_state').get()!.count, 0);
});

test('the Worker rejects unmigrated Commerce schemas even when every store is activated', async context => {
  const harness = createCommerceD1Harness({ commerceStorageRetirementMigration: false });
  context.after(() => harness.database.close());
  context.mock.method(console, 'error', () => {});
  seedCommerceDocument(harness, { key, data: { status: 'created', updatedAt: 100 } });
  const repository = new D1CommerceRepository(harness.db);
  await assert.rejects(repository.get(key), { code: 'unavailable' });
  await assert.rejects(repository.get(commerceKeys.stripeCheckout('drop', 'cs_absent')), { code: 'unavailable' });
  await assert.rejects(repository.queryManualReviewCheckouts({ dropId: 'drop', limit: 25 }), { code: 'unavailable' });
  await assert.rejects(repository.countManualReviewCheckouts(['drop']), { code: 'unavailable' });
  await assert.rejects(repository.queryStaleStripeFulfillments(100), { code: 'unavailable' });
  await assert.rejects(repository.queryDueStripeTerminalNotifications(100), { code: 'unavailable' });
  const unit = await repository.begin(Date.now());
  await assert.rejects(unit.get(commerceKeys.stripeCheckout('drop', 'cs_absent')), { code: 'unavailable' });
  await assert.rejects(unit.getMany([commerceKeys.stripeCheckout('drop', 'cs_absent')]), { code: 'unavailable' });
  await assert.rejects(repository.run(Date.now(), (unit) => unit.create(commerceKeys.stripeCheckout('drop', 'cs_new'),
    { status: 'created', updatedAt: 100 })), { code: 'unavailable' });
  const other = commerceKeys.claimCode('CODE');
  await assert.rejects(repository.run(Date.now(), (unit) => unit.create(other, { status: 'unclaimed' })), { code: 'unavailable' });
  await assert.rejects(repository.get(other), { code: 'unavailable' });
  assert.equal(harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_documents').get()?.count, 1);
});
