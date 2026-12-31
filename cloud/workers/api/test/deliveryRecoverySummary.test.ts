import assert from 'node:assert/strict';
import test from 'node:test';
import { deliveryRecoveryStateQuery } from '../src/commerceQueries.ts';
import {
  CommerceRepositoryError,
  D1CommerceRepository,
  commerceFieldValue,
  commerceKeys,
  type CommerceDocumentData,
  type CommerceJsonValue,
} from '../src/commerceRepository.ts';
import { fetchDeliveryRecoveryState, orderResultBase } from '../src/deliveryRecoveryStore.ts';
import { resolveDeliveryRecoveryIdentity } from '../src/deliveryOrderIdentity.ts';
import {
  createCommerceD1Harness,
  seedCommerceDocuments,
  type CommerceD1CallObservation,
} from './commerceD1Harness.ts';

test('recovery summaries aggregate timing fields while preserving owner scope and malformed delivery identities', async (context) => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const largeValue = 'x'.repeat(100_000);
  seedCommerceDocuments(harness, [
    {
      key: commerceKeys.deliveryOrder('card_nft_2', '1'),
      data: { owner: 'owner', status: 'processing', receiptRecovery: { lastAttemptAt: 90_000, leaseExpiresAt: 140_000 } },
    },
    { key: commerceKeys.deliveryOrder('card_nft_2', 'malformed'), data: { owner: 'owner', status: 'processing' } },
    {
      key: commerceKeys.deliveryOrder('clear_cards', '2'),
      data: {
        owner: 'owner', status: 'prepared', createdAt: 1_000, items: [largeValue], addressSnapshot: { encrypted: largeValue },
        receiptRecovery: { preparedProbeCount: 0, nextPreparedProbeAt: 80_000, pendingSubmission: { signedTx: largeValue } },
      },
    },
    { key: commerceKeys.deliveryOrder('card_nft_2', '3'), data: { owner: 'other', status: 'processing' } },
    { key: commerceKeys.deliveryOrder('card_nft_2', '4'), data: { owner: 'owner', status: 'ready_to_ship' } },
    { key: commerceKeys.stripeCheckout('card_nft_2', '5'), data: { owner: 'owner', status: 'processing' } },
  ]);
  const repository = new D1CommerceRepository(harness.db);
  assert.deepEqual(await repository.queryDeliveryRecoveryState({ owner: 'owner', nowMs: 100_000 }), {
    remainingProcessing: 2, nextCheckAt: 80_000,
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one authoritative batch.');
  assert.equal(calls[0].statements.length, 2);
  const query = deliveryRecoveryStateQuery('owner', 100_000, 100_000);
  assert.equal(calls[0].statements[1].sql, query.sql);
  assert.match(calls[0].statements[0].sql, /commerce_delivery_recovery_control/);
  assert.doesNotMatch(query.sql, /ORDER BY|document_json|receipt_recovery_json/);
  const plan = harness.database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`).all(...query.bindings)
    .map((row) => row.detail).join('\n');
  assert.match(plan, /SEARCH document USING INDEX commerce_documents_delivery_owner_status/);
  assert.doesNotMatch(plan, /SCAN document|USE TEMP B-TREE/);
  const program = harness.database.prepare(`EXPLAIN ${query.sql}`).all(...query.bindings);
  assert.deepEqual(program.filter(row => /json_(extract|type)\(/i.test(String(row.p4))), []);
  const projected = harness.database.prepare(query.sql).all(...query.bindings);
  assert.equal(projected.length, 1);
  assert.deepEqual({ ...projected[0] }, { remaining_processing: 2, next_check_at: 80_000, invalid_count: 0 });
  assert.ok(JSON.stringify(projected).length < 150);
  await assert.rejects(repository.queryDeliveryRecoveryState({ owner: '', nowMs: 100_000 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument');
  assert.equal(calls.length, 1);
});

test('recovery deadlines match delivery identity checks for legacy and malformed fields', async context => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const whitespace = Array.from({ length: 0x10000 }, (_, i) => String.fromCharCode(i)).filter(c => !c.trim()).join('');
  const cases: Array<[string, CommerceDocumentData, string?]> = [
    ['1', {}], ['2', { deliveryId: null, dropId: null }], ['3', { deliveryId: 3, dropId: '' }],
    ['4', { deliveryId: '\u2000\t4\n', dropId: '\uFEFF CARD_NFT_2\u00A0' }],
    ['5', { deliveryId: '5' }, 'Card_Nft_2'], ['6', { dropId: 'wrong_drop' }],
    ['7', { dropId: ' ' }], ['8', { dropId: true }], ['9', { dropId: 9 }, '9'],
    ['10', { deliveryId: 11 }], ['11', { deliveryId: '12' }], ['12', { deliveryId: '012' }],
    ['13', { deliveryId: '13.0' }], ['14', { deliveryId: 14.5 }], ['15', { deliveryId: [15] }],
    ['16', { deliveryId: '1.6e1' }], ['17', { deliveryId: '' }], ['1', { deliveryId: true }, 'clear_cards'],
    ['0', {}], ['01', {}], ['legacy', {}], ['9007199254740991', {}], ['9007199254740992', {}],
    ['18', {}, '_bad'], ['19', {}, 'bad!'], ['20', {}, 'a'.repeat(65)], ['21', { dropId: '111\u212A' }, '111k'],
    ['22', { dropId: whitespace + 'CARD_NFT_2' + whitespace, deliveryId: whitespace + '22' + whitespace }],
    ['23', { dropId: 'card_nft_2\u200B' }], ['24', { deliveryId: '24\u0085' }], ['25', {}, 'unconfigured_drop'],
  ];
  const documents = cases.map(([id, data, dropId = 'card_nft_2'], index) => ({
    key: commerceKeys.deliveryOrder(dropId, id),
    data: { ...data, owner: `owner-${index}`, status: index % 2 ? 'prepared' : 'processing' },
  }));
  seedCommerceDocuments(harness, documents);
  const repository = new D1CommerceRepository(harness.db);
  const projected = harness.database.prepare(`SELECT recovery_delivery_id FROM commerce_documents
    INDEXED BY commerce_documents_delivery_owner_status WHERE document_kind = 'delivery_order' AND owner = ?`);
  for (const { key, data } of documents) {
    assert.equal(projected.get(data.owner)?.recovery_delivery_id, resolveDeliveryRecoveryIdentity(key, data)?.deliveryId ?? null, key.path);
    const state = await repository.queryDeliveryRecoveryState({ owner: data.owner, nowMs: 100, preparedNowMs: 200 });
    const due = data.status === 'processing' ? 100 : 200;
    assert.deepEqual(state, {
      remainingProcessing: data.status === 'processing' ? 1 : 0,
      nextCheckAt: orderResultBase({ key, data }) ? due : null,
    }, key.path);
  }
});

test('committed order edits refresh recovery inputs without rewriting the recovery journal', async context => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder('card_nft_2', '7');
  const summary = (owner = 'owner') => repository.queryDeliveryRecoveryState({ owner, nowMs: 100, preparedNowMs: 200 });
  await repository.run(1_000, unit => unit.create(key, {
    owner: 'owner', status: 'prepared', createdAt: commerceFieldValue.serverTimestamp(),
    receiptRecovery: { preparedProbeCount: 1 },
  }));
  const original = await repository.getRecoverySnapshot(key);
  assert.ok(original);
  assert.deepEqual(await summary(), { remainingProcessing: 0, nextCheckAt: 121_000 });
  await repository.run(2_000, unit => unit.update(key, { deliveryId: '07', status: 'processing' }));
  assert.deepEqual(await summary(), { remainingProcessing: 1, nextCheckAt: null });
  await repository.run(3_000, unit => unit.set(key, {
    owner: 'other', deliveryId: ' 7 ', createdAt: 2_000.5, status: 'prepared',
  }, { merge: true }));
  assert.deepEqual(await summary(), { remainingProcessing: 0, nextCheckAt: null });
  assert.deepEqual(await summary('other'), { remainingProcessing: 0, nextCheckAt: 122_000.5 });
  await repository.run(4_000, unit => unit.set(key, { owner: 'owner', status: 'prepared' }));
  assert.deepEqual(await summary(), { remainingProcessing: 0, nextCheckAt: 200 });
  assert.deepEqual((await repository.getRecoverySnapshot(key))?.state, original.state);
  await repository.run(5_000, unit => unit.delete(key));
  assert.deepEqual(await summary(), { remainingProcessing: 0, nextCheckAt: null });
});

test('recovery summaries preserve legacy timing values, retry leases, and prepared probe exhaustion', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const cases: Array<{ data: CommerceDocumentData; expected: number | null }> = [
    { data: { status: 'processing' }, expected: 100_000 },
    { data: { status: 'processing', receiptRecovery: { lastAttemptAt: 90_000 } }, expected: 120_000 },
    { data: { status: 'processing', receiptRecovery: { lastAttemptAt: 90_000, leaseExpiresAt: 150_000 } }, expected: 150_000 },
    { data: { status: 'processing', receiptRecovery: { lastAttemptAt: 1, leaseExpiresAt: 2 } }, expected: 100_000 },
    { data: { status: 'prepared', createdAt: 1_000 }, expected: 31_000 },
    { data: { status: 'prepared', createdAt: 1_000.25 }, expected: 31_000.25 },
    { data: { status: 'prepared', createdAt: 1_000, receiptRecovery: { preparedProbeCount: '1' } }, expected: 121_000 },
    { data: { status: 'prepared', createdAt: 1_000, receiptRecovery: { preparedProbeCount: true } }, expected: 121_000 },
    { data: { status: 'prepared', createdAt: 1_000, receiptRecovery: { preparedProbeCount: [2.9] } }, expected: 601_000 },
    { data: { status: 'prepared', createdAt: 1_000, receiptRecovery: { preparedProbeCount: -1 } }, expected: 31_000 },
    { data: { status: 'prepared', receiptRecovery: { preparedProbeCount: 3, nextPreparedProbeAt: 50_000 } }, expected: null },
    { data: { status: 'prepared', receiptRecovery: { preparedProbeCount: 'Infinity', nextPreparedProbeAt: 50_000 } }, expected: 50_000 },
    { data: { status: 'prepared', createdAt: -1 }, expected: 100_000 },
    { data: { status: 'prepared', createdAt: 0 }, expected: 100_000 },
  ];
  const malformedValues: CommerceJsonValue[] = [null, '200000', true, [], [200_000], {}, { seconds: 200 }];
  for (const value of malformedValues) {
    cases.push(
      { data: { status: 'processing', receiptRecovery: { lastAttemptAt: value, leaseExpiresAt: value } }, expected: 100_000 },
      { data: { status: 'prepared', createdAt: value, receiptRecovery: { nextPreparedProbeAt: value } }, expected: 100_000 },
      { data: { status: 'prepared', createdAt: 1_000, receiptRecovery: value }, expected: 31_000 },
    );
  }
  seedCommerceDocuments(harness, cases.map(({ data }, index) => ({
    key: commerceKeys.deliveryOrder('card_nft_2', String(index + 1)), data: { ...data, owner: `owner-${index}` },
  })));
  const repository = new D1CommerceRepository(harness.db);
  for (const [index, { data, expected }] of cases.entries()) {
    assert.deepEqual(await repository.queryDeliveryRecoveryState({ owner: `owner-${index}`, nowMs: 100_000, preparedNowMs: 100_000 }), {
      remainingProcessing: data.status === 'processing' ? 1 : 0, nextCheckAt: expected,
    }, JSON.stringify(data));
  }
});

test('recovery responses retain the live prepared fallback clock independently of processing time', async (context) => {
  context.mock.method(Date, 'now', () => 200_000);
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  seedCommerceDocuments(harness, [{ key: commerceKeys.deliveryOrder('card_nft_2', '1'), data: { owner: 'owner', status: 'prepared' } }]);
  const repository = new D1CommerceRepository(harness.db);
  assert.deepEqual(await fetchDeliveryRecoveryState({ repository, nowMs: 100_000, signal: new AbortController().signal }, 'owner', 100_000), {
    remainingProcessing: 0, nextCheckAt: 200_000,
  });
  assert.deepEqual(await repository.queryDeliveryRecoveryState({ owner: 'owner', nowMs: 100_000, preparedNowMs: 100_000 }), {
    remainingProcessing: 0, nextCheckAt: 100_000,
  });
});

test('a mismatched document path fails the summary even when the delivery ID would be skipped', async context => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const key = commerceKeys.deliveryOrder('card_nft_2', '7');
  seedCommerceDocuments(harness, [{ key: { ...key, documentId: '8' }, data: { owner: 'owner', status: 'processing' } }]);
  await assert.rejects(new D1CommerceRepository(harness.db).queryDeliveryRecoveryState({ owner: 'owner', nowMs: 1 }),
    { code: 'unavailable' });
});

test('recovery summaries fail closed on corrupt aggregates', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  seedCommerceDocuments(harness, [{ key: commerceKeys.deliveryOrder('drop', '1'), data: { owner: 'owner', status: 'processing' } }]);
  const corruptions = [
    { invalid_count: 1 }, { invalid_count: null }, { remaining_processing: -1 },
    { remaining_processing: '1' }, { next_check_at: '90000' }, { next_check_at: Number.NaN },
  ];
  for (const corruption of corruptions) {
    const database = new Proxy(harness.db, {
      get(target, property, receiver) {
        if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
          const results = await target.batch<Record<string, unknown>>(statements);
          return [results[0], { ...results[1], results: results[1].results.map((row) => ({ ...row, ...corruption })) }];
        };
        return Reflect.get(target, property, receiver);
      },
    });
    await assert.rejects(new D1CommerceRepository(database).queryDeliveryRecoveryState({ owner: 'owner', nowMs: 100_000 }),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable', JSON.stringify(corruption));
  }
});


test('recovery summary rejects missing state instead of hiding outstanding orders', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  seedCommerceDocuments(harness, [{ key: commerceKeys.deliveryOrder('drop', '7'), data: { owner: 'owner', status: 'processing' } }]);
  harness.database.exec('DROP TRIGGER commerce_delivery_recovery_delete_guard');
  harness.database.exec('DELETE FROM commerce_delivery_recovery');
  await assert.rejects(new D1CommerceRepository(harness.db).queryDeliveryRecoveryState({ owner: 'owner', nowMs: 1 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable');
});


test('recovery summary rejects invalid stored lease identities', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const key = commerceKeys.deliveryOrder('drop', '7');
  seedCommerceDocuments(harness, [{ key, data: { owner: 'owner', status: 'processing' } }]);
  const state = harness.database.prepare('SELECT generation, revision FROM commerce_delivery_recovery WHERE parent_path = ?').get(key.path)!;
  const guardId = crypto.randomUUID();
  harness.database.prepare(`INSERT INTO commerce_commit_guards
    (guard_id, expectations_json, created_at_ms, delivery_recovery_expectations_json)
    VALUES (?, '[]', 0, ?)`).run(guardId, JSON.stringify([{ parentPath: key.path, ...state }]));
  harness.database.prepare('UPDATE commerce_delivery_recovery SET lease_id = ?, revision = revision + 1 WHERE parent_path = ?')
    .run('x'.repeat(36), key.path);
  harness.database.prepare('DELETE FROM commerce_commit_guards WHERE guard_id = ?').run(guardId);
  await assert.rejects(new D1CommerceRepository(harness.db).queryDeliveryRecoveryState({ owner: 'owner', nowMs: 1 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'unavailable');
});
