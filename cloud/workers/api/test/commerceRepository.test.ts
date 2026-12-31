import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { deliveryOrderOwnersQuery, fulfillmentFigureInputsQuery } from '../src/commerceQueries.ts';
import { LITTLE_SWAG_BOXES_DROP_ID } from '../../../../shared/fulfillmentDuplicates.ts';
import { MAX_FULFILLMENT_ORDER_DROPS } from '../../../../shared/fulfillmentOrdersPagination.ts';
import { parseReadyNotificationCandidate, parseStripeTerminalNotificationCandidate } from '../src/commerceDiscoveryCandidates.ts';
import {
  CommerceRepositoryError,
  CommerceWriteConflict,
  D1CommerceRepository,
  commerceFieldValue,
  commerceKeyFromPath,
  commerceKeys,
  type CommerceDocumentData,
  type CommerceDocumentKey,
  type CommerceDocumentKind,
} from '../src/commerceRepository.ts';
import { commerceD1DocumentIdentity } from '../../../../scripts/shared/commerceD1Maintenance.ts';
import { d1RetryCount } from '../src/commerceRepositorySupport.ts';
import {
  type CommerceD1BatchObservation,
  type CommerceD1CallObservation,
  createCommerceD1Harness,
  seedCommerceDocument,
  seedCommerceDocuments,
  seedNotificationOutbox,
} from './commerceD1Harness.ts';
import type { NotificationOutboxEntry, NotificationOutboxFamily } from '../../../../shared/notificationOutbox.ts';
import { manualReviewDocumentCursor } from '../../../../shared/fulfillmentManualReviewPagination.ts';

function seedQueryNotification(
  harness: ReturnType<typeof createCommerceD1Harness>,
  key: CommerceDocumentKey,
  args: {
    family?: NotificationOutboxFamily;
    dueAtMs?: number;
    claimed?: boolean;
    state?: 'pending' | 'queued' | 'failed';
    outcome?: 'fulfilled' | 'manual_review';
    entries?: NotificationOutboxEntry[];
  } = {},
): void {
  const family = args.family ?? 'ready';
  const state = args.state ?? 'pending';
  const dueAtMs = args.dueAtMs ?? 0;
  seedNotificationOutbox(harness, {
    parentPath: key.path, family, dropId: key.dropId!, generation: crypto.randomUUID(),
    outcome: family === 'stripe_terminal' ? args.outcome ?? 'fulfilled' : null,
    state, entries: args.entries ?? [{
      kind: args.outcome === 'manual_review' ? 'stripe_checkout_manual_review' : 'buyer_order_received',
      jobId: crypto.randomUUID(), idempotencyKey: `${key.dropId}:${key.documentId}:notification`, state,
    }],
    revision: 1, attemptCount: 0, nextAttemptAtMs: state === 'pending' ? dueAtMs : null,
    claimId: args.claimed ? crypto.randomUUID() : null, claimExpiresAtMs: args.claimed ? dueAtMs : null,
    retryUntilMs: 10_000, createdAtMs: 0, updatedAtMs: 0, lastErrorCode: null,
  });
}

function pauseCommerce(harness: ReturnType<typeof createCommerceD1Harness>): void {
  const nowMsSql = "CAST(strftime('%s', 'now') AS INTEGER) * 1000";
  harness.database.exec(`INSERT INTO commerce_authority_control_lease (
    singleton, lease_token, acquired_at_ms, expires_at_ms
  ) VALUES (
    1, '123e4567-e89b-42d3-a456-426614174000',
    ${nowMsSql}, ${nowMsSql} + 60000
  )`);
  harness.database.exec(`UPDATE commerce_authority_control SET
    authority_state = 'paused', revision = revision + 1, paused_at_ms = NULL,
    updated_at_ms = ${nowMsSql}
    WHERE singleton = 1`);
  harness.database.exec('DELETE FROM commerce_authority_control_lease');
}

function isUnavailableCommerceError(error: unknown): boolean {
  assert.ok(error instanceof CommerceRepositoryError);
  assert.equal(error.code, 'unavailable');
  return true;
}

function assertAuthoritativeReadBatch(observation: CommerceD1BatchObservation): void {
  assert.equal(observation.statements.length, 2);
  const authoritySql = observation.statements[0].sql.replace(/\s+/g, ' ');
  const dataSql = observation.statements[1].sql.replace(/\s+/g, ' ');
  assert.match(
    authoritySql,
    /FROM commerce_authority_control WHERE singleton = 1/,
  );
  if (/FROM commerce_pack_status_outbox /.test(dataSql)) {
    assert.match(authoritySql, /SELECT storage_mode FROM commerce_pack_status_outbox_control/);
    return;
  }
  assert.match(dataSql, /(?:FROM|JOIN) commerce_documents/);
  if (/INDEXED BY commerce_(?:documents_drop_processed|delivery_orders_visibility)_cursor/.test(dataSql)) {
    assert.match(dataSql, /LIMIT CASE WHEN EXISTS \(SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state = 'd1'\) THEN \? ELSE 0 END/);
  } else if (/INDEXED BY commerce_(?:stripe_checkouts_manual_review|delivery_orders_shipment)_cursor/.test(dataSql)) {
    assert.match(dataSql, /EXISTS \(SELECT 1 FROM commerce_authority_control WHERE singleton = 1 AND authority_state = 'd1'\)/);
  } else if (dataSql.includes('recovery_state_json')) {
    assert.match(dataSql, /EXISTS \(SELECT 1 FROM commerce_authority_control AS authority/);
  } else {
    assert.match(dataSql, /FROM commerce_authority_control AS authority CROSS JOIN/);
    assert.match(dataSql, /authority\.singleton\s*=\s*1/);
  }
  assert.match(dataSql, /authority_state\s*=\s*'d1'/);
}

function transactionalReadStatements(observation: CommerceD1BatchObservation, withAuthority: boolean) {
  assert.equal(observation.statements.length, withAuthority ? 3 : 2);
  if (withAuthority) {
    assert.match(observation.statements[0].sql, /FROM commerce_authority_control WHERE singleton = 1/);
  }
  return observation.statements.slice(withAuthority ? 1 : 0);
}

function assertDeliveryOwnerReadBatch(observation: CommerceD1BatchObservation, withAuthority = false): void {
  const statements = transactionalReadStatements(observation, withAuthority);
  const revisionSql = statements[0].sql.replace(/\s+/g, ' ');
  const dataSql = statements[1].sql.replace(/\s+/g, ' ');
  assert.match(
    revisionSql,
    /SELECT COALESCE\(\( SELECT revision FROM commerce_delivery_owner_revisions WHERE owner = \? \), 0\) AS revision/,
  );
  assert.match(dataSql, /INDEXED BY commerce_documents_delivery_owner_path/);
  assert.match(dataSql, /COALESCE\(path_revision\.revision, 0\) AS path_revision/);
  assert.match(dataSql, /LEFT JOIN commerce_document_path_revisions AS path_revision ON path_revision\.document_path = document\.document_path/);
  assert.match(dataSql, /document\.document_kind = 'delivery_order' AND document\.owner = \?/);
  assert.match(dataSql, /ORDER BY document\.document_path ASC\s+LIMIT \?/);
}

function assertTransactionalPointReadBatch(observation: CommerceD1BatchObservation, withAuthority = false): void {
  const statements = transactionalReadStatements(observation, withAuthority);
  const revisionSql = statements[0].sql.replace(/\s+/g, ' ');
  const dataSql = statements[1].sql.replace(/\s+/g, ' ');
  assert.match(
    revisionSql,
    /SELECT document_path, revision FROM commerce_document_path_revisions WHERE document_path IN \(\?\)/,
  );
  assert.match(dataSql, /FROM commerce_documents WHERE document_path IN \(\?\)/);
}

function assertReadOnlyRevalidationBatch(observation: CommerceD1BatchObservation): void {
  assert.equal(observation.statements.length, 3);
  assert.match(
    observation.statements[0].sql.replace(/\s+/g, ' '),
    /FROM commerce_authority_control WHERE singleton = 1/,
  );
  assert.match(observation.statements[1].sql, /json_each\(\?\)/);
  assert.match(observation.statements[1].sql, /commerce_delivery_owner_revisions/);
  assert.match(observation.statements[2].sql, /json_each\(\?\)/);
  assert.match(observation.statements[2].sql, /commerce_documents/);
  assert.match(observation.statements[2].sql, /commerce_document_path_revisions/);
}

async function readWithSingleBatch<T>(
  calls: CommerceD1CallObservation[],
  operation: () => Promise<T>,
): Promise<T> {
  const previousCount = calls.length;
  const result = await operation();
  assert.equal(calls.length, previousCount + 1);
  const call = calls[previousCount];
  assert.equal(call.method, 'batch');
  if (call.method !== 'batch') assert.fail('Expected one D1 batch call.');
  assertAuthoritativeReadBatch(call);
  return result;
}

test('repository and maintenance readers round-trip every commerce document kind', () => {
  const cases: Record<CommerceDocumentKind, [CommerceDocumentKey, string]> = {
    claim_code: [commerceKeys.claimCode('ABC'), 'claimCodes/ABC'],
    delivery_order: [commerceKeys.deliveryOrder('poncho', '7'), 'drops/poncho/deliveryOrders/7'],
    stripe_checkout: [commerceKeys.stripeCheckout('poncho', 'cs_1'), 'drops/poncho/stripeCheckouts/cs_1'],
    box_assignment: [commerceKeys.boxAssignment('poncho', 'asset'), 'drops/poncho/boxAssignments/asset'],
    dude_assignment: [commerceKeys.dudeAssignment('poncho', '1'), 'drops/poncho/dudeAssignments/1'],
    dude_pool: [commerceKeys.dudePool('poncho'), 'drops/poncho/meta/dudePool'],
    offchain_order: [commerceKeys.offchainOrder('poncho', 'hash'), 'drops/poncho/offchainOrders/hash'],
    admin_irl_redeem_request: [commerceKeys.adminIrlRedeemRequest('poncho', 'id'), 'drops/poncho/adminIrlRedeemRequests/id'],
    admin_irl_redeem_pack_marker: [
      commerceKeys.adminIrlRedeemPackMarker('poncho', 'id'), 'drops/poncho/adminIrlRedeemPackMarkers/id',
    ],
    admin_irl_redeem_receipt_marker: [
      commerceKeys.adminIrlRedeemReceiptMarker('poncho', 'id'), 'drops/poncho/adminIrlRedeemReceiptMarkers/id',
    ],
  };
  for (const [kind, [key, path]] of Object.entries(cases)) {
    assert.equal(key.kind, kind);
    assert.equal(key.path, path);
    const parsed = commerceKeyFromPath(path);
    assert.deepEqual(parsed, key);
    assert.ok(Object.isFrozen(parsed));
    assert.deepEqual(commerceD1DocumentIdentity(path), { kind, dropId: key.dropId, documentId: key.documentId });
  }
});

test('repository rejects invalid key segments while maintenance skips unsupported paths', () => {
  assert.throws(() => commerceKeys.claimCode('café'), /Invalid commerce document key/);
  assert.throws(() => commerceKeys.deliveryOrder('drop', 'bad id'), /Invalid commerce document key/);
  assert.throws(() => commerceKeys.deliveryOrder('dröp', '1'), /Invalid commerce document key/);
  assert.throws(() => commerceKeys.boxAssignment('drop', 'bad/id'), /Invalid commerce document key/);
  for (const path of ['claimCodes/café', 'drops/dröp/meta/dudePool', 'drops/drop/stripeCheckouts/bad id']) {
    assert.throws(() => commerceKeyFromPath(path), { name: 'CommerceRepositoryError', code: 'invalid-argument' });
    assert.equal(commerceD1DocumentIdentity(path), null);
  }
  for (const path of ['claimCodes/', 'drops//deliveryOrders/id', 'drops/drop/meta/other', 'drops/drop/__proto__/1',
    'drops/drop/claimCodes/id', 'drops/drop/dudeAssignments/1/2', 'drops/drop/unknown/bad id']) {
    assert.equal(commerceKeyFromPath(path), null);
    assert.equal(commerceD1DocumentIdentity(path), null);
  }
});

test('D1 query telemetry reports retries rather than total attempts', () => {
  assert.equal(d1RetryCount({ total_attempts: 1 }), 0);
  assert.equal(d1RetryCount({ total_attempts: 3 }), 2);
  assert.equal(d1RetryCount({}), 0);
});

test('native writes persist canonical documents and lossless cursor timestamps', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder('poncho', '7');
  await repository.run(1_700_000_000_123, async (unit) => {
    await unit.create(key, {
      attempts: 1,
      owner: 'wallet',
      processedAt: commerceFieldValue.timestamp(1_700_000_000, 123_000_001),
      status: 'processing',
    });
  });
  await repository.run(1_700_000_001_456, async (unit) => {
    await unit.update(key, {
      attempts: commerceFieldValue.increment(2),
      status: 'ready_to_ship',
      updatedAt: commerceFieldValue.serverTimestamp(),
    });
  });

  const record = await repository.get(key);
  assert.deepEqual(record?.data, {
    attempts: 3,
    owner: 'wallet',
    processedAt: 1_700_000_000_123,
    status: 'ready_to_ship',
    updatedAt: 1_700_000_001_456,
  });
  assert.deepEqual(record?.processedAt, { seconds: 1_700_000_000, nanos: 123_000_001 });
  assert.equal(record?.version, 2);
  assert.deepEqual(
    { ...harness.database.prepare(`SELECT document_json, processed_at_seconds, processed_at_nanos
      FROM commerce_documents WHERE document_path = ?`).get(key.path) },
    {
      document_json: JSON.stringify(record?.data),
      processed_at_seconds: 1_700_000_000,
      processed_at_nanos: 123_000_001,
    },
  );
  assert.equal(
    harness.database.prepare(`SELECT COUNT(*) AS count FROM pragma_table_info('commerce_documents')
      WHERE name = 'fields_json'`).get()!.count,
    0,
  );
});

test('staged updates expose the committed transforms and version without sharing mutable data', async t => {
  const harness = createCommerceD1Harness();
  t.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder('poncho', '7');
  const now = 1_700_000_000_123;
  await repository.run(now, unit => unit.create(key, {
    shipstation: { shipmentId: 'current', label: { labelId: 'old' } },
  }));
  const staged = await repository.run(now, async unit => {
    assert.throws(() => unit.stagedDocument(key), /No pending write/);
    await unit.update(key, {
      'shipstation.label': commerceFieldValue.delete(),
      'shipstation.voidedLabelIds': ['old'],
      fulfillmentUpdatedAt: commerceFieldValue.serverTimestamp(),
    });
    unit.stagedDocument(key).data.shipstation = null;
    return unit.stagedDocument(key);
  });
  assert.equal(staged.data.fulfillmentUpdatedAt, now + 1);
  assert.deepEqual(staged.data.shipstation, { shipmentId: 'current', voidedLabelIds: ['old'] });
  assert.deepEqual(await repository.get(key), staged);
});

test('plain JSON objects with mutation-like kind fields remain document data', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.claimCode('PLAIN-JSON');
  const collisions = {
    arrayUnion: { kind: 'array-union', values: [1, 2] },
    deleteField: { kind: 'delete-field' },
    increment: { kind: 'increment', amount: 2 },
    serverTimestamp: { kind: 'server-timestamp' },
    timestamp: { kind: 'timestamp', value: { seconds: 1, nanos: 2 } },
  };

  await repository.run(10, async (unit) => {
    await unit.create(key, collisions);
  });

  assert.deepEqual((await repository.get(key))?.data, collisions);
});

test('native cursors preserve nanosecond and document-path ordering across timestamp and null pages', async (context) => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const page = (args: Parameters<D1CommerceRepository['queryFulfillmentOrders']>[0]) =>
    readWithSingleBatch(calls, () => repository.queryFulfillmentOrders(args));
  await repository.run(10, async (unit) => {
    await unit.create(commerceKeys.deliveryOrder('poncho', '1'), {
      processedAt: commerceFieldValue.timestamp(1_787_054_400, 123_000_001),
      status: 'ready_to_ship',
    });
    await unit.create(commerceKeys.deliveryOrder('poncho', '2'), {
      processedAt: commerceFieldValue.timestamp(1_787_054_400, 123_000_002),
      status: 'ready_to_ship',
    });
    await unit.create(commerceKeys.deliveryOrder('poncho', '3'), {
      processedAt: commerceFieldValue.timestamp(1_787_054_400, 123_000_002),
      status: 'ready_to_ship',
    });
  });

  assert.deepEqual(
    harness.database.prepare(`SELECT document_id, processed_at_seconds, processed_at_nanos
      FROM commerce_documents ORDER BY document_id`).all().map((row) => ({ ...row })),
    [
      { document_id: '1', processed_at_seconds: 1_787_054_400, processed_at_nanos: 123_000_001 },
      { document_id: '2', processed_at_seconds: 1_787_054_400, processed_at_nanos: 123_000_002 },
      { document_id: '3', processed_at_seconds: 1_787_054_400, processed_at_nanos: 123_000_002 },
    ],
  );

  assert.deepEqual(await page({
    dropId: 'poncho',
    limit: 10,
    startAfter: {
      processedAt: { seconds: 1_787_054_400, nanos: 123_000_001 },
      documentPath: commerceKeys.deliveryOrder('poncho', '1').path,
    },
  }), []);
  seedCommerceDocuments(harness, [
    {
      key: commerceKeys.deliveryOrder('poncho', 'older'),
      data: { status: 'ready_to_ship' },
      processedAt: { seconds: 1_787_054_399, nanos: 999_999_999 },
    },
    { key: commerceKeys.deliveryOrder('poncho', 'null-a'), data: { status: 'ready_to_ship' } },
    { key: commerceKeys.deliveryOrder('poncho', 'null-z'), data: { status: 'ready_to_ship' } },
    { key: commerceKeys.deliveryOrder('other', '4'), data: { status: 'ready_to_ship' } },
    { key: commerceKeys.deliveryOrder('poncho', 'processing'), data: { status: 'processing' } },
  ]);
  assert.deepEqual(
    (await page({ dropId: 'poncho', limit: 2 }))
      .map((record) => record.key.documentId),
    ['3', '2'],
  );
  const records = await page({
    dropId: 'poncho',
    limit: 10,
    startAfter: {
      processedAt: { seconds: 1_787_054_400, nanos: 123_000_002 },
      documentPath: 'drops/poncho/deliveryOrders/3',
    },
  });
  assert.deepEqual(records.map((record) => record.key.documentId), ['2', '1', 'older', 'null-z', 'null-a']);
  assert.deepEqual(records.slice(-2).map((record) => record.processedAt), [null, null]);

  for (const scenario of [
    { id: '3', seconds: 1_787_054_400, nanos: 123_000_002, limit: 1, expected: ['2'] },
    { id: '2', seconds: 1_787_054_400, nanos: 123_000_002, limit: 1, expected: ['1'] },
    { id: '1', seconds: 1_787_054_400, nanos: 123_000_001, limit: 1, expected: ['older'] },
    { id: '1', seconds: 1_787_054_400, nanos: 123_000_001, limit: 2, expected: ['older', 'null-z'] },
    { id: 'older', seconds: 1_787_054_399, nanos: 999_999_999, limit: 10, expected: ['null-z', 'null-a'] },
    { id: 'before-all', seconds: 0, nanos: 0, limit: 1, expected: ['null-z'] },
  ]) {
    const result = await page({
      dropId: 'poncho',
      limit: scenario.limit,
      startAfter: {
        processedAt: { seconds: scenario.seconds, nanos: scenario.nanos },
        documentPath: commerceKeys.deliveryOrder('poncho', scenario.id).path,
      },
    });
    assert.deepEqual(result.map((record) => record.key.documentId), scenario.expected);
  }
  assert.deepEqual(await page({
    dropId: 'missing',
    limit: 1,
    startAfter: {
      processedAt: { seconds: 1_787_054_400, nanos: 123_000_002 },
      documentPath: commerceKeys.deliveryOrder('missing', '3').path,
    },
  }), []);
});

test('fulfillment visibility seeks through ties and undated rows and tracks committed status changes', async context => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const key = (id: string) => commerceKeys.deliveryOrder('drop', id);
  const processedAt = { seconds: 123, nanos: 123_456_789 };
  const ready = { status: 'ready_to_ship' };
  seedCommerceDocuments(harness, [
    { key: key('1'), data: { ...ready, fulfillmentStatus: ' Preparing ' }, processedAt },
    { key: key('2'), data: { ...ready, fulfillmentStatus: 'Shipped' }, processedAt },
    { key: key('3'), data: { ...ready, source: '\t\nadmin_irl_redeem\u00a0\ufeff', fulfillmentStatus: 'Shipped' }, processedAt },
    { key: key('4'), data: { ...ready, source: 'admin_receipt_issuance' }, processedAt },
    { key: key('5'), data: { ...ready, fulfillmentStatus: ' Shipped ' } },
    { key: key('6'), data: { ...ready, source: 'admin_irl_redeem' } },
    { key: key('7'), data: { ...ready, fulfillmentStatus: 'Shipped' } },
    { key: key('8'), data: { status: 'processing' }, processedAt },
    { key: commerceKeys.deliveryOrder('other', '9'), data: ready, processedAt },
  ]);

  type Query = Parameters<D1CommerceRepository['queryFulfillmentOrders']>[0];
  async function ids(visibility?: Query['visibility']) {
    let startAfter: Query['startAfter'];
    const result: string[] = [];
    for (;;) {
      const [order] = await readWithSingleBatch(calls, () => repository.queryFulfillmentOrders({
        dropId: 'drop', visibility, limit: 1, includeUndated: true, startAfter,
      }));
      if (!order) return result;
      assert.ok(!result.includes(order.key.documentId));
      result.push(order.key.documentId);
      startAfter = { processedAt: order.processedAt, documentPath: order.key.path };
    }
  }

  assert.deepEqual(await ids(), ['4', '3', '2', '1', '7', '6', '5']);
  assert.deepEqual(await ids('all'), ['4', '2', '1', '7', '5']);
  assert.deepEqual(await ids('redeemed_for_irl'), ['3', '6']);
  assert.deepEqual(await ids('not_shipped'), ['4', '1', '5']);
  assert.deepEqual(await ids('shipped'), ['2', '7']);
  await repository.run(1000, async unit => {
    await unit.update(key('1'), { fulfillmentStatus: 'Shipped' });
    await unit.update(key('2'), { fulfillmentStatus: commerceFieldValue.delete() });
    await unit.update(key('8'), { status: 'ready_to_ship' });
  });
  assert.deepEqual(await ids('not_shipped'), ['8', '4', '2', '5']);
  assert.deepEqual(await ids('shipped'), ['1', '7']);
  pauseCommerce(harness);
  await assert.rejects(repository.queryFulfillmentOrders({ dropId: 'drop', visibility: 'all', limit: 1 }), isUnavailableCommerceError);
});

test('global fulfillment pages merge drop and shipping ranges by nanoseconds and full document path', async context => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: call => calls.push(call) });
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const dropIds = ['a-b', 'a_z', 'a'];
  const key = commerceKeys.deliveryOrder;
  const ready = { status: 'ready_to_ship' };
  const shipped = { ...ready, fulfillmentStatus: 'Shipped' };
  const tie = { seconds: 100, nanos: 123_000_001 };
  seedCommerceDocuments(harness, [
    { key: key('a', '3'), data: ready, processedAt: tie },
    { key: key('a-b', '9'), data: shipped, processedAt: tie },
    { key: key('a_z', '1'), data: ready, processedAt: tie },
    { key: key('a', '4'), data: shipped, processedAt: { ...tie, nanos: tie.nanos + 1 } },
    { key: key('a-b', '6'), data: ready },
    { key: key('a_z', '5'), data: shipped },
    { key: key('a', '7'), data: ready },
    { key: key('a', '8'), data: { ...shipped, source: 'admin_irl_redeem' }, processedAt: tie },
    { key: key('a', '10'), data: { status: 'processing' }, processedAt: tie },
    { key: key('other', '11'), data: ready, processedAt: tie },
  ]);
  for (const [visibility, expected] of [
    ['all', ['4', '1', '3', '9', '5', '7', '6']],
    ['not_shipped', ['1', '3', '7', '6']],
    ['shipped', ['4', '9', '5']],
    ['redeemed_for_irl', ['8']],
  ] as const) {
    const results: string[] = [];
    let startAfter: Parameters<D1CommerceRepository['queryFulfillmentOrders']>[0]['startAfter'];
    for (;;) {
      const page = await readWithSingleBatch(calls, () => repository.queryFulfillmentOrders({
        dropIds, visibility, includeUndated: true, startAfter, limit: 2,
      }));
      const last = page.at(-1);
      if (!last) break;
      assert.ok(page.length <= 2);
      results.push(...page.map(order => order.key.documentId));
      assert.ok(results.length <= expected.length);
      startAfter = { processedAt: last.processedAt, documentPath: last.key.path };
    }
    assert.deepEqual(results, expected);
  }
});

test('the duplicate figure projection preserves legacy IDs and claim order without returning private fields', async context => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: call => calls.push(call) });
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const key = (id: string) => commerceKeys.deliveryOrder(LITTLE_SWAG_BOXES_DROP_ID, id);
  const ready = { status: 'ready_to_ship' };
  seedCommerceDocuments(harness, [
    { key: key('3'), data: {
      ...ready, deliveryId: '3.0', addressSnapshot: { email: 'private@example.com' },
      items: [null, 'bad', 0, [], { kind: 'dude', refId: '02', assetId: 'private-dude' },
        { kind: 'relic', refId: 2 }, { kind: 'box', refId: 7, assetId: 'private-box' }],
      irlClaims: [null, 'bad', [], { boxId: 7, dudeIds: [4], code: 'private-code' },
        { boxId: '7', dudeIds: ['335'], boxAssetId: 'private-box' }, { boxId: 8, dudeIds: 'private-invalid' }],
    } },
    { key: key('2'), data: { ...ready, items: { bad: { kind: 'dude', refId: 2 } }, irlClaims: { bad: { boxId: 7 } } } },
    { key: key('1'), data: ready },
  ]);
  const query = fulfillmentFigureInputsQuery(LITTLE_SWAG_BOXES_DROP_ID);
  const rows = harness.database.prepare(query.sql).all(...query.bindings);
  assert.deepEqual(rows.map(row => row.document_id), ['3', '2', '1']);
  assert.doesNotMatch(JSON.stringify(rows), /private|assetId|boxAssetId/);
  assert.deepEqual(JSON.parse(String(rows[0].delivery_id_json)), '3.0');
  assert.deepEqual(JSON.parse(String(rows[0].items_json)), [{ kind: 'dude', refId: '02' }, { kind: 'box', refId: 7 }]);
  assert.deepEqual(JSON.parse(String(rows[0].irl_claims_json)), [
    { boxId: 7, dudeIds: [4] }, { boxId: '7', dudeIds: ['335'] }, { boxId: 8, dudeIds: [] },
  ]);
  for (const row of rows.slice(1)) {
    assert.equal(row.items_json, '[]');
    assert.equal(row.irl_claims_json, '[]');
  }
  assert.deepEqual(await readWithSingleBatch(calls, () => repository.queryFulfillmentDuplicateFigures()),
    [{ figureId: 2, mediaId: 2, count: 1 }]);
  pauseCommerce(harness);
  assert.deepEqual(harness.database.prepare(query.sql).all(...query.bindings), []);
  await assert.rejects(repository.queryFulfillmentDuplicateFigures(), isUnavailableCommerceError);
});

test('shipment pages filter owner, kind, source, and status across drops', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  seedCommerceDocuments(harness, [
    { key: commerceKeys.deliveryOrder('drop', '1'), data: { owner: 'owner-a', status: 'processing', createdAt: 1 } },
    { key: commerceKeys.deliveryOrder('drop', '2'), data: { owner: 'owner-b', status: 'ready_to_ship', createdAt: 2 } },
    { key: commerceKeys.deliveryOrder('other', '3'), data: { owner: 'owner-a', status: 'ready_to_ship', createdAt: 3 } },
    { key: commerceKeys.deliveryOrder('drop', '4'), data: { owner: 'owner-c', status: 'ready_to_ship', createdAt: 4 } },
    { key: commerceKeys.deliveryOrder('drop', '5'), data: { owner: 'owner-a', status: 'prepared', createdAt: 5 } },
    { key: commerceKeys.stripeCheckout('drop', '6'), data: { owner: 'owner-a', status: 'processing', createdAt: 6 } },
    { key: commerceKeys.deliveryOrder('drop', '7'), data: { owner: 'owner-a', status: 'ready_to_ship', source: 'admin_irl_redeem', createdAt: 7 } },
  ]);
  const page = await repository.queryShipmentHistoryPage({ owner: 'owner-a', limit: 1 });
  assert.deepEqual(page.orders.map(({ dropId, deliveryId, status }) => ({ dropId, deliveryId, status })), [
    { dropId: 'other', deliveryId: 3, status: 'ready_to_ship' },
  ]);
  assert.ok(page.nextCursor);
  const tail = await repository.queryShipmentHistoryPage({ owner: 'owner-a', limit: 1, startAfter: page.nextCursor });
  assert.deepEqual(tail.orders.map(({ dropId, deliveryId, status }) => ({ dropId, deliveryId, status })), [
    { dropId: 'drop', deliveryId: 1, status: 'processing' },
  ]);
  assert.equal(tail.nextCursor, null);
  assert.deepEqual((await repository.queryShipmentHistoryPage({ owner: 'owner-b', limit: 1 })).orders
    .map((order) => order.deliveryId), [2]);
  assert.deepEqual(await repository.queryShipmentHistoryPage({ owner: 'missing', limit: 1 }), { orders: [], nextCursor: null });
});

test('Stripe operation lookups use the full index as a drop grows after migration 0054', async (context) => {
  const statements: string[] = [];
  const { database, db } = createCommerceD1Harness({
    documentPartialIndexesMigration: false,
    observeStatement: ({ sql }) => statements.push(sql),
  });
  context.after(() => database.close());
  const repository = new D1CommerceRepository(db);
  await repository.run(100, async (unit) => {
    for (let i = 0; i < 2; i++) await unit.create(commerceKeys.claimCode(`CODE${i}`), { status: 'unused' });
    for (let i = 0; i < 8; i++) {
      await unit.create(commerceKeys.stripeCheckout('drop', `cs_test_old_${i}`), { status: 'created', owner: 'legacy' });
    }
  });
  database.exec('ANALYZE commerce_documents');
  database.exec(readFileSync('cloud/workers/api/commerce-migrations/0054_commerce_document_partial_indexes.sql', 'utf8'));
  const operations = Array.from({ length: 20 }, () => crypto.randomUUID());
  await repository.run(200, async (unit) => {
    for (const [i, operationId] of operations.entries()) {
      await unit.create(commerceKeys.stripeCheckout('drop', `cs_test_new_${i}`), {
        status: 'created', owner: 'buyer', operationId,
      });
    }
  });
  statements.length = 0;
  const checkout = await repository.stripeCheckouts.getByOperation('drop', 'buyer', operations[19]);
  assert.ok(checkout);
  assert.equal(checkout.key.documentId, 'cs_test_new_19');
  assert.deepEqual(checkout.metadata, { owner: 'buyer', operationId: operations[19] });
  assert.equal(checkout.state.status, 'created');
  assert.equal(checkout.state.documentVersion, 1);
  const sql = statements.find((statement) => statement.includes('$.operationId'));
  assert.ok(sql);
  const plan = database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all('buyer', 'drop', operations[19])
    .map((row) => row.detail).join('\n');
  assert.match(plan, /SEARCH commerce_documents USING INDEX commerce_stripe_checkout_operation \(drop_id=\? AND owner=\? AND <expr>=\?\)/);
});

test('manual review reads select flagged checkouts in the requested drop', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  seedCommerceDocuments(harness, [
    { key: commerceKeys.stripeCheckout('drop', 'a'), data: { manualRefundReviewRequired: true, status: 'fulfillment_failed' } },
    { key: commerceKeys.stripeCheckout('drop', 'b'), data: { manualRefundReviewRequired: true, status: 'fulfillment_failed' } },
    { key: commerceKeys.stripeCheckout('drop', 'false'), data: { status: 'created', manualRefundReviewRequired: false } },
    { key: commerceKeys.stripeCheckout('drop', 'missing'), data: { status: 'created' } },
    { key: commerceKeys.stripeCheckout('drop', 'processing'), data: { manualRefundReviewRequired: true, status: 'processing' } },
    { key: commerceKeys.stripeCheckout('drop', 'numeric-flag'), data: { manualRefundReviewRequired: 1, status: 'fulfillment_failed' } },
    { key: commerceKeys.stripeCheckout('other', 'wrong-drop'), data: { status: 'fulfillment_failed', manualRefundReviewRequired: true } },
    { key: commerceKeys.deliveryOrder('drop', 'wrong-kind'), data: { manualRefundReviewRequired: true } },
  ]);
  const records = await repository.queryManualReviewCheckouts({ dropId: 'drop', limit: 26 });
  assert.deepEqual(records.map((record) => record.key.documentId), ['b', 'a']);
});

test('manual review keyset pagination preserves timestamp fallback and binary session/path ties', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const entries: Array<[string, CommerceDocumentData]> = [
    ['latest', { failedAt: 300, createdAt: 1, sessionId: 'cs_latest' }],
    ['trimmed', { failedAt: 200, sessionId: '\u00a0\tcs_z\u2028\ufeff' }],
    ['same-b', { failedAt: 200, sessionId: 'cs_a' }],
    ['same-a', { failedAt: 200, sessionId: 'cs_a' }],
    ['uppercase', { failedAt: 200, sessionId: 'cs_A' }],
    ['zero-failed', { failedAt: 0, createdAt: 100, sessionId: '  ' }],
    ['bad-failed', { failedAt: '999', createdAt: 90, sessionId: 5 }],
    ['fractional', { failedAt: 0.5, createdAt: 500 }],
    ['missing-time', {}],
    ['negative', { failedAt: -1, createdAt: 500 }],
  ];
  seedCommerceDocuments(harness, entries.map(([id, data]) => ({
    key: commerceKeys.stripeCheckout('drop', id),
    data: { ...data, status: 'fulfillment_failed', manualRefundReviewRequired: true },
  })));
  const visited: string[] = [];
  let startAfter: ReturnType<typeof manualReviewDocumentCursor> | undefined;
  for (let page = 0; page < 6; page += 1) {
    const records = await repository.queryManualReviewCheckouts({ dropId: 'drop', limit: 2, startAfter });
    if (records.length === 0) break;
    visited.push(...records.map((record) => record.key.documentId));
    startAfter = manualReviewDocumentCursor('drop', records.at(-1)!);
  }
  assert.deepEqual(visited, entries.map(([id]) => id));
  assert.equal(new Set(visited).size, entries.length);
});

test('manual review rejects invalid limits and cross-drop cursors before querying D1', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  for (const limit of [0, -1, 1.5, Number.NaN, 102]) {
    await assert.rejects(repository.queryManualReviewCheckouts({ dropId: 'drop', limit }),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument');
  }
  await assert.rejects(repository.queryManualReviewCheckouts({
    dropId: 'drop', limit: 25,
    startAfter: {
      version: 1, dropId: 'other', sortAtMs: 1, sessionId: 'cs_cursor',
      documentPath: 'drops/other/stripeCheckouts/cs_cursor',
    },
  }), (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument');
  assert.equal(calls.length, 0);
  assert.deepEqual(await repository.queryManualReviewCheckouts({ dropId: 'drop', limit: 101 }), []);
});

test('legacy claim assignments filter by code across drops and stop after two ordered matches', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  seedCommerceDocuments(harness, [
    { key: commerceKeys.boxAssignment('a', '1'), data: { irlClaimCode: 'MATCH' } },
    { key: commerceKeys.boxAssignment('b', '2'), data: { irlClaimCode: 'MATCH' } },
    { key: commerceKeys.boxAssignment('c', '3'), data: { irlClaimCode: 'MATCH' } },
    { key: commerceKeys.boxAssignment('a', 'wrong-code'), data: { irlClaimCode: 'OTHER' } },
    { key: commerceKeys.deliveryOrder('a', 'wrong-kind'), data: { irlClaimCode: 'MATCH' } },
  ]);
  const records = await repository.queryLegacyClaimAssignments({ code: 'MATCH' });
  assert.deepEqual(records.map((record) => record.key.path), ['drops/a/boxAssignments/1', 'drops/b/boxAssignments/2']);
  assert.deepEqual(await repository.queryLegacyClaimAssignments({ code: 'MISSING' }), []);
});

test('named reads reject empty owners and invalid fulfillment pagination before querying D1', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  const isInvalidArgument = (error: unknown) =>
    error instanceof CommerceRepositoryError && error.code === 'invalid-argument';
  await assert.rejects(repository.queryShipmentHistoryPage({ owner: '', limit: 1 }), isInvalidArgument);
  for (const limit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    await assert.rejects(repository.queryFulfillmentOrders({ dropId: 'drop', limit }), isInvalidArgument);
  }
  for (const dropIds of [[], ['drop', 'drop'], ['drop', 'bad/path'],
    Array.from({ length: MAX_FULFILLMENT_ORDER_DROPS + 1 }, (_, i) => String(i))]) {
    await assert.rejects(repository.queryFulfillmentOrders({
      dropIds, visibility: 'all', limit: 1, includeUndated: true,
    }), isInvalidArgument);
  }
  for (const documentPath of ['drops/other/deliveryOrders/2', 'drops/drop/stripeCheckouts/1']) {
    await assert.rejects(repository.queryFulfillmentOrders({
      dropIds: ['drop'], visibility: 'shipped', limit: 1, includeUndated: true,
      startAfter: { processedAt: null, documentPath },
    }), isInvalidArgument);
  }
  for (const startAfter of [
    null,
    {},
    { processedAt: null, documentPath: 'drops/drop/deliveryOrders/1' },
    { processedAt: { seconds: 1, nanos: -1 }, documentPath: 'drops/drop/deliveryOrders/1' },
    { processedAt: { seconds: 1, nanos: 1_000_000_000 }, documentPath: 'drops/drop/deliveryOrders/1' },
    { processedAt: { seconds: 1.5, nanos: 0 }, documentPath: 'drops/drop/deliveryOrders/1' },
    { processedAt: { seconds: 1, nanos: 0 }, documentPath: 1 },
  ]) {
    await assert.rejects(repository.queryFulfillmentOrders({
      dropId: 'drop',
      limit: 1,
      startAfter: startAfter as Parameters<D1CommerceRepository['queryFulfillmentOrders']>[0]['startAfter'],
    }), isInvalidArgument);
  }
  assert.equal(calls.length, 0);
});

test('native reconciliation queries are bounded, ordered, and duplicate-free', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  await repository.run(10, async (unit) => {
    await unit.create(commerceKeys.deliveryOrder('drop', '1'), {
      owner: 'owner-a',
      status: 'ready_to_ship',
    });
    await unit.create(commerceKeys.deliveryOrder('drop', '2'), {
      owner: 'owner-a',
      status: 'ready_to_ship',
    });
    await unit.create(commerceKeys.deliveryOrder('drop', '3'), {
      owner: 'owner-b',
      status: 'ready_to_ship',
    });
    await unit.create(commerceKeys.stripeCheckout('drop', 'recent'), {
      fulfillmentProcessor: 'cloudflare_queue_v1',
      status: 'processing',
      updatedAt: 40,
    });
    await unit.create(commerceKeys.stripeCheckout('drop', 'old'), {
      fulfillmentProcessor: 'cloudflare_queue_v1',
      lastStripeWebhookEventId: 'evt_old',
      status: 'fulfillment_pending',
      updatedAt: 5,
    });
    for (let index = 0; index < 101; index += 1) {
      await unit.create(commerceKeys.stripeCheckout('drop', `malformed-${String(index).padStart(3, '0')}`), {
        fulfillmentProcessor: 'cloudflare_queue_v1',
        status: 'fulfillment_pending',
        updatedAt: index,
      });
    }
  });
  for (const [id, nowMs] of [['1', 30], ['2', 10], ['3', 20]] as const) {
    await repository.run(nowMs, async (unit) => {
      const key = commerceKeys.deliveryOrder('drop', id);
      await unit.update(key, { status: 'ready_to_ship' });
      unit.enqueuePackStatusProjection({ parentPath: key.path, dropId: 'drop' });
    });
  }
  for (const id of ['1', '2', '3']) {
    seedQueryNotification(harness, commerceKeys.deliveryOrder('drop', id), {
      state: id === '3' ? 'queued' : 'pending',
      entries: [
        { kind: 'buyer_order_received', jobId: crypto.randomUUID(), idempotencyKey: `drop:${id}:buyer`, state: id === '1' ? 'pending' : 'queued' },
        { kind: 'shipper_ready_to_ship', jobId: crypto.randomUUID(), idempotencyKey: `drop:${id}:shipper`, state: id === '3' ? 'queued' : 'pending' },
      ],
    });
  }
  const pending = await repository.queryPendingReadyNotifications({ owner: 'owner-a', limit: 8 });
  assert.deepEqual(pending.map((record) => record.key.documentId), ['1', '2']);
  const after = await repository.queryPendingReadyNotifications({
    limit: 8,
    startAfterPath: 'drops/drop/deliveryOrders/1',
  });
  assert.deepEqual(after.map((record) => record.key.documentId), ['2']);
  const due = await repository.packStatusOutbox.queryDue({ dropId: 'drop', dueAtMs: 25, limit: 4 });
  assert.deepEqual(due.map((record) => record.parentPath), ['drops/drop/deliveryOrders/2', 'drops/drop/deliveryOrders/3']);
  const stale = await repository.queryStaleStripeFulfillments(20);
  assert.deepEqual(stale, { candidates: [{
    checkoutPath: commerceKeys.stripeCheckout('drop', 'old').path,
    updatedAtMs: 5,
    dropId: 'drop', sessionId: 'old', stripeEventId: 'evt_old', stripeEventType: 'checkout.session.completed',
  }], hasMore: false });
});

test('ready-notification recovery selects unclaimed and expired leases in due order', async (context) => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const pending = {
    status: 'ready_to_ship',
    buyerOrderReceivedEmailState: 'pending',
    shipperReadyToShipEmailState: 'pending',
  };
  const malformed: CommerceDocumentData[] = [
    { readyToShipNotificationPublishClaimExpiresAtMs: 100 },
    { readyToShipNotificationPublishClaimId: '', readyToShipNotificationPublishClaimExpiresAtMs: 100 },
    { readyToShipNotificationPublishClaimId: 123, readyToShipNotificationPublishClaimExpiresAtMs: 100 },
    { readyToShipNotificationPublishClaimId: 'claim' },
    ...[null, '100', true, 10.5, -1, Number.MAX_SAFE_INTEGER + 1, [], {}].map((expiry) => ({
      readyToShipNotificationPublishClaimId: 'claim',
      readyToShipNotificationPublishClaimExpiresAtMs: expiry,
    })),
  ];
  seedCommerceDocuments(harness, [
    ...malformed.map((fields, index) => ({
      key: commerceKeys.deliveryOrder('drop', `malformed-${String(index).padStart(2, '0')}`),
      data: { ...pending, ...fields },
    })),
    { key: commerceKeys.deliveryOrder('drop', 'unclaimed'), data: pending },
    ...['a', 'b', 'future'].map((id) => ({
      key: commerceKeys.deliveryOrder('drop', id),
      data: {
        ...pending,
        readyToShipNotificationPublishClaimId: 'claim',
        readyToShipNotificationPublishClaimExpiresAtMs: id === 'future' ? 11 : 10,
      },
    })),
    {
      key: commerceKeys.deliveryOrder('drop', 'older'),
      data: { ...pending, readyToShipNotificationPublishClaimId: 'claim', readyToShipNotificationPublishClaimExpiresAtMs: 5 },
    },
    ...['prepared', 'processing'].map((status) => ({
      key: commerceKeys.deliveryOrder('drop', status),
      data: { ...pending, status },
    })),
    ...['queued', 'failed'].map((state) => ({
      key: commerceKeys.deliveryOrder('drop', state),
      data: { ...pending, buyerOrderReceivedEmailState: state, shipperReadyToShipEmailState: state },
    })),
    { key: commerceKeys.stripeCheckout('drop', 'wrong-kind'), data: { ...pending, status: 'fulfilled' } },
  ]);
  seedQueryNotification(harness, commerceKeys.deliveryOrder('drop', 'unclaimed'));
  for (const [id, dueAtMs] of [['a', 10], ['b', 10], ['future', 11], ['older', 5]] as const) {
    seedQueryNotification(harness, commerceKeys.deliveryOrder('drop', id), { dueAtMs, claimed: true });
  }
  for (const status of ['prepared', 'processing']) seedQueryNotification(harness, commerceKeys.deliveryOrder('drop', status));
  for (const state of ['queued', 'failed'] as const) seedQueryNotification(harness, commerceKeys.deliveryOrder('drop', state), { state });
  const immediateIds = ['unclaimed'];
  calls.length = 0;
  assert.deepEqual(
    (await repository.queryDueReadyNotifications({ dueAtMs: 0, limit: 30 })).map((record) => record.key.documentId),
    immediateIds,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch.');
  assertAuthoritativeReadBatch(calls[0]);
  assert.match(calls[0].statements[1].sql, /INDEXED BY commerce_notification_outbox_family_due/);
  assert.deepEqual(
    (await repository.queryDueReadyNotifications({ dueAtMs: 10, limit: 30 })).map((record) => record.key.documentId),
    [...immediateIds, 'older', 'a', 'b'],
  );
  assert.deepEqual(
    (await repository.queryDueReadyNotifications({ dueAtMs: 10, limit: 2 })).map((record) => record.key.documentId),
    ['unclaimed', 'older'],
  );
  for (const [dueAtMs, limit] of [[-1, 1], [Number.NaN, 1], [1.5, 1], [Number.MAX_SAFE_INTEGER + 1, 1], [1, 0], [1, 1.5]]) {
    await assert.rejects(
      repository.queryDueReadyNotifications({ dueAtMs, limit }),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
    );
  }
  pauseCommerce(harness);
  await assert.rejects(repository.queryDueReadyNotifications({ dueAtMs: 10, limit: 8 }), isUnavailableCommerceError);
});

test('Stripe terminal notification recovery selects pending due jobs in a bounded stable order', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const pending = {
    status: 'fulfilled',
    stripeTerminalNotificationState: 'pending',
    stripeTerminalNotificationNextAttemptAtMs: 10,
  };
  seedCommerceDocuments(harness, [
    { key: commerceKeys.stripeCheckout('drop', 'b'), data: pending },
    { key: commerceKeys.stripeCheckout('drop', 'a'), data: pending },
    {
      key: commerceKeys.stripeCheckout('drop', 'review'),
      data: {
        ...pending,
        status: 'fulfillment_failed',
        manualRefundReviewRequired: true,
        stripeTerminalNotificationNextAttemptAtMs: 5,
      },
    },
    {
      key: commerceKeys.stripeCheckout('drop', 'future'),
      data: { ...pending, stripeTerminalNotificationNextAttemptAtMs: 11 },
    },
    {
      key: commerceKeys.stripeCheckout('drop', 'queued'),
      data: { ...pending, stripeTerminalNotificationState: 'queued' },
    },
    ...['fulfillment_pending', 'processing', 'fulfillment_failed'].map((status) => ({
      key: commerceKeys.stripeCheckout('drop', status),
      data: { ...pending, status, stripeTerminalNotificationNextAttemptAtMs: 0 },
    })),
    {
      key: commerceKeys.stripeCheckout('drop', 'missing-due'),
      data: { status: 'created', stripeTerminalNotificationState: 'pending' },
    },
    { key: commerceKeys.deliveryOrder('drop', 'wrong-kind'), data: pending },
  ]);
  for (const [id, dueAtMs] of [['a', 10], ['b', 10], ['review', 5], ['future', 11]] as const) {
    seedQueryNotification(harness, commerceKeys.stripeCheckout('drop', id), {
      family: 'stripe_terminal', dueAtMs, outcome: id === 'review' ? 'manual_review' : 'fulfilled',
    });
  }
  seedQueryNotification(harness, commerceKeys.stripeCheckout('drop', 'queued'), { family: 'stripe_terminal', state: 'queued' });
  for (const status of ['fulfillment_pending', 'processing', 'fulfillment_failed']) {
    seedQueryNotification(harness, commerceKeys.stripeCheckout('drop', status), { family: 'stripe_terminal' });
  }
  assert.deepEqual(
    (await repository.queryDueStripeTerminalNotifications(10, 2)).candidates.map((record) => record.key.documentId),
    ['review', 'a'],
  );
  assert.deepEqual(
    (await repository.queryDueStripeTerminalNotifications(10)).candidates.map((record) => record.key.documentId),
    ['review', 'a', 'b'],
  );
  seedCommerceDocuments(harness, Array.from({ length: 21 }, (_, index) => ({
    key: commerceKeys.stripeCheckout('drop', `more-${String(index).padStart(2, '0')}`),
    data: pending,
  })));
  for (let index = 0; index < 21; index += 1) {
    seedQueryNotification(harness, commerceKeys.stripeCheckout('drop', `more-${String(index).padStart(2, '0')}`), {
      family: 'stripe_terminal', dueAtMs: 10,
    });
  }
  assert.equal((await repository.queryDueStripeTerminalNotifications(10)).candidates.length, 20);
  for (const [dueAtMs, limit] of [[-1, 1], [Number.NaN, 1], [1, 0], [1, 1.5]]) {
    await assert.rejects(
      repository.queryDueStripeTerminalNotifications(dueAtMs, limit),
      (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
    );
  }
});

test('notification discovery projects only keys and preserves ready identity JSON types', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  const identityFields: CommerceDocumentData[] = [
    {},
    { deliveryId: null, dropId: null },
    { deliveryId: 3, dropId: 'drop' },
    { deliveryId: '4', dropId: 'other' },
    { deliveryId: true, dropId: false },
    { deliveryId: [6], dropId: ['drop'] },
    { deliveryId: { value: 7 }, dropId: { value: 'drop' } },
  ];
  const documents = identityFields.map((fields, index) => ({
    key: commerceKeys.deliveryOrder('drop', String(index + 1)),
    data: { ...fields, status: 'ready_to_ship', unrelatedPayload: 'x'.repeat(64 * 1024) },
  }));
  seedCommerceDocuments(harness, documents);
  for (const document of documents) seedQueryNotification(harness, document.key);
  assert.deepEqual(await repository.queryDueReadyNotifications({ dueAtMs: 0, limit: 8 }),
    documents.map((document, index) => ({ key: document.key, identityFields: identityFields[index], nextAttemptAtMs: 0 })));

  const checkoutKey = commerceKeys.stripeCheckout('drop', 'cs_projection');
  seedCommerceDocument(harness, {
    key: checkoutKey,
    data: { status: 'fulfilled', unrelatedPayload: 'x'.repeat(64 * 1024) },
  });
  seedQueryNotification(harness, checkoutKey, { family: 'stripe_terminal' });
  assert.deepEqual(await repository.queryDueStripeTerminalNotifications(0), {
    candidates: [{ key: checkoutKey, nextAttemptAtMs: 0 }], hasMore: false,
  });
});

test('notification candidate parsing rejects inconsistent document identities', () => {
  for (const [kind, collection, parse] of [
    ['delivery_order', 'deliveryOrders', parseReadyNotificationCandidate],
    ['stripe_checkout', 'stripeCheckouts', parseStripeTerminalNotificationCandidate],
  ] as const) {
    const row = { document_path: `drops/drop/${collection}/1`, document_kind: kind,
      document_id: '1', drop_id: 'drop', delivery_id_json: null, drop_id_json: null };
    for (const changes of [
      { document_path: `drops/other/${collection}/1` },
      { document_path: 'invalid' },
      { document_kind: 'claim_code' },
      { document_id: '2' },
      { drop_id: null },
    ]) {
      assert.throws(() => parse({ ...row, ...changes }), isUnavailableCommerceError);
    }
  }
  assert.throws(() => parseReadyNotificationCandidate({
    document_path: 'drops/drop/deliveryOrders/1', document_kind: 'delivery_order',
    document_id: '1', drop_id: 'drop', delivery_id_json: 'invalid-json', drop_id_json: null,
  }), isUnavailableCommerceError);
});

test('delivery-order owner pagination uses a distinct indexed keyset query', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const ownerA = '11111111111111111111111111111111';
  const ownerB = 'A87Upx1f1whNV5P8xQCK2YUTwE3uMYigjoKJAF3jiNpz';
  const ownerC = 'So11111111111111111111111111111111111111112';
  seedCommerceDocuments(harness, [
    { key: commerceKeys.deliveryOrder('drop', '1'), data: { owner: ownerC } },
    { key: commerceKeys.deliveryOrder('drop', '2'), data: { owner: ownerA } },
    { key: commerceKeys.deliveryOrder('drop', '3'), data: { owner: ownerB } },
    { key: commerceKeys.deliveryOrder('other', '4'), data: { owner: ownerA } },
    { key: commerceKeys.deliveryOrder('drop', '5'), data: {} },
    { key: commerceKeys.deliveryOrder('drop', '6'), data: { owner: 'anonymous:subject' } },
    { key: commerceKeys.stripeCheckout('drop', 'checkout'), data: { status: 'created', owner: ownerA } },
  ]);
  const repository = new D1CommerceRepository(harness.db);

  const first = await repository.queryDeliveryOrderOwners({ limit: 2 });
  assert.deepEqual(first, [ownerA, ownerB]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch call.');
  assertAuthoritativeReadBatch(calls[0]);
  const firstSql = calls[0].statements[1].sql.replace(/\s+/g, ' ');
  assert.match(firstSql, /SELECT DISTINCT document\.owner AS owner/);
  assert.match(firstSql, /INDEXED BY commerce_documents_delivery_owner_path/);
  assert.match(firstSql, /document\.document_kind = 'delivery_order'/);
  assert.match(firstSql, /document\.owner IS NOT NULL/);
  assert.match(firstSql, /typeof\(document\.owner\) = 'text'/);
  assert.match(firstSql, /length\(document\.owner\) BETWEEN 32 AND 44/);
  assert.match(firstSql, /document\.owner NOT GLOB '\*\[\^0-9A-Za-z\]\*'/);
  assert.match(firstSql, /document\.owner NOT GLOB '\*\[0OIl\]\*'/);
  assert.doesNotMatch(firstSql, /document_json|document_path AS/);
  assert.doesNotMatch(firstSql, /document\.owner > \?/);
  assert.match(firstSql, /ORDER BY document\.owner ASC LIMIT \?/);

  calls.length = 0;
  const second = await repository.queryDeliveryOrderOwners({ startAfterOwner: ownerB, limit: 2 });
  assert.deepEqual(second, [ownerC]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch call.');
  assertAuthoritativeReadBatch(calls[0]);
  assert.match(calls[0].statements[1].sql.replace(/\s+/g, ' '), /document\.owner > \?/);

  for (const startAfterOwner of [undefined, ownerB]) {
    const query = deliveryOrderOwnersQuery({ startAfterOwner, limit: 2 });
    const plan = harness.database.prepare(`EXPLAIN QUERY PLAN ${query.sql}`)
      .all(...query.bindings).map((row) => String(row.detail || ''));
    assert.equal(
      plan.some((detail) => detail.includes('SEARCH document USING INDEX commerce_documents_delivery_owner_path')),
      true,
    );
    assert.equal(plan.some((detail) => detail.includes('USE TEMP B-TREE')), false);
  }

  await assert.rejects(
    repository.queryDeliveryOrderOwners({ limit: 0 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
  await assert.rejects(
    repository.queryDeliveryOrderOwners({ limit: -1 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
  await assert.rejects(
    repository.queryDeliveryOrderOwners({ limit: Number.MAX_SAFE_INTEGER + 1 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
  await assert.rejects(
    repository.queryDeliveryOrderOwners({ startAfterOwner: '', limit: 1 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
});

test('delivery recovery pages use the composite owner-status index and bounded path order', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  seedCommerceDocuments(harness, [
    {
      key: commerceKeys.deliveryOrder('drop', 'processing'),
      data: { owner: 'owner-a', status: 'processing' },
    },
    {
      key: commerceKeys.deliveryOrder('other', 'prepared'),
      data: { owner: 'owner-a', status: 'prepared' },
    },
    {
      key: commerceKeys.deliveryOrder('drop', 'wrong-owner'),
      data: { owner: 'owner-b', status: 'processing' },
    },
    {
      key: commerceKeys.deliveryOrder('drop', 'wrong-status'),
      data: { owner: 'owner-a', status: 'ready_to_ship' },
    },
    {
      key: commerceKeys.stripeCheckout('drop', 'wrong-kind'),
      data: { owner: 'owner-a', status: 'processing' },
    },
  ]);
  const repository = new D1CommerceRepository(harness.db);

  const records = await repository.queryDeliveryRecoveryPage({ owner: 'owner-a', phase: 'processing', limit: 8 });
  const documentIds = records.map((record) => record.order.key.documentId);
  assert.equal(new Set(documentIds).size, documentIds.length);
  assert.deepEqual(documentIds, ['processing']);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch call.');
  assertAuthoritativeReadBatch(calls[0]);
  const sql = calls[0].statements[1].sql.replace(/\s+/g, ' ');
  assert.match(sql, /INDEXED BY commerce_documents_delivery_owner_status/);
  assert.match(sql, /document\.document_kind = 'delivery_order'/);
  assert.match(sql, /document\.owner = \?/);
  assert.match(sql, /document\.status = \?/);
  assert.match(sql, /ORDER BY document\.document_path ASC LIMIT \?/);

  await assert.rejects(
    repository.queryDeliveryRecoveryPage({ owner: '', phase: 'processing', limit: 8 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
  assert.equal(calls.length, 1);
});

test('native timestamps remain monotonic and path ordering is binary', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const existing = commerceKeys.claimCode('existing');
  await repository.run(2_000, async (unit) => unit.create(existing, {
    updatedAt: commerceFieldValue.serverTimestamp(),
  }));
  const before = await repository.get(existing);
  await repository.run(1_000, async (unit) => unit.update(existing, {
    updatedAt: commerceFieldValue.serverTimestamp(),
  }));
  const after = await repository.get(existing);
  assert.equal(after?.data.updatedAt, 2_001);
  assert.equal(Boolean(before && after && after.updateTime > before.updateTime), true);

  await repository.run(3_000, async (unit) => {
    await unit.create(commerceKeys.stripeCheckout('drop', 'a'), { manualRefundReviewRequired: true, status: 'fulfillment_failed' });
    await unit.create(commerceKeys.stripeCheckout('drop', '_'), { manualRefundReviewRequired: true, status: 'fulfillment_failed' });
    await unit.create(commerceKeys.stripeCheckout('drop', 'A'), { manualRefundReviewRequired: true, status: 'fulfillment_failed' });
  });
  const ordered = await repository.queryManualReviewCheckouts({ dropId: 'drop', limit: 26 });
  assert.deepEqual(ordered.map((record) => record.key.documentId), ['a', '_', 'A']);
});

test('transactional delivery-owner queries use atomic scope snapshots and sorted unique guards', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  seedCommerceDocuments(harness, [
    {
      key: commerceKeys.deliveryOrder('drop', 'a'),
      data: { owner: 'owner-a', status: 'ready_to_ship' },
    },
    {
      key: commerceKeys.deliveryOrder('drop', 'z'),
      data: { owner: 'owner-z', status: 'ready_to_ship' },
    },
  ]);
  harness.database.exec(`CREATE TABLE guard_audit (
    expectations_json TEXT NOT NULL,
    delivery_owner_expectations_json TEXT NOT NULL,
    expected_documents_revision INTEGER
  ) STRICT`);
  harness.database.exec(`CREATE TRIGGER guard_audit_capture
    AFTER INSERT ON commerce_commit_guards
    BEGIN
      INSERT INTO guard_audit (
        expectations_json, delivery_owner_expectations_json, expected_documents_revision
      ) VALUES (
        NEW.expectations_json, NEW.delivery_owner_expectations_json, NEW.expected_documents_revision
      );
    END`);

  const unit = await repository.begin(10);
  calls.length = 0;
  assert.deepEqual(
    (await unit.queryDeliveryOrdersByOwner({ owner: 'owner-z', limit: 10 })).map((record) => record.key.documentId),
    ['z'],
  );
  assert.deepEqual(
    (await unit.queryDeliveryOrdersByOwner({ owner: 'owner-a', limit: 10 })).map((record) => record.key.documentId),
    ['a'],
  );
  assert.deepEqual(
    (await unit.queryDeliveryOrdersByOwner({ owner: 'owner-z', limit: 10 })).map((record) => record.key.documentId),
    ['z'],
  );
  for (const [index, call] of calls.entries()) {
    assert.equal(call.method, 'batch');
    if (call.method !== 'batch') assert.fail('Expected one D1 batch per owner query.');
    assertDeliveryOwnerReadBatch(call, index === 0);
  }
  const ownerReadCount = calls.length;
  await unit.get(commerceKeys.deliveryOrder('drop', 'z'));
  assert.equal(calls.length, ownerReadCount);
  await unit.create(commerceKeys.claimCode('OWNER-SCOPE-AUDIT'), { status: 'unused' });
  await unit.commit();

  const audit = harness.database.prepare('SELECT * FROM guard_audit').get()!;
  assert.deepEqual(JSON.parse(String(audit.delivery_owner_expectations_json)), [
    { owner: 'owner-a', revision: 1 },
    { owner: 'owner-z', revision: 1 },
  ]);
  const expectations = JSON.parse(String(audit.expectations_json)) as Array<{
    path: string;
    pathRevision?: number;
    version: number;
  }>;
  assert.deepEqual(expectations.map((entry) => entry.path), [
    commerceKeys.claimCode('OWNER-SCOPE-AUDIT').path,
    commerceKeys.deliveryOrder('drop', 'a').path,
    commerceKeys.deliveryOrder('drop', 'z').path,
  ]);
  assert.equal(expectations[0].pathRevision, 0);
  for (const expectation of expectations.slice(1)) {
    assert.equal(
      expectation.pathRevision,
      harness.database.prepare(`SELECT revision FROM commerce_document_path_revisions
        WHERE document_path = ?`).get(expectation.path)!.revision,
    );
  }
  assert.equal(audit.expected_documents_revision, null);

  const invalid = await repository.begin(11);
  await assert.rejects(
    invalid.queryDeliveryOrdersByOwner({ owner: '', limit: 10 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
  await assert.rejects(
    invalid.queryDeliveryOrdersByOwner({ owner: 'owner-a', limit: 0 }),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
  );
  invalid.rollback();
});

test('transaction startup batches authority with the first point read and caches it per unit', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const existing = commerceKeys.claimCode('EXISTING');
  seedCommerceDocument(harness, { key: existing, data: { status: 'unused' } });
  const repository = new D1CommerceRepository(harness.db);
  const unit = await repository.begin(10);
  assert.equal(calls.length, 0);
  assert.deepEqual((await unit.get(existing))?.data, { status: 'unused' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch per point read.');
  assertTransactionalPointReadBatch(calls[0], true);

  calls.length = 0;
  assert.equal(await unit.get(commerceKeys.claimCode('MISSING')), null);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch per point read.');
  assertTransactionalPointReadBatch(calls[0]);
  unit.rollback();
});

test('empty transactions defer authority validation until commit', async (context) => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const repository = new D1CommerceRepository(harness.db);
  for (const timestamp of [-1, 1.5, Number.NaN]) {
    await assert.rejects(repository.begin(timestamp), (error: unknown) =>
      error instanceof CommerceRepositoryError && error.code === 'invalid-argument');
  }
  assert.equal(calls.length, 0);
  for (const paused of [false, true]) {
    if (paused) pauseCommerce(harness);
    calls.length = 0;
    const unit = await repository.begin(10);
    assert.deepEqual(await unit.getMany([]), []);
    assert.equal(calls.length, 0);
    if (paused) await assert.rejects(unit.commit(), isUnavailableCommerceError);
    else await unit.commit();
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'first');
  }
});

test('mutation-first transactions validate authority before staging changes', async (context) => {
  for (const method of ['create', 'set', 'update', 'delete'] as const) {
    for (const paused of [false, true]) {
      await context.test(`${method}: ${paused ? 'paused' : 'active'}`, async (context) => {
        const calls: CommerceD1CallObservation[] = [];
        const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
        context.after(() => harness.database.close());
        const key = commerceKeys.claimCode('MUTATION');
        if (method !== 'create') seedCommerceDocument(harness, { key, data: { status: 'unused' } });
        if (paused) pauseCommerce(harness);
        const unit = await new D1CommerceRepository(harness.db).begin(10);
        const mutate = () => method === 'delete' ? unit.delete(key) : unit[method](key, { status: 'used' });
        if (paused) await assert.rejects(mutate(), isUnavailableCommerceError);
        else await mutate();
        assert.equal(calls.length, 1);
        if (calls[0].method !== 'batch') assert.fail('Expected one startup batch.');
        assertTransactionalPointReadBatch(calls[0], true);
        if (!paused) await unit.commit();
        else unit.rollback();
        const stored = harness.database.prepare('SELECT document_json FROM commerce_documents WHERE document_path = ?')
          .get(key.path);
        const expected = paused ? method === 'create' ? undefined : 'unused' : method === 'delete' ? undefined : 'used';
        assert.equal(stored ? JSON.parse(String(stored.document_json)).status : undefined, expected);
      });
    }
  }
});

test('failed startup authority checks expose no records and remain uncached', async (context) => {
  const mutations: Record<string, (result: D1Result<Record<string, unknown>>) => unknown> = {
    'missing authority row': (result) => ({ ...result, results: [] }),
    'duplicate authority row': (result) => ({ ...result, results: [...result.results, ...result.results] }),
    'failed authority result': (result) => ({ ...result, success: false }),
    'invalid authority metadata': (result) => ({ ...result, meta: null }),
    'invalid authority rows': (result) => ({ ...result, results: null }),
    'invalid authority state': (result) => ({ ...result, results: [{ ...result.results[0], authority_state: 'invalid' }] }),
    'invalid authority revision': (result) => ({ ...result, results: [{ ...result.results[0], revision: '1' }] }),
    'paused authority': (result) => ({ ...result, results: [{ ...result.results[0], authority_state: 'paused' }] }),
  };
  for (const mode of ['get', 'getMany', 'owner'] as const) {
    for (const [name, mutate] of Object.entries(mutations)) {
      if (mode !== 'get' && name !== 'paused authority') continue;
      await context.test(`${mode}: ${name}`, async (context) => {
        const calls: CommerceD1CallObservation[] = [];
        const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
        context.after(() => harness.database.close());
        const key = commerceKeys.deliveryOrder('drop', 'AUTHORITY');
        seedCommerceDocument(harness, { key, data: { owner: 'owner', status: 'before' } });
        let fail = true;
        const db = new Proxy(harness.db, {
          get(target, property, receiver) {
            if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
              const results = await target.batch<Record<string, unknown>>(statements);
              return fail ? [mutate(results[0]), ...results.slice(1)] : results;
            };
            return Reflect.get(target, property, receiver);
          },
        });
        const unit = await new D1CommerceRepository(db).begin(10);
        const read = async () => mode === 'get' ? [await unit.get(key)] : mode === 'getMany'
          ? unit.getMany([key]) : unit.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
        await assert.rejects(read(), isUnavailableCommerceError);
        seedCommerceDocument(harness, { key, data: { owner: 'owner', status: 'after' }, version: 2 });
        fail = false;
        assert.equal((await read())[0]?.data.status, 'after');
        assert.equal(calls.length, 2);
        for (const call of calls) {
          if (call.method !== 'batch') assert.fail('Expected startup read batches.');
          transactionalReadStatements(call, true);
        }
        unit.rollback();
      });
    }
  }
});

test('startup transport failures retain their cause and do not cache authority', async (context) => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const cause = new Error('D1 unavailable');
  let fail = true;
  const db = new Proxy(harness.db, {
    get(target, property, receiver) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        if (fail) throw cause;
        return target.batch(statements);
      };
      return Reflect.get(target, property, receiver);
    },
  });
  const unit = await new D1CommerceRepository(db).begin(10);
  await assert.rejects(unit.get(commerceKeys.claimCode('FIRST')), (error: unknown) => {
    assert.ok(isUnavailableCommerceError(error));
    assert.equal((error as CommerceRepositoryError).cause, cause);
    return true;
  });
  fail = false;
  assert.equal(await unit.get(commerceKeys.claimCode('FIRST')), null);
  if (calls[0].method !== 'batch') assert.fail('Expected a startup read batch.');
  assertTransactionalPointReadBatch(calls[0], true);
  fail = true;
  await assert.rejects(unit.get(commerceKeys.claimCode('SECOND')), (error) => error === cause);
  unit.rollback();
});

test('concurrent initial reads each validate their captured authority result', async (context) => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  context.after(() => harness.database.close());
  const releases = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
  const started = Promise.withResolvers<void>();
  let batchCount = 0;
  const db = new Proxy(harness.db, {
    get(target, property, receiver) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        const index = batchCount++;
        const results = await target.batch<Record<string, unknown>>(statements);
        if (index === 1) started.resolve();
        if (index < 2) await releases[index].promise;
        if (index !== 1) return results;
        return [{ ...results[0], results: [{ ...results[0].results[0], authority_state: 'paused' }] }, ...results.slice(1)];
      };
      return Reflect.get(target, property, receiver);
    },
  });
  const unit = await new D1CommerceRepository(db).begin(10);
  const first = unit.get(commerceKeys.claimCode('FIRST'));
  const second = unit.get(commerceKeys.claimCode('SECOND'));
  await started.promise;
  releases[0].resolve();
  assert.equal(await first, null);
  const rejection = assert.rejects(second, isUnavailableCommerceError);
  releases[1].resolve();
  await rejection;
  assert.equal(await unit.get(commerceKeys.claimCode('THIRD')), null);
  assert.equal(calls.length, 3);
  for (const [index, call] of calls.entries()) {
    if (call.method !== 'batch') assert.fail('Expected read batches.');
    assertTransactionalPointReadBatch(call, index < 2);
  }
  unit.rollback();
});

test('getMany preserves order, missing documents, duplicate isolation, and cached mutations', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const first = commerceKeys.claimCode('FIRST');
  const second = commerceKeys.claimCode('SECOND');
  const missing = commerceKeys.claimCode('MISSING');
  seedCommerceDocuments(harness, [
    { key: first, data: { nested: { value: 'first' } } },
    { key: second, data: { nested: { value: 'second' } } },
  ]);
  const repository = new D1CommerceRepository(harness.db);
  const unit = await repository.begin(10);
  calls.length = 0;

  const records = await unit.getMany([second, missing, first, second, missing]);
  assert.deepEqual(records.map((record) => record?.key.path ?? null), [second.path, null, first.path, second.path, null]);
  assert.equal(calls.length, 1);
  const call = calls[0];
  if (call.method !== 'batch') assert.fail('Expected one batch for all requested paths.');
  const statements = transactionalReadStatements(call, true);
  assert.match(statements[0].sql, /FROM commerce_document_path_revisions\s+WHERE document_path IN/);
  assert.match(statements[1].sql, /FROM commerce_documents\s+WHERE document_path IN/);
  assert.deepEqual(statements.map((statement) => statement.sql.match(/\?/g)?.length), [3, 3]);
  assert.notEqual(records[0], records[3]);
  assert.notEqual(records[0]!.data, records[3]!.data);
  const firstNested = records[0]!.data.nested;
  const duplicateNested = records[3]!.data.nested;
  assert.ok(firstNested && typeof firstNested === 'object' && !Array.isArray(firstNested));
  assert.ok(duplicateNested && typeof duplicateNested === 'object' && !Array.isArray(duplicateNested));
  firstNested.value = 'caller mutation';
  assert.equal(duplicateNested.value, 'second');

  calls.length = 0;
  assert.deepEqual(await unit.getMany([]), []);
  const cached = await unit.getMany([missing, second, first]);
  assert.equal(cached[0], null);
  assert.deepEqual(cached[1]!.data.nested, { value: 'second' });
  assert.equal((await unit.get(first))?.key.path, first.path);
  await unit.update(first, { status: 'used' });
  await unit.create(missing, { status: 'unused' });
  assert.equal(calls.length, 0);
  await unit.commit();
  assert.equal((await repository.get(first))?.data.status, 'used');
  assert.equal((await repository.get(missing))?.data.status, 'unused');
});

test('getMany processes at most 50 unique uncached paths per sequential batch', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const keys = Array.from({ length: 52 }, (_, index) => commerceKeys.claimCode(`CHUNK-${index}`));
  seedCommerceDocuments(harness, keys.map((key, index) => ({ key, data: { index } })));
  let activeBatches = 0;
  let maximumActiveBatches = 0;
  const db = new Proxy(harness.db, {
    get(target, property, receiver) {
      if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
        activeBatches += 1;
        maximumActiveBatches = Math.max(maximumActiveBatches, activeBatches);
        try {
          await Promise.resolve();
          return await target.batch(statements);
        } finally {
          activeBatches -= 1;
        }
      };
      return Reflect.get(target, property, receiver);
    },
  });
  const unit = await new D1CommerceRepository(db).begin(10);
  assert.equal(calls.length, 0);
  const requested = [keys[51], ...keys.slice(0, 51).reverse(), keys[0], keys[51]];
  const records = await unit.getMany(requested);
  assert.deepEqual(records.map((record) => record?.key.path), requested.map((key) => key.path));
  assert.equal(maximumActiveBatches, 1);
  assert.equal(calls.length, 2);
  assert.deepEqual(calls.map((call, index) => {
    if (call.method !== 'batch') assert.fail('Expected bounded read batches.');
    return transactionalReadStatements(call, index === 0)
      .map((statement) => statement.sql.match(/\?/g)?.length);
  }), [[50, 50], [2, 2]]);
  calls.length = 0;
  await unit.getMany(requested);
  assert.equal(calls.length, 0);
  unit.rollback();
});

test('getMany enforces lifecycle rules for empty and cached reads', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.claimCode('LIFECYCLE');
  seedCommerceDocument(harness, { key, data: { status: 'unused' } });
  for (const action of ['write', 'rollback', 'commit'] as const) {
    const unit = await repository.begin(10);
    calls.length = 0;
    assert.deepEqual(await unit.getMany([]), []);
    assert.equal(calls.length, 0);
    await unit.getMany([key]);
    if (action === 'write') await unit.update(key, { status: 'used' });
    else if (action === 'rollback') unit.rollback();
    else await unit.commit();
    calls.length = 0;
    for (const requested of [[], [key]]) {
      await assert.rejects(
        unit.getMany(requested),
        (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'invalid-argument',
        action,
      );
    }
    assert.equal(calls.length, 0);
    unit.rollback();
  }
});

test('owner queries cache point reads, batch reads, and mutations without additional D1 reads', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder('drop', 'OWNER-CACHE');
  await repository.run(10, async (unit) => unit.create(key, { owner: 'owner', status: 'prepared' }));
  const cached = await repository.begin(11);
  await cached.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
  calls.length = 0;
  assert.equal((await cached.getMany([key]))[0]?.data.status, 'prepared');
  await cached.getMany([key]);
  await cached.get(key);
  await cached.update(key, { status: 'processing' });
  assert.equal(calls.length, 0);
  await cached.commit();
  assert.equal((await repository.get(key))?.data.status, 'processing');

  const stale = await repository.begin(12);
  await stale.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
  await repository.run(13, async (unit) => unit.update(key, { status: 'ready_to_ship' }));
  calls.length = 0;
  assert.equal((await stale.getMany([key]))[0]?.data.status, 'processing');
  assert.equal((await stale.get(key))?.data.status, 'processing');
  assert.equal(calls.length, 0);
  await assert.rejects(
    stale.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
});

test('getMany retains owner-query guards when a cached row is deleted and recreated', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder('drop', 'OWNER-ABA');
  await repository.run(10, async (unit) => unit.create(key, { owner: 'owner', status: 'prepared' }));
  const stale = await repository.begin(11);
  await stale.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
  await repository.run(12, async (unit) => unit.delete(key));
  await repository.run(13, async (unit) => unit.create(key, { owner: 'owner', status: 'ready_to_ship' }));
  calls.length = 0;
  assert.equal((await stale.getMany([key]))[0]?.data.status, 'prepared');
  await stale.update(key, { status: 'processing' });
  assert.equal(calls.length, 0);
  await assert.rejects(
    stale.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
});

test('owner queries reject malformed joined path revisions', async (context) => {
  for (const revision of [undefined, null, '1', -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    await context.test(String(revision), async () => {
      const harness = createCommerceD1Harness();
      seedCommerceDocument(harness, {
        key: commerceKeys.deliveryOrder('drop', 'OWNER-REVISION'),
        data: { owner: 'owner', status: 'prepared' },
      });
      const db = new Proxy(harness.db, {
        get(target, property, receiver) {
          if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch<Record<string, unknown>>(statements);
            return [...results.slice(0, -1), {
              ...results.at(-1)!,
              results: results.at(-1)!.results.map((row) => ({ ...row, path_revision: revision })),
            }];
          };
          return Reflect.get(target, property, receiver);
        },
      });
      const unit = await new D1CommerceRepository(db).begin(10);
      await assert.rejects(
        unit.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 }),
        isUnavailableCommerceError,
      );
      unit.rollback();
    });
  }
});

test('getMany preserves point-read conflict guards for writes and read-only commits', async (context) => {
  for (const readOnly of [false, true]) {
    for (const change of ['update', 'recreate', 'insert', 'create-delete', 'unrelated'] as const) {
      await context.test(`${readOnly ? 'read-only' : 'write'}: ${change}`, async () => {
        const harness = createCommerceD1Harness();
        const repository = new D1CommerceRepository(harness.db);
        const key = commerceKeys.claimCode('OBSERVED');
        const output = commerceKeys.claimCode('TRANSACTION-OUTPUT');
        const existing = change !== 'insert' && change !== 'create-delete';
        if (existing) await repository.run(10, async (unit) => unit.create(key, { value: 'original' }));
        const stale = await repository.begin(11);
        const [record] = await stale.getMany([key]);
        assert.equal(record?.data.value ?? null, existing ? 'original' : null);
        if (!readOnly) await stale.create(output, { status: 'unused' });

        if (change === 'update') {
          await repository.run(12, async (unit) => unit.update(key, { value: 'changed' }));
        } else if (change === 'recreate') {
          await repository.run(12, async (unit) => unit.delete(key));
          await repository.run(13, async (unit) => unit.create(key, { value: 'replacement' }));
          assert.equal((await repository.get(key))?.version, record!.version);
        } else if (change === 'insert' || change === 'create-delete') {
          await repository.run(12, async (unit) => unit.create(key, { value: 'new' }));
          if (change === 'create-delete') await repository.run(13, async (unit) => unit.delete(key));
        } else {
          await repository.run(12, async (unit) => unit.create(commerceKeys.claimCode('UNRELATED'), { value: 'other' }));
        }

        if (change === 'unrelated') await stale.commit();
        else await assert.rejects(
          stale.commit(),
          (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
        );
        assert.equal(Boolean(await repository.get(output)), !readOnly && change === 'unrelated');
      });
    }
  }
});

test('point and batch reads fail closed on malformed batch results', async (context) => {
  const mutations: Record<string, (results: D1Result<Record<string, unknown>>[]) => unknown> = {
    'missing result': (results) => results.slice(0, 1),
    'failed revision result': (results) => [{ ...results[0], success: false }, results[1]],
    'failed document result': (results) => [results[0], { ...results[1], success: false }],
    'invalid revision metadata': (results) => [{ ...results[0], meta: null }, results[1]],
    'invalid document rows': (results) => [results[0], { ...results[1], results: null }],
    'negative revision': (results) => [{ ...results[0], results: [{ ...results[0].results[0], revision: -1 }] }, results[1]],
    'fractional revision': (results) => [{ ...results[0], results: [{ ...results[0].results[0], revision: 1.5 }] }, results[1]],
    'unexpected revision path': (results) => [{ ...results[0], results: [{ document_path: 'claimCodes/OTHER', revision: 1 }] }, results[1]],
    'duplicate revision path': (results) => [{ ...results[0], results: [...results[0].results, ...results[0].results] }, results[1]],
    'duplicate document path': (results) => [results[0], { ...results[1], results: [...results[1].results, ...results[1].results] }],
    'unexpected document path': (results) => [results[0], {
      ...results[1],
      results: [{ ...results[1].results[0], document_path: 'claimCodes/OTHER', document_id: 'OTHER' }],
    }],
    'invalid document JSON': (results) => [results[0], {
      ...results[1],
      results: [{ ...results[1].results[0], document_json: '{' }],
    }],
  };
  for (const method of ['get', 'getMany'] as const) {
    for (const [name, mutate] of Object.entries(mutations)) {
      await context.test(`${method}: ${name}`, async () => {
        const harness = createCommerceD1Harness();
        const key = commerceKeys.claimCode('EXISTING');
        seedCommerceDocument(harness, { key, data: { status: 'unused' } });
        const batchSizes: number[] = [];
        let fail = true;
        const db = new Proxy(harness.db, {
          get(target, property, receiver) {
            if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
              batchSizes.push(statements.length);
              const results = await target.batch<Record<string, unknown>>(statements);
              return fail ? [results[0], ...mutate(results.slice(1)) as D1Result<Record<string, unknown>>[]] : results;
            };
            return Reflect.get(target, property, receiver);
          },
        });
        const unit = await new D1CommerceRepository(db).begin(10);
        await assert.rejects(method === 'get' ? unit.get(key) : unit.getMany([key]), isUnavailableCommerceError);
        fail = false;
        const record = method === 'get' ? await unit.get(key) : (await unit.getMany([key]))[0];
        assert.equal(record?.data.status, 'unused');
        assert.deepEqual(batchSizes, [3, 3]);
        unit.rollback();
      });
    }
  }
});

test('point-read writes allow concurrent changes to unrelated documents', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const first = commerceKeys.claimCode('FIRST');
  const second = commerceKeys.claimCode('SECOND');
  await repository.run(10, async (unit) => {
    await unit.create(first, { value: 'original-first' });
    await unit.create(second, { value: 'original-second' });
  });

  const firstUpdate = await repository.begin(11);
  await firstUpdate.update(first, { value: 'updated-first' });
  await repository.run(12, async (unit) => unit.update(second, { value: 'updated-second' }));
  await firstUpdate.commit();

  assert.deepEqual((await repository.get(first))?.data, { value: 'updated-first' });
  assert.deepEqual((await repository.get(second))?.data, { value: 'updated-second' });
});

test('point-read writes retain per-document version conflicts', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.stripeCheckout('drop', 'checkout');
  await repository.run(10, async (unit) => unit.create(key, { status: 'created' }));

  const stale = await repository.begin(11);
  await stale.get(key);
  await stale.update(key, { status: 'fulfilled' });
  await repository.run(12, async (unit) => unit.update(key, { status: 'fulfillment_pending' }));

  await assert.rejects(
    stale.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
});

test('point-read writes reject cross-transaction delete and recreate ABA', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.claimCode('ABA');
  await repository.run(10, async (unit) => unit.create(key, { value: 'original' }));

  const stale = await repository.begin(11);
  await stale.get(key);
  await stale.update(key, { value: 'stale' });
  await repository.run(12, async (unit) => unit.delete(key, { mustExist: true }));
  await repository.run(13, async (unit) => unit.create(key, { value: 'replacement' }));

  await assert.rejects(
    stale.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
  const replacement = await repository.get(key);
  assert.deepEqual(replacement?.data, { value: 'replacement' });
  assert.equal(replacement?.version, 1);
});

test('stale absent creators reject cross-transaction create and delete ABA', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.claimCode('ABSENT-ABA');
  const readOnly = await repository.begin(9);
  assert.equal(await readOnly.get(key), null);
  const stale = await repository.begin(10);
  assert.equal(await stale.get(key), null);
  await stale.create(key, { value: 'stale' });

  await repository.run(11, async (unit) => unit.create(key, { value: 'temporary' }));
  await repository.run(12, async (unit) => unit.delete(key, { mustExist: true }));

  await assert.rejects(
    stale.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
  await assert.rejects(
    readOnly.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
  assert.equal(await repository.get(key), null);
});

test('staged replacements preserve versions and invalidate stale owner and point transactions', async () => {
  for (const replacement of ['create', 'set', 'merge'] as const) {
    const harness = createCommerceD1Harness();
    const repository = new D1CommerceRepository(harness.db);
    const key = commerceKeys.deliveryOrder('drop', replacement);
    const staleClaim = commerceKeys.claimCode(`STALE-${replacement.toUpperCase()}`);
    await repository.run(10, async (unit) => unit.create(key, {
      owner: 'source-owner',
      status: 'processing',
    }));

    const stale = await repository.begin(11);
    if (replacement === 'merge') await stale.get(key);
    else await stale.queryDeliveryOrdersByOwner({ owner: 'source-owner', limit: 10 });
    if (replacement !== 'set') await stale.create(staleClaim, { status: 'unused' });

    await repository.run(12, async (unit) => {
      await unit.delete(key, { mustExist: true });
      if (replacement === 'create') {
        await unit.create(key, { owner: 'source-owner', status: 'recreated' });
      } else if (replacement === 'set') {
        await unit.set(key, { owner: 'source-owner', status: 'replaced' });
      } else {
        await unit.set(key, { owner: 'source-owner', status: 'merged' }, { merge: true });
      }
    });

    const stored = await repository.get(key);
    assert.equal(stored?.version, 2, replacement);
    assert.equal(stored?.data.status, replacement === 'create' ? 'recreated' : replacement === 'set' ? 'replaced' : 'merged');
    assert.equal(
      harness.database.prepare(`SELECT revision FROM commerce_delivery_owner_revisions
        WHERE owner = 'source-owner'`).get()!.revision,
      1,
      replacement,
    );
    await assert.rejects(
      stale.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
      replacement,
    );
    if (replacement !== 'set') assert.equal(await repository.get(staleClaim), null, replacement);
  }
});

test('delivery-owner guards isolate membership and returned-document conflicts', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const first = commerceKeys.deliveryOrder('drop', '1');
  const second = commerceKeys.deliveryOrder('drop', '2');
  await repository.run(10, async (unit) => {
    await unit.create(first, { owner: 'source-owner', status: 'processing' });
    await unit.create(second, { owner: 'source-owner', status: 'processing' });
  });

  const membership = await repository.begin(11);
  await membership.queryDeliveryOrdersByOwner({ owner: 'source-owner', limit: 10 });
  await membership.create(commerceKeys.claimCode('MEMBERSHIP'), { status: 'unused' });
  await repository.run(12, async (unit) => unit.create(
    commerceKeys.deliveryOrder('drop', '3'),
    { owner: 'source-owner', status: 'processing' },
  ));
  await assert.rejects(
    membership.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );

  const returnedContent = await repository.begin(13);
  await returnedContent.queryDeliveryOrdersByOwner({ owner: 'source-owner', limit: 10 });
  await returnedContent.create(commerceKeys.claimCode('RETURNED-CONTENT'), { status: 'unused' });
  await repository.run(14, async (unit) => unit.update(first, { status: 'ready_to_ship' }));
  await assert.rejects(
    returnedContent.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );

  const unrelated = await repository.begin(15);
  await unrelated.queryDeliveryOrdersByOwner({ owner: 'source-owner', limit: 1 });
  await unrelated.create(commerceKeys.claimCode('UNRELATED'), { status: 'unused' });
  await repository.run(16, async (unit) => {
    await unit.update(second, { status: 'ready_to_ship' });
    await unit.create(commerceKeys.deliveryOrder('drop', 'other'), {
      owner: 'destination-owner',
      status: 'processing',
    });
    await unit.create(commerceKeys.claimCode('CONCURRENT'), { status: 'unused' });
  });
  await unrelated.commit();
  assert.deepEqual((await repository.get(commerceKeys.claimCode('UNRELATED')))?.data, { status: 'unused' });

  const ownerDeparture = await repository.begin(17);
  await ownerDeparture.queryDeliveryOrdersByOwner({ owner: 'source-owner', limit: 10 });
  await ownerDeparture.create(commerceKeys.claimCode('OWNER-DEPARTURE'), { status: 'unused' });
  await repository.run(18, async (unit) => unit.update(first, { owner: 'destination-owner' }));
  await assert.rejects(
    ownerDeparture.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
});

test('delivery-owner guards reject every scoped membership and path change', async () => {
  const scenarios: readonly Readonly<{
    name: string;
    seed: (
      repository: D1CommerceRepository,
    ) => Promise<void>;
    mutate: (
      repository: D1CommerceRepository,
      harness: ReturnType<typeof createCommerceD1Harness>,
    ) => Promise<void>;
  }>[] = [
    {
      name: 'initially absent owner insertion',
      seed: async () => undefined,
      mutate: async (repository) => {
        await repository.run(12, async (unit) => unit.create(
          commerceKeys.deliveryOrder('drop', 'inserted'),
          { owner: 'scope-owner', status: 'processing' },
        ));
      },
    },
    {
      name: 'matching deletion',
      seed: async (repository) => {
        await repository.run(10, async (unit) => unit.create(
          commerceKeys.deliveryOrder('drop', 'deleted'),
          { owner: 'scope-owner', status: 'processing' },
        ));
      },
      mutate: async (repository) => {
        await repository.run(12, async (unit) => unit.delete(
          commerceKeys.deliveryOrder('drop', 'deleted'),
          { mustExist: true },
        ));
      },
    },
    {
      name: 'move into owner',
      seed: async (repository) => {
        await repository.run(10, async (unit) => unit.create(
          commerceKeys.deliveryOrder('drop', 'arriving'),
          { owner: 'other-owner', status: 'processing' },
        ));
      },
      mutate: async (repository) => {
        await repository.run(12, async (unit) => unit.update(
          commerceKeys.deliveryOrder('drop', 'arriving'),
          { owner: 'scope-owner' },
        ));
      },
    },
    {
      name: 'matching path change',
      seed: async (repository) => {
        await repository.run(10, async (unit) => unit.create(
          commerceKeys.deliveryOrder('drop', 'before'),
          { owner: 'scope-owner', status: 'processing' },
        ));
      },
      mutate: async (repository) => {
        await repository.run(12, async (unit) => {
          await unit.getMany([commerceKeys.deliveryOrder('drop', 'before'), commerceKeys.deliveryOrder('drop', 'after')]);
          await unit.delete(commerceKeys.deliveryOrder('drop', 'before'), { mustExist: true });
          await unit.create(commerceKeys.deliveryOrder('drop', 'after'), { owner: 'scope-owner', status: 'processing' });
        });
      },
    },
  ];

  for (const scenario of scenarios) {
    const harness = createCommerceD1Harness();
    const repository = new D1CommerceRepository(harness.db);
    await scenario.seed(repository);
    const unit = await repository.begin(11);
    await unit.queryDeliveryOrdersByOwner({ owner: 'scope-owner', limit: 10 });
    await unit.create(commerceKeys.claimCode('SCOPED-GUARD'), { status: 'unused' });
    await scenario.mutate(repository, harness);
    await assert.rejects(
      unit.commit(),
      (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
      scenario.name,
    );
  }
});

test('read-only owner queries revalidate authority, scope epochs, and returned versions in one batch', async () => {
  const membershipCalls: CommerceD1CallObservation[] = [];
  const membershipHarness = createCommerceD1Harness({
    observeCall: (call) => membershipCalls.push(call),
  });
  const membershipRepository = new D1CommerceRepository(membershipHarness.db);
  await membershipRepository.run(10, async (unit) => unit.create(
    commerceKeys.deliveryOrder('drop', '1'),
    { owner: 'owner', status: 'processing' },
  ));
  const membership = await membershipRepository.begin(11);
  await membership.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
  await membershipRepository.run(12, async (unit) => unit.create(
    commerceKeys.deliveryOrder('drop', '2'),
    { owner: 'owner', status: 'processing' },
  ));
  membershipCalls.length = 0;
  await assert.rejects(
    membership.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
  assert.equal(membershipCalls.length, 1);
  assert.equal(membershipCalls[0].method, 'batch');
  if (membershipCalls[0].method !== 'batch') assert.fail('Expected one read-only revalidation batch.');
  assertReadOnlyRevalidationBatch(membershipCalls[0]);

  const contentHarness = createCommerceD1Harness();
  const contentRepository = new D1CommerceRepository(contentHarness.db);
  const contentKey = commerceKeys.deliveryOrder('drop', '1');
  await contentRepository.run(20, async (unit) => unit.create(
    contentKey,
    { owner: 'owner', status: 'processing' },
  ));
  const content = await contentRepository.begin(21);
  await content.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
  await contentRepository.run(22, async (unit) => unit.update(contentKey, { status: 'ready_to_ship' }));
  await assert.rejects(
    content.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );

  const unrelatedHarness = createCommerceD1Harness();
  const unrelatedRepository = new D1CommerceRepository(unrelatedHarness.db);
  await unrelatedRepository.run(30, async (unit) => unit.create(
    commerceKeys.deliveryOrder('drop', '1'),
    { owner: 'owner', status: 'processing' },
  ));
  const unrelated = await unrelatedRepository.begin(31);
  await unrelated.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 });
  await unrelatedRepository.run(32, async (unit) => {
    await unit.create(commerceKeys.deliveryOrder('drop', 'other'), {
      owner: 'other-owner',
      status: 'processing',
    });
    await unit.create(commerceKeys.claimCode('UNRELATED-READ'), { status: 'unused' });
  });
  await unrelated.commit();

  const pointCalls: CommerceD1CallObservation[] = [];
  const pointHarness = createCommerceD1Harness({ observeCall: (call) => pointCalls.push(call) });
  const pointRepository = new D1CommerceRepository(pointHarness.db);
  const pointKey = commerceKeys.claimCode('POINT-READ');
  await pointRepository.run(40, async (unit) => unit.create(pointKey, { status: 'unused' }));
  const point = await pointRepository.begin(41);
  await point.get(pointKey);
  await pointRepository.run(42, async (unit) => unit.create(
    commerceKeys.claimCode('POINT-UNRELATED'),
    { status: 'unused' },
  ));
  pointCalls.length = 0;
  await point.commit();
  assert.equal(pointCalls.length, 1);
  assert.equal(pointCalls[0].method, 'batch');
  if (pointCalls[0].method !== 'batch') assert.fail('Expected one read-only revalidation batch.');
  assertReadOnlyRevalidationBatch(pointCalls[0]);
});

test('read-only revalidation rejects malformed authority, recovery and outbox batch responses', async (context) => {
  const mutations: Record<string, (results: D1Result<Record<string, unknown>>[]) => unknown> = {
    'missing batch': () => undefined,
    'missing result': (results) => results.slice(0, -1),
    'null authority result': (results) => [null, ...results.slice(1)],
    'null recovery rows': (results) => results.map((result, index) => index === 3 ? { ...result, results: null } : result),
    'failed outbox result': (results) => results.map((result, index) => index === 4 ? { ...result, success: false } : result),
    'invalid outbox metadata': (results) => results.map((result, index) => index === 4 ? { ...result, meta: null } : result),
    'invalid conflict value': (results) => results.map((result, index) => index === 2 ? { ...result, results: [{ conflict: 2 }] } : result),
  };
  for (const [name, mutate] of Object.entries(mutations)) {
    await context.test(name, async (context) => {
      const harness = createCommerceD1Harness();
      context.after(() => harness.database.close());
      const key = commerceKeys.deliveryOrder('drop', 'READ-ONLY');
      seedCommerceDocument(harness, { key, data: { owner: 'owner', status: 'ready_to_ship' } });
      seedQueryNotification(harness, key);
      let revalidating = false;
      let revalidationCalls = 0;
      const db = new Proxy(harness.db, {
        get(target, property, receiver) {
          if (property === 'batch') return async (statements: D1PreparedStatement[]) => {
            const results = await target.batch<Record<string, unknown>>(statements);
            if (!revalidating) return results;
            revalidationCalls += 1;
            assert.equal(results.length, 5);
            return mutate(results);
          };
          return Reflect.get(target, property, receiver);
        },
      });
      const unit = await new D1CommerceRepository(db).begin(10);
      assert.ok(await unit.getRecoverySnapshot(key));
      assert.ok(await unit.getNotificationOutbox(key.path, 'ready'));
      revalidating = true;
      await assert.rejects(unit.commit(), isUnavailableCommerceError);
      assert.equal(revalidationCalls, 1);
    });
  }
});

test('read-only revalidation preserves preparation and execution failure causes', async (context) => {
  for (const phase of ['prepare', 'batch'] as const) {
    await context.test(phase, async (context) => {
      const harness = createCommerceD1Harness();
      context.after(() => harness.database.close());
      const cause = new Error('D1 read-only failure');
      let fail = false;
      const db = new Proxy(harness.db, {
        get(target, property, receiver) {
          if (property === phase && fail) return () => { throw cause; };
          return Reflect.get(target, property, receiver);
        },
      });
      const unit = await new D1CommerceRepository(db).begin(10);
      assert.equal(await unit.get(commerceKeys.claimCode('ABSENT')), null);
      fail = true;
      await assert.rejects(unit.commit(), (error: unknown) => {
        assert.ok(error instanceof CommerceRepositoryError);
        assert.equal(error.code, 'unavailable');
        assert.equal(error.cause, cause);
        return true;
      });
    });
  }
});

test('read-only point transactions reject same-path changes and ABA', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const changed = commerceKeys.claimCode('CHANGED');
  const recreated = commerceKeys.claimCode('RECREATED');
  await repository.run(10, async (unit) => {
    await unit.create(changed, { value: 'original' });
    await unit.create(recreated, { value: 'original' });
  });

  const staleChanged = await repository.begin(11);
  await staleChanged.get(changed);
  await repository.run(12, async (unit) => unit.update(changed, { value: 'updated' }));
  await assert.rejects(
    staleChanged.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );

  const staleRecreated = await repository.begin(13);
  await staleRecreated.get(recreated);
  await repository.run(14, async (unit) => unit.delete(recreated, { mustExist: true }));
  await repository.run(15, async (unit) => unit.create(recreated, { value: 'replacement' }));
  await assert.rejects(
    staleRecreated.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
});

test('empty read-only owner queries reject concurrent same-owner inserts in one batch', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  const unit = await repository.begin(10);
  assert.deepEqual(await unit.queryDeliveryOrdersByOwner({ owner: 'owner', limit: 10 }), []);
  await repository.run(11, async (concurrent) => concurrent.create(
    commerceKeys.deliveryOrder('drop', '1'),
    { owner: 'owner', status: 'processing' },
  ));

  calls.length = 0;
  await assert.rejects(
    unit.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'aborted',
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one read-only revalidation batch.');
  assertReadOnlyRevalidationBatch(calls[0]);
});

test('missing point reads tolerate unrelated writes and revalidate in one batch', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (call) => calls.push(call) });
  const repository = new D1CommerceRepository(harness.db);
  const unit = await repository.begin(10);
  assert.equal(await unit.get(commerceKeys.claimCode('MISSING')), null);
  await repository.run(11, async (concurrent) => concurrent.create(
    commerceKeys.claimCode('UNRELATED'),
    { status: 'unused' },
  ));

  calls.length = 0;
  await unit.commit();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one read-only revalidation batch.');
  assertReadOnlyRevalidationBatch(calls[0]);
});

test('native preconditions distinguish create, existence, and version conflicts atomically', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const existing = commerceKeys.claimCode('EXISTING');
  const missing = commerceKeys.claimCode('MISSING');
  await repository.run(10, async (unit) => unit.create(existing, { status: 'unused' }));

  await assert.rejects(repository.run(11, async (unit) => unit.create(existing, { status: 'duplicate' })),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'already-exists');
  await assert.rejects(repository.run(12, async (unit) => unit.update(missing, { status: 'used' })),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'failed-precondition');

  const createRace = await repository.begin(13);
  await createRace.create(missing, { status: 'first' });
  await repository.run(14, async (unit) => unit.create(missing, { status: 'second' }));
  await assert.rejects(createRace.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'already-exists');

  const replacement = commerceKeys.claimCode('REPLACEMENT');
  const deleteRace = await repository.begin(15);
  await deleteRace.update(existing, { status: 'used' });
  await deleteRace.create(replacement, { status: 'unused' });
  await repository.run(16, async (unit) => unit.delete(existing, { mustExist: true }));
  await assert.rejects(deleteRace.commit(),
    (error: unknown) => error instanceof CommerceWriteConflict && error.code === 'failed-precondition');
  assert.equal(await repository.get(replacement), null);
});

test('units revalidate cached authority when committing after a pause', async () => {
  const harness = createCommerceD1Harness();
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.claimCode('ABC');
  await repository.run(10, async (unit) => unit.create(key, { status: 'unused' }));
  const storedBefore = {
    ...harness.database.prepare(`SELECT document_json, version FROM commerce_documents
      WHERE document_path = ?`).get(key.path),
  };
  const revisionBefore = Number(harness.database.prepare(`SELECT documents_revision
    FROM commerce_authority_control WHERE singleton = 1`).get()!.documents_revision);
  const readOnlyUnit = await repository.begin(11);
  await readOnlyUnit.get(key);
  const writeUnit = await repository.begin(12);
  await writeUnit.get(key);

  pauseCommerce(harness);
  await writeUnit.update(key, { status: 'used' });

  await assert.rejects(readOnlyUnit.commit(), isUnavailableCommerceError);
  await assert.rejects(writeUnit.commit(), isUnavailableCommerceError);
  assert.deepEqual({
    ...harness.database.prepare(`SELECT document_json, version FROM commerce_documents
      WHERE document_path = ?`).get(key.path),
  }, storedBefore);
  assert.equal(
    Number(harness.database.prepare(`SELECT documents_revision
      FROM commerce_authority_control WHERE singleton = 1`).get()!.documents_revision),
    revisionBefore,
  );
  assert.equal(
    harness.database.prepare('SELECT COUNT(*) AS count FROM commerce_commit_guards').get()!.count,
    0,
  );
});

test('standalone reads use one authoritative two-statement batch', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({
    observeCall: (observation) => calls.push(observation),
  });
  const repository = new D1CommerceRepository(harness.db);
  const existingKey = commerceKeys.claimCode('EXISTING');
  seedCommerceDocument(harness, { key: existingKey, data: { status: 'unused' } });

  const existing = await readWithSingleBatch(calls, () => repository.get(existingKey));
  assert.deepEqual(existing?.data, { status: 'unused' });
  assert.equal(calls[0].method, 'batch');
  if (calls[0].method !== 'batch') assert.fail('Expected one D1 batch call.');
  assert.match(calls[0].statements[1].sql, /document_path = \?\s+LIMIT 1/);

  const missing = await readWithSingleBatch(calls, () => repository.get(commerceKeys.claimCode('MISSING')));
  assert.equal(missing, null);
  assert.equal(calls[1].method, 'batch');
  if (calls[1].method !== 'batch') assert.fail('Expected one D1 batch call.');
  assert.match(calls[1].statements[1].sql, /document_path = \?\s+LIMIT 1/);

  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryShipmentHistoryPage({ owner: 'owner', limit: 1 })),
    { orders: [], nextCursor: null },
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryFulfillmentOrders({ dropId: 'drop', limit: 1 })),
    [],
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryManualReviewCheckouts({ dropId: 'drop', limit: 26 })),
    [],
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryLegacyClaimAssignments({ code: 'MISSING' })),
    [],
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryDeliveryOrderOwners({ limit: 1 })),
    [],
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryDeliveryRecoveryPage({ owner: 'owner', phase: 'processing', limit: 8 })),
    [],
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryDeliveryRecoveryState({ owner: 'owner', nowMs: 1 })),
    { remainingProcessing: 0, nextCheckAt: null },
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryPendingReadyNotifications({ limit: 1 })),
    [],
  );
  const ownerlessNotificationCall = calls.at(-1);
  assert.equal(ownerlessNotificationCall?.method, 'batch');
  if (ownerlessNotificationCall?.method !== 'batch') assert.fail('Expected one D1 batch call.');
  assert.match(
    ownerlessNotificationCall.statements[1].sql,
    /INDEXED BY commerce_notification_outbox_pending_path\s/,
  );
  assert.doesNotMatch(ownerlessNotificationCall.statements[1].sql, /INDEXED BY commerce_documents_delivery_owner_status/);
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryPendingReadyNotifications({
      limit: 1,
      owner: 'owner',
    })),
    [],
  );
  const ownerNotificationCall = calls.at(-1);
  assert.equal(ownerNotificationCall?.method, 'batch');
  if (ownerNotificationCall?.method !== 'batch') assert.fail('Expected one D1 batch call.');
  assert.match(
    ownerNotificationCall.statements[1].sql,
    /INDEXED BY commerce_notification_outbox_pending_owner_path\s/,
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.packStatusOutbox.queryDue({
      dropId: 'drop',
      dueAtMs: 1,
      limit: 1,
    })),
    [],
  );
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryStaleStripeFulfillments(1)),
    { candidates: [], hasMore: false },
  );
  const staleCall = calls.at(-1);
  assert.equal(staleCall?.method, 'batch');
  if (staleCall?.method !== 'batch') assert.fail('Expected one D1 batch call.');
  assert.match(staleCall.statements[1].sql, /INDEXED BY commerce_stripe_checkout_state_reconciliation_due/);
  assert.deepEqual(
    await readWithSingleBatch(calls, () => repository.queryDueStripeTerminalNotifications(1)),
    { candidates: [], hasMore: false },
  );
  assert.equal(calls.length, 14);
});

test('all standalone reads fail closed when commerce is paused', async () => {
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({
    observeCall: (observation) => calls.push(observation),
  });
  pauseCommerce(harness);
  const repository = new D1CommerceRepository(harness.db);
  const operations: readonly {
    name: string;
    read: (value: D1CommerceRepository) => Promise<unknown>;
  }[] = [
    { name: 'get', read: (value) => value.get(commerceKeys.claimCode('MISSING')) },
    { name: 'getMany', read: (value) => value.getMany([commerceKeys.claimCode('A'), commerceKeys.claimCode('B')]) },
    { name: 'queryShipmentHistoryPage', read: (value) => value.queryShipmentHistoryPage({ owner: 'owner', limit: 1 }) },
    { name: 'queryFulfillmentOrders', read: (value) => value.queryFulfillmentOrders({ dropId: 'drop', limit: 1 }) },
    { name: 'queryManualReviewCheckouts', read: (value) => value.queryManualReviewCheckouts({ dropId: 'drop', limit: 26 }) },
    { name: 'queryLegacyClaimAssignments', read: (value) => value.queryLegacyClaimAssignments({ code: 'MISSING' }) },
    {
      name: 'queryDeliveryOrderOwners',
      read: (value) => value.queryDeliveryOrderOwners({ limit: 1 }),
    },
    {
      name: 'queryDeliveryRecoveryPage',
      read: (value) => value.queryDeliveryRecoveryPage({ owner: 'owner', phase: 'processing', limit: 8 }),
    },
    {
      name: 'queryDeliveryRecoveryState',
      read: (value) => value.queryDeliveryRecoveryState({ owner: 'owner', nowMs: 1 }),
    },
    {
      name: 'queryPendingReadyNotifications',
      read: (value) => value.queryPendingReadyNotifications({ limit: 1 }),
    },
    {
      name: 'queryDuePackStatusProjections',
      read: (value) => value.packStatusOutbox.queryDue({ dropId: 'drop', dueAtMs: 1, limit: 1 }),
    },
    {
      name: 'queryStaleStripeFulfillments',
      read: (value) => value.queryStaleStripeFulfillments(1),
    },
    {
      name: 'queryDueStripeTerminalNotifications',
      read: (value) => value.queryDueStripeTerminalNotifications(1),
    },
  ];

  for (const operation of operations) {
    const previousCount = calls.length;
    await assert.rejects(operation.read(repository), isUnavailableCommerceError, operation.name);
    assert.equal(calls.length, previousCount + 1, operation.name);
    const call = calls[previousCount];
    assert.equal(call.method, 'batch', operation.name);
    if (call.method !== 'batch') assert.fail(`${operation.name} did not use one D1 batch.`);
    assertAuthoritativeReadBatch(call);
  }
});

test('Admin IRL Workflow status uses an indexed exact lookup and remains available while commerce is paused', async () => {
  const operationId = `airf-v1-${'a'.repeat(64)}`;
  const missingOperationId = `airf-v1-${'b'.repeat(64)}`;
  const duplicateOperationId = `airf-v1-${'c'.repeat(64)}`;
  const calls: CommerceD1CallObservation[] = [];
  const harness = createCommerceD1Harness({ observeCall: (observation) => calls.push(observation) });
  seedCommerceDocuments(harness, [{
    key: commerceKeys.adminIrlRedeemRequest('drop', 'request-one'),
    data: {
      status: 'processing',
      workflowFinalizeV1: { version: 1, operationId },
    },
  }, {
    key: commerceKeys.deliveryOrder('drop', 'unrelated'),
    data: { workflowFinalizeV1: { version: 1, operationId } },
  }, {
    key: commerceKeys.adminIrlRedeemRequest('drop', 'duplicate-one'),
    data: { workflowFinalizeV1: { version: 1, operationId: duplicateOperationId } },
  }, {
    key: commerceKeys.adminIrlRedeemRequest('drop', 'duplicate-two'),
    data: { workflowFinalizeV1: { version: 1, operationId: duplicateOperationId } },
  }]);
  const repository = new D1CommerceRepository(harness.db);
  assert.equal(await repository.getAdminIrlRedeemRequestForWorkflowStatus(missingOperationId), null);
  const found = await repository.getAdminIrlRedeemRequestForWorkflowStatus(operationId);
  assert.equal(found?.key.path, 'drops/drop/adminIrlRedeemRequests/request-one');
  const call = calls.at(-1);
  assert.equal(call?.method, 'batch');
  if (call?.method !== 'batch') assert.fail('Expected one D1 batch call.');
  const lookupSql = call.statements[1].sql;
  const plan = harness.database.prepare(`EXPLAIN QUERY PLAN ${lookupSql}`)
    .all(operationId)
    .map((row) => String(row.detail))
    .join('\n');
  assert.match(plan, /SEARCH commerce_documents USING INDEX commerce_admin_irl_redeem_workflow_operation\b/);
  assert.doesNotMatch(plan, /SCAN commerce_documents|USE TEMP B-TREE/i);
  await assert.rejects(
    repository.getAdminIrlRedeemRequestForWorkflowStatus(duplicateOperationId),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'internal',
  );

  pauseCommerce(harness);
  await assert.rejects(
    repository.get(commerceKeys.adminIrlRedeemRequest('drop', 'request-one')),
    isUnavailableCommerceError,
  );
  assert.deepEqual(await repository.getAdminIrlRedeemRequestForWorkflowStatus(operationId), found);
  assert.equal(await repository.getAdminIrlRedeemRequestForWorkflowStatus(missingOperationId), null);

  await assert.rejects(
    repository.getAdminIrlRedeemRequestForWorkflowStatus(duplicateOperationId),
    (error: unknown) => error instanceof CommerceRepositoryError && error.code === 'internal',
  );
});

test('standalone read preparation and batch failures log once and preserve the D1 cause', async (context) => {
  const reads: Array<[string, (repository: D1CommerceRepository) => Promise<unknown>]> = [
    ['ordinary', (repository) => repository.get(commerceKeys.claimCode('MISSING'))],
    ['recovery snapshot', (repository) => repository.getRecoverySnapshot(commerceKeys.deliveryOrder('drop', '1'))],
    ['recovery summary', (repository) => repository.queryDeliveryRecoveryState({ owner: 'owner', nowMs: 1 })],
    ['recovery page', (repository) => repository.queryDeliveryRecoveryPage({ owner: 'owner', phase: 'processing', limit: 1 })],
    ['ready recovery page', (repository) => repository.queryDeliveryRecoveryPage({ owner: 'owner', phase: 'ready', limit: 1 })],
    ['ready notification', (repository) => repository.queryDueReadyNotifications({ dueAtMs: 1, limit: 1 })],
    ['Stripe notification', (repository) => repository.queryDueStripeTerminalNotifications(1)],
  ];
  for (const [name, read] of reads) {
    for (const phase of ['prepare', 'batch']) {
      await context.test(`${name}: ${phase}`, async (context) => {
        const cause = new Error(`D1 ${phase} failed`);
        const log = context.mock.method(console, 'error', () => {});
        const harness = createCommerceD1Harness();
        context.after(() => harness.database.close());
        let preparations = 0;
        const db = new Proxy(harness.db, {
          get(target, property, receiver) {
            if (property === 'batch') return async () => { throw cause; };
            if (property === 'prepare') return (sql: string) => {
              preparations += 1;
              if (phase === 'prepare' && preparations === 2) throw cause;
              return target.prepare(sql);
            };
            return Reflect.get(target, property, receiver);
          },
        });
        await assert.rejects(read(new D1CommerceRepository(db)), (error: unknown) => {
          assert.ok(error instanceof CommerceRepositoryError);
          assert.equal(error.code, 'unavailable');
          assert.equal(error.cause, cause);
          return true;
        });
        assert.deepEqual(log.mock.calls.map(({ arguments: args }) => args), [[{
          event: 'commerce_d1_read_failed',
          error: { name: 'Error', message: cause.message },
        }]]);
      });
    }
  }
});

test('guarded read policies reject missing store modes before returning results', async (context) => {
  const cases: Array<{
    name: string;
    read: (repository: D1CommerceRepository) => Promise<unknown>;
    guardIndex: number;
    column: string;
    message: string;
  }> = [
    { name: 'Stripe checkout', read: (repository) => repository.get(commerceKeys.stripeCheckout('drop', 'session')),
      guardIndex: 0, column: 'checkout_state_mode', message: 'Commerce is temporarily unavailable for maintenance.' },
    { name: 'mixed batch with Stripe checkout', read: (repository) => repository.getMany([
      commerceKeys.deliveryOrder('drop', '1'), commerceKeys.stripeCheckout('drop', 'session'),
    ]), guardIndex: 0, column: 'checkout_state_mode', message: 'Commerce is temporarily unavailable for maintenance.' },
    { name: 'delivery recovery', read: (repository) => repository.getRecoverySnapshot(commerceKeys.deliveryOrder('drop', '1')),
      guardIndex: 0, column: 'recovery_mode', message: 'Commerce is temporarily unavailable for maintenance.' },
    { name: 'ready recovery state', read: (repository) => repository.queryDeliveryRecoveryPage({ owner: 'owner', phase: 'ready', limit: 1 }),
      guardIndex: 0, column: 'recovery_mode', message: 'Commerce is temporarily unavailable for maintenance.' },
    { name: 'ready recovery notifications', read: (repository) => repository.queryDeliveryRecoveryPage({ owner: 'owner', phase: 'ready', limit: 1 }),
      guardIndex: 2, column: 'storage_mode', message: 'Notification outbox is unavailable.' },
    { name: 'ready notifications', read: (repository) => repository.queryDueReadyNotifications({ dueAtMs: 1, limit: 1 }),
      guardIndex: 0, column: 'storage_mode', message: 'Notification outbox is unavailable.' },
    { name: 'Stripe notification checkout', read: (repository) => repository.queryDueStripeTerminalNotifications(1),
      guardIndex: 0, column: 'checkout_state_mode', message: 'Commerce is temporarily unavailable for maintenance.' },
    { name: 'Stripe notification outbox', read: (repository) => repository.queryDueStripeTerminalNotifications(1),
      guardIndex: 0, column: 'storage_mode', message: 'Notification outbox is unavailable.' },
  ];
  for (const entry of cases) {
    for (const mode of [undefined, 'legacy']) {
      await context.test(`${entry.name}: ${String(mode)}`, async (context) => {
        const log = context.mock.method(console, 'error', () => {});
        const harness = createCommerceD1Harness();
        context.after(() => harness.database.close());
        const batch = harness.db.batch.bind(harness.db);
        context.mock.method(harness.db, 'batch', async (statements: D1PreparedStatement[]) => {
          const results = await batch<Record<string, unknown>>(statements);
          results[entry.guardIndex].results[0][entry.column] = mode;
          return results;
        });
        await assert.rejects(entry.read(new D1CommerceRepository(harness.db)), (error: unknown) => {
          assert.ok(error instanceof CommerceRepositoryError);
          assert.equal(error.code, 'unavailable');
          assert.equal(error.message, entry.message);
          assert.equal(error.cause, undefined);
          return true;
        });
        assert.equal(log.mock.callCount(), 0);
      });
    }
  }
});

test('guarded reads preserve authority metadata policies and do not classify malformed results as execution failures', async (context) => {
  const reads: Array<[string, boolean, (repository: D1CommerceRepository) => Promise<unknown>]> = [
    ['ordinary', true, (repository) => repository.get(commerceKeys.claimCode('MISSING'))],
    ['recovery', false, (repository) => repository.getRecoverySnapshot(commerceKeys.deliveryOrder('drop', '1'))],
    ['notification', false, (repository) => repository.queryDueReadyNotifications({ dueAtMs: 1, limit: 1 })],
  ];
  for (const [name, requireMeta, read] of reads) {
    for (const corruption of ['authority metadata', 'missing authority', 'incomplete batch', 'invalid document']) {
      await context.test(`${name}: ${corruption}`, async (context) => {
        const log = context.mock.method(console, 'error', () => {});
        const harness = createCommerceD1Harness();
        context.after(() => harness.database.close());
        const batch = harness.db.batch.bind(harness.db);
        context.mock.method(harness.db, 'batch', async (statements: D1PreparedStatement[]) => {
          const results = await batch<Record<string, unknown>>(statements);
          if (corruption === 'authority metadata') return [{ ...results[0], meta: undefined }, ...results.slice(1)];
          if (corruption === 'missing authority') return [{ ...results[0], results: [] }, ...results.slice(1)];
          if (corruption === 'incomplete batch') return results.slice(0, -1);
          return [results[0], { ...results[1], results: [{}] }];
        });
        if (corruption === 'authority metadata' && !requireMeta) {
          await read(new D1CommerceRepository(harness.db));
        } else {
          await assert.rejects(read(new D1CommerceRepository(harness.db)), (error: unknown) => {
            assert.ok(error instanceof CommerceRepositoryError);
            assert.equal(error.code, 'unavailable');
            assert.equal(error.cause, undefined);
            return true;
          });
        }
        assert.equal(log.mock.callCount(), 0);
      });
    }
  }
});

test('receipt claim Workflow lookup remains available while commerce is paused', async (context) => {
  const harness = createCommerceD1Harness();
  context.after(() => harness.database.close());
  const key = commerceKeys.claimCode('CLAIM');
  seedCommerceDocument(harness, { key, data: { receiptClaimWorkflowV1: { operationId: 'receipt-operation' } } });
  const repository = new D1CommerceRepository(harness.db);
  const found = await repository.getReceiptClaimWorkflowOperation('receipt-operation');
  assert.equal(found?.key.path, key.path);
  pauseCommerce(harness);
  await assert.rejects(repository.get(key), isUnavailableCommerceError);
  assert.deepEqual(await repository.getReceiptClaimWorkflowOperation('receipt-operation'), found);
  assert.equal(await repository.getReceiptClaimWorkflowOperation('missing-operation'), null);
});

test('a pause committed after a read batch affects only the next read', async () => {
  let harness: ReturnType<typeof createCommerceD1Harness>;
  let batchCount = 0;
  harness = createCommerceD1Harness({
    observeBatchAfterCommit: () => {
      batchCount += 1;
      if (batchCount === 1) pauseCommerce(harness);
    },
  });
  const key = commerceKeys.claimCode('EXISTING');
  seedCommerceDocument(harness, { key, data: { status: 'unused' } });
  const repository = new D1CommerceRepository(harness.db);

  assert.deepEqual((await repository.get(key))?.data, { status: 'unused' });
  assert.equal(batchCount, 1);
  await assert.rejects(repository.get(key), isUnavailableCommerceError);
  assert.equal(batchCount, 2);
});

test('a revision committed after a query batch does not retry that snapshot', async () => {
  let harness: ReturnType<typeof createCommerceD1Harness>;
  let batchCount = 0;
  harness = createCommerceD1Harness({
    observeBatchAfterCommit: () => {
      batchCount += 1;
      if (batchCount !== 1) return;
      seedCommerceDocument(harness, {
        key: commerceKeys.deliveryOrder('drop', '2'),
        data: { owner: 'owner', status: 'ready_to_ship', createdAt: 2 },
      });
    },
  });
  seedCommerceDocument(harness, {
    key: commerceKeys.deliveryOrder('drop', '1'),
    data: { owner: 'owner', status: 'ready_to_ship', createdAt: 1 },
  });
  const repository = new D1CommerceRepository(harness.db);

  const first = await repository.queryShipmentHistoryPage({ owner: 'owner', limit: 2 });
  assert.deepEqual(first.orders.map((order) => order.deliveryId), [1]);
  assert.equal(first.nextCursor, null);
  assert.equal(batchCount, 1);

  const second = await repository.queryShipmentHistoryPage({ owner: 'owner', limit: 2 });
  assert.deepEqual(second.orders.map((order) => order.deliveryId), [2, 1]);
  assert.equal(second.nextCursor, null);
  assert.equal(batchCount, 2);
});
