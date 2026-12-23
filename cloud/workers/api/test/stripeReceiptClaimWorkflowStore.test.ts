import assert from 'node:assert/strict';
import test from 'node:test';
import type { WorkflowStep } from 'cloudflare:workers';
import type { StripeReceiptClaimResult } from '../../../../shared/contracts.js';
import { D1CommerceRepository, commerceKeys } from '../src/commerceRepository.js';
import { reconcileReceiptClaimWorkflows } from '../src/stripeReceiptClaimWorkflowDispatch.js';
import { loadCloudflareWorkersModule } from './cloudflareWorkersTestLoader.ts';
import { createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import {
  advanceReceiptClaimWorkflowGeneration,
  claimReceiptClaimWorkflowDispatch,
  completeReceiptClaimWorkflow,
  failReceiptClaimWorkflow,
  loadReceiptClaimWorkflow,
  persistReceiptClaimWorkflowSubmission,
  queryDueReceiptClaimWorkflows,
  recoverReceiptClaimWorkflow,
  reserveReceiptClaimWorkflow,
  settleReceiptClaimWorkflowLegacySubmissions,
  settleReceiptClaimWorkflowSubmission,
} from '../src/stripeReceiptClaimWorkflowStore.js';
import { parseReceiptClaimWorkflowState, type ReceiptClaimWorkflowSubmission } from '../src/stripeReceiptClaimWorkflowState.js';
import { receiptClaimWorkflowFailure } from '../src/stripeReceiptClaimWorkflowSupport.js';
import { runtimeForDrop } from '../src/stripeReceiptClaimOnchain.js';

const CODE = 'ABCDEF-1234567890';
const DROP = 'card_nft_2';
const RECIPIENT = '11111111111111111111111111111111';
const NOW = 1_800_000_000_000;

function setup(options: Parameters<typeof createCommerceD1Harness>[0] = {}, claimFields = {}, orderFields = {}) {
  const harness = createCommerceD1Harness(options);
  seedCommerceDocument(harness, { key: commerceKeys.claimCode(CODE), data: {
    namespace: 'stripe_receipt_v1', code: CODE, dropId: DROP, deliveryId: 7, boxId: 16, status: 'unclaimed', ...claimFields,
  } });
  seedCommerceDocument(harness, { key: commerceKeys.deliveryOrder(DROP, '7'), data: {
    dropId: DROP, deliveryId: 7, source: 'stripe_offchain', irlClaims: [],
    stripeReceiptClaim: { namespace: 'stripe_receipt_v1', code: CODE, boxId: 16, status: 'unclaimed' },
    ...orderFields,
  } });
  const context = { repository: new D1CommerceRepository(harness.db), signal: new AbortController().signal, nowMs: NOW };
  return { ...harness, context };
}

function legacyClaimedPack(claimFields = {}) {
  return setup({}, { status: 'claimed', recipient: RECIPIENT, receiptTxs: ['signature'], ...claimFields }, {
    irlClaims: [{ boxId: 16, boxAssetId: 'pack-asset', dudeIds: [46, 47, 48] }],
  });
}

test('legacy claimed packs recover three card receipts only after verifying their ownership', async (t) => {
  for (const validProof of [true, false]) {
    const fixture = legacyClaimedPack();
    t.after(() => fixture.database.close());
    const runtime = runtimeForDrop(DROP);
    const verified: string[] = [];
    const stored = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
    const result = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW, {
      provider: { apiKey: 'test-key', signal: fixture.context.signal, providerFetch: async (_input, init) => {
        const request = JSON.parse(String(init?.body)) as { id: string; method: string; params: { id: string; ownerAddress: string; cursor?: string } };
        let result: unknown;
        if (request.method === 'searchAssets') {
          assert.equal(request.params.ownerAddress, RECIPIENT);
          result = request.params.cursor ? { items: [] } : { cursor: 'next', items: [46, 47, 48].map((id) => ({
            id: `figure-${id}`, ownership: { owner: RECIPIENT },
            grouping: [{ group_key: 'collection', group_value: runtime.collectionMint.toBase58() }],
            content: { json_uri: `${runtime.config.metadataBase}/rf${id}.json` },
          })) };
        } else {
          assert.equal(request.method, 'getAssetProof');
          verified.push(request.params.id);
          result = { tree_id: validProof ? runtime.receiptsMerkleTree.toBase58() : RECIPIENT, root: RECIPIENT, proof: [] };
        }
        return Response.json({ jsonrpc: '2.0', id: request.id, result });
      } },
    });
    assert.deepEqual(result, { status: 'complete', result: {
      processed: true, dropId: DROP, deliveryId: 7, receiptTxs: ['signature'],
      ...(validProof ? { receiptKind: 'figure', receiptsTransferred: 3, figureIds: [46, 47, 48] }
        : { receiptKind: 'box', receiptsTransferred: 1 }),
    } });
    assert.deepEqual(verified.sort(), ['figure-46', 'figure-47', 'figure-48']);
    assert.deepEqual(await fixture.context.repository.get(commerceKeys.claimCode(CODE)), stored);
  }
});

test('legacy claimed packs remain complete when receipt enrichment fails', async (t) => {
  const fixture = legacyClaimedPack();
  t.after(() => fixture.database.close());
  let providerCalls = 0;
  const result = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW, {
    provider: { apiKey: 'test-key', signal: fixture.context.signal, providerFetch: async () => {
      providerCalls += 1;
      throw new Error('provider unavailable');
    } },
  });
  assert.ok(providerCalls > 0);
  assert.deepEqual(result, { status: 'complete', result: {
    processed: true, dropId: DROP, deliveryId: 7, receiptTxs: ['signature'], receiptKind: 'box', receiptsTransferred: 1,
  } });
});

test('stored legacy receipt metadata bypasses provider enrichment', async (t) => {
  const fixture = legacyClaimedPack({ receiptKind: 'figure', receiptsTransferred: 3, figureIds: [46, 47, 48] });
  t.after(() => fixture.database.close());
  let providerCalls = 0;
  const result = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW, {
    provider: { apiKey: 'test-key', signal: fixture.context.signal, providerFetch: async () => {
      providerCalls += 1;
      throw new Error('unexpected provider request');
    } },
  });
  assert.equal(providerCalls, 0);
  assert.deepEqual(result, { status: 'complete', result: {
    processed: true, dropId: DROP, deliveryId: 7, receiptTxs: ['signature'], receiptKind: 'figure', receiptsTransferred: 3,
    figureIds: [46, 47, 48],
  } });
});

function submission(signature = 'signature-one'): ReceiptClaimWorkflowSubmission {
  return {
    signature, signedTransactionBase64: 'dHJhbnNhY3Rpb24=', blockhash: 'blockhash', lastValidBlockHeight: 100, preparedAtMs: NOW,
    status: 'prepared', target: { flow: 'legacy_pack', receiptAssetId: 'asset', figureIds: [], dropId: DROP,
      network: 'devnet', programId: 'program', collectionMint: 'collection', receiptsMerkleTree: 'tree', adminWallet: 'admin' },
  };
}

async function legacyDirectFixture(options: Parameters<typeof createCommerceD1Harness>[0] = {}) {
  const rejected = { signature: 'legacy-rejected', submittedAtMs: NOW - 1000, lastValidBlockHeight: 100, status: 'not_landed' as const };
  const unresolved = { signature: 'legacy-unresolved', submittedAtMs: NOW, lastValidBlockHeight: 200, status: 'submitted' as const };
  const fixture = setup(options, {
    receiptKind: 'figure', receiptAssetId: 'receipt-asset', figureId: 16,
    receiptTxs: [rejected.signature, unresolved.signature],
    receiptTxSubmissions: [{ ...rejected, status: 'submitted' }, unresolved],
  });
  await fixture.context.repository.run(NOW, async (unit) => {
    const key = commerceKeys.deliveryOrder(DROP, '7');
    await unit.get(key);
    await unit.update(key, {
      'stripeReceiptClaim.receiptKind': 'figure', 'stripeReceiptClaim.receiptAssetId': 'receipt-asset', 'stripeReceiptClaim.figureId': 16,
    });
  });
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail('Expected pending claim');
  return { ...fixture, snapshot: reserved.snapshot, rejected, unresolved };
}

test('legacy settlement preserves unresolved evidence and tolerates acknowledgement loss and replay', async (t) => {
  let loseNextCommit = false;
  const fixture = await legacyDirectFixture({ observeBatchAfterCommit: ({ statements }) => {
    if (loseNextCommit && statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) {
      loseNextCommit = false;
      throw new TypeError('commit acknowledgement lost');
    }
  } });
  t.after(() => fixture.database.close());
  loseNextCommit = true;
  const settled = await settleReceiptClaimWorkflowLegacySubmissions(fixture.context, fixture.snapshot, [fixture.rejected]);
  assert.equal(loseNextCommit, false);
  assert.deepEqual(settled.started.receiptTxs, [fixture.unresolved.signature]);
  assert.deepEqual(settled.started.receiptTxSubmissions, [fixture.rejected, fixture.unresolved]);
  assert.equal(settled.operation.recipient, RECIPIENT);
  const before = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
  await settleReceiptClaimWorkflowLegacySubmissions(fixture.context, fixture.snapshot, [fixture.rejected]);
  const after = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
  assert.equal(after?.version, before?.version);
});

test('legacy settlement rejects stale generations and altered submission identity', async (t) => {
  const fixture = await legacyDirectFixture();
  t.after(() => fixture.database.close());
  await assert.rejects(settleReceiptClaimWorkflowLegacySubmissions(fixture.context, fixture.snapshot,
    [{ ...fixture.rejected, lastValidBlockHeight: 101 }]), /submission changed/);
  await advanceReceiptClaimWorkflowGeneration(fixture.context, fixture.snapshot, NOW + 1);
  await assert.rejects(settleReceiptClaimWorkflowLegacySubmissions(fixture.context, fixture.snapshot, [fixture.rejected]), /execution changed/);
  const current = await loadReceiptClaimWorkflow(fixture.context, fixture.snapshot.operation.operationId);
  assert.deepEqual(current?.started.receiptTxs, [fixture.rejected.signature, fixture.unresolved.signature]);
  assert.equal(current?.started.receiptTxSubmissions[0].status, 'submitted');
});

test('legacy settlement cannot modify a terminal operation', async (t) => {
  const fixture = await legacyDirectFixture();
  t.after(() => fixture.database.close());
  await failReceiptClaimWorkflow(fixture.context, fixture.snapshot, { code: 'unavailable', message: 'Retry later.', retryable: true }, true);
  await assert.rejects(settleReceiptClaimWorkflowLegacySubmissions(fixture.context, fixture.snapshot, [fixture.rejected]), /no longer pending/);
  const current = await loadReceiptClaimWorkflow(fixture.context, fixture.snapshot.operation.operationId);
  assert.equal(current?.operation.phase, 'manual_review');
  assert.equal(current?.started.receiptTxSubmissions[0].status, 'submitted');
});

test('receipt claim reservations arbitrate recipients and retain one operation for duplicate starts', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const [first, second] = await Promise.all([
    reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW),
    reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW),
  ]);
  assert.equal(first.status, 'pending');
  assert.equal(second.status, 'pending');
  if (first.status !== 'pending' || second.status !== 'pending') return;
  assert.equal(first.snapshot.operation.operationId, second.snapshot.operation.operationId);
  await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, 'another-recipient', NOW), /original receiver/);
  const repeated = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW + 100_000, { allowNew: false });
  assert.equal(repeated.status, 'pending');
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW), [{
    operationId: first.snapshot.operation.operationId,
    documentPath: commerceKeys.claimCode(CODE).path,
    nextAttemptAtMs: NOW,
  }]);
});

test('receipt recovery keysets advance through due-time ties using the existing index', async (t) => {
  const queries: string[] = [];
  const fixture = createCommerceD1Harness({ observeStatement: ({ sql }) => { queries.push(sql); } });
  t.after(() => fixture.database.close());
  const candidates = [NOW - 1, NOW, NOW, NOW + 1].map((nextAttemptAtMs, index) => {
    const key = commerceKeys.claimCode(`ABCDEF-${String(index).padStart(10, '0')}`);
    const operationId = `src-v1-123e4567-e89b-42d3-a456-${String(index).padStart(12, '0')}`;
    seedCommerceDocument(fixture, { key, data: { receiptClaimWorkflowV1: {
      phase: 'pending', operationId, nextAttemptAtMs,
    } } });
    return { operationId, documentPath: key.path, nextAttemptAtMs };
  });
  const first = await queryDueReceiptClaimWorkflows(fixture.db, NOW, 2);
  assert.deepEqual(first, candidates.slice(0, 2));
  const next = await queryDueReceiptClaimWorkflows(fixture.db, NOW, 2, first[1]);
  assert.deepEqual(next, candidates.slice(2, 3));
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 1), [candidates[0]]);
  for (const [index, bindings] of [[0, [-Number.MAX_VALUE, NOW, 2]], [1, [-Number.MAX_VALUE, NOW, NOW, first[1].documentPath, 2]]] as const) {
    const plan = fixture.database.prepare(`EXPLAIN QUERY PLAN ${queries[index]}`).all(...bindings);
    const details = plan.map((row) => String(row.detail)).join('\n');
    assert.match(details, /SEARCH commerce_documents USING INDEX commerce_receipt_claim_workflow_due/);
    assert.doesNotMatch(details, /TEMP B-TREE/);
  }
});

test('receipt recovery keeps invalid operation IDs in its page so their cursor remains usable', async (t) => {
  const fixture = createCommerceD1Harness();
  t.after(() => fixture.database.close());
  const values = [null, 123, 'invalid', 'src-v1-123e4567-e89b-42d3-a456-426614174000'];
  for (const [index, operationId] of values.entries()) {
    seedCommerceDocument(fixture, { key: commerceKeys.claimCode(`ABCDEF-${String(index).padStart(10, '0')}`), data: {
      receiptClaimWorkflowV1: { phase: 'pending', operationId, nextAttemptAtMs: NOW },
    } });
  }
  const first = await queryDueReceiptClaimWorkflows(fixture.db, NOW, 3);
  assert.deepEqual(first.map((candidate) => candidate.operationId), values.slice(0, 3));
  const next = await queryDueReceiptClaimWorkflows(fixture.db, NOW, 3, first[2]);
  assert.deepEqual(next.map((candidate) => candidate.operationId), values.slice(3));
});

test('receipt recovery rejects invalid cursors and limits before querying', async () => {
  const db = { prepare: () => assert.fail('Invalid query must not reach D1') } as unknown as D1Database;
  const cursor = { documentPath: commerceKeys.claimCode(CODE).path, nextAttemptAtMs: NOW };
  const malformed: unknown[] = [null, {},
    ...[NaN, Infinity, -Infinity, '1000', null, true, false].map((nextAttemptAtMs) => ({ ...cursor, nextAttemptAtMs })),
    { ...cursor, documentPath: 'invalid' }, { ...cursor, documentPath: commerceKeys.deliveryOrder(DROP, '1').path }];
  for (const value of malformed) {
    await assert.rejects(queryDueReceiptClaimWorkflows(db, NOW, 8, value as typeof cursor), { code: 'invalid-argument' });
  }
  for (const limit of [0, -1, 0.5, 101]) {
    await assert.rejects(queryDueReceiptClaimWorkflows(db, NOW, limit), { code: 'invalid-argument' });
  }
  for (const cutoff of [-1, 0.5, NaN, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(queryDueReceiptClaimWorkflows(db, cutoff), { code: 'invalid-argument' });
  }
});

test('receipt recovery pages past malformed numeric timestamps using their original sort keys', async (t) => {
  const fixture = createCommerceD1Harness();
  t.after(() => fixture.database.close());
  const candidates = [-1e100, -1, 0.5, NOW].map((nextAttemptAtMs, index) => {
    const key = commerceKeys.claimCode(`ABCDEF-${String(index).padStart(10, '0')}`);
    const operationId = `src-v1-123e4567-e89b-42d3-a456-${String(index).padStart(12, '0')}`;
    seedCommerceDocument(fixture, { key, data: {
      receiptClaimWorkflowV1: { phase: 'pending', operationId, nextAttemptAtMs },
    } });
    return { operationId, documentPath: key.path, nextAttemptAtMs };
  });
  for (const [index, candidate] of candidates.entries()) {
    assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 1, candidates[index - 1]), [candidate]);
  }
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 1, candidates.at(-1)), []);
});

test('receipt recovery excludes overflowing JSON timestamps without excluding finite sort keys', async (t) => {
  const fixture = createCommerceD1Harness();
  t.after(() => fixture.database.close());
  const candidates = ['-1e999', String(-Number.MAX_VALUE), '-1', '1000', '1e999'].map((literal, index) => {
    const key = commerceKeys.claimCode(`ABCDEF-${String(index).padStart(10, '0')}`);
    const operationId = `src-v1-123e4567-e89b-42d3-a456-${String(index).padStart(12, '0')}`;
    seedCommerceDocument(fixture, { key, data: {} });
    fixture.database.prepare(`UPDATE commerce_documents SET document_json = ?, version = version + 1
      WHERE document_path = ?`).run(
      `{"receiptClaimWorkflowV1":{"phase":"pending","operationId":"${operationId}","nextAttemptAtMs":${literal}}}`,
      key.path,
    );
    return { operationId, documentPath: key.path, nextAttemptAtMs: Number(literal) };
  });
  const finite = candidates.slice(1, 4);
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 8), finite);
  for (const [index, candidate] of finite.entries()) {
    assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 1, finite[index - 1]), [candidate]);
  }
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 1, finite.at(-1)), []);
});

const pack = { boxId: 16, boxAssetId: 'pack-asset', dudeIds: [46, 47, 48] };
const packResult: StripeReceiptClaimResult = {
  processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'figure', receiptsTransferred: 3,
  figureIds: pack.dudeIds, receiptTxs: ['signature'],
};

test('equivalent numeric claim and order assignments stay readable after completion', async (t) => {
  const fixture = setup({}, { ...pack, dudeIds: ['46', '47', '48'] }, { irlClaims: [pack] });
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  await completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, packResult);
  assert.deepEqual(await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW), { status: 'complete', result: packResult });
});

test('receipt claim reservations reject missing and inconsistent records without writing', async (t) => {
  const cases = [
    { name: 'missing claim', remove: commerceKeys.claimCode(CODE), error: /Invalid receipt claim code/ },
    { name: 'missing order', remove: commerceKeys.deliveryOrder(DROP, '7'), error: /order not found/ },
    { name: 'inconsistent claim code', claim: { code: 'ZZZZZZ-1234567890' }, error: /inconsistent/ },
    { name: 'wrong claim namespace', claim: { namespace: 'other' }, error: /Invalid receipt claim code/ },
    { name: 'wrong order source', order: { source: 'other' }, error: /not for a receipt claim order/ },
    { name: 'conflicting pack asset', claim: { boxAssetId: 'other-asset' }, order: { irlClaims: [pack] }, error: /target is inconsistent/ },
    { name: 'conflicting legacy asset', claim: { boxAssetId: 'other-asset' },
      order: { items: [{ kind: 'box', refId: 16, assetId: 'assigned' }] }, error: /target is inconsistent/ },
    { name: 'conflicting pack ids', claim: { dudeIds: ['48', '47', '46'] }, order: { irlClaims: [pack] }, error: /target is inconsistent/ },
    { name: 'mismatched order claim', order: { stripeReceiptClaimsByBoxId: {
      box_16: { namespace: 'stripe_receipt_v1', code: 'ZZZZZZ-1234567890', boxId: 16, status: 'unclaimed' },
    } }, error: /mismatch/ },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, async (t) => {
      const fixture = setup({}, scenario.claim, scenario.order);
      t.after(() => fixture.database.close());
      if (scenario.remove) await fixture.context.repository.run(NOW, (unit) => unit.delete(scenario.remove));
      const before = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
      await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW), scenario.error);
      assert.deepEqual(await fixture.context.repository.get(commerceKeys.claimCode(CODE)), before);
    });
  }
});

test('pending claims reject a conflicting assignment before dispatch or completion', async (t) => {
  const fixture = setup({}, pack, { irlClaims: [pack] });
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const { operationId, generation } = reserved.snapshot.operation;
  await fixture.context.repository.run(NOW, (unit) => unit.update(commerceKeys.claimCode(CODE), { dudeIds: [46, 47, 49] }));
  await assert.rejects(claimReceiptClaimWorkflowDispatch(fixture.context, { operationId, generation, nowMs: NOW }), /target is inconsistent/);
  await assert.rejects(completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, packResult), /target is inconsistent/);
});

test('completion checks the pack result and current assignment before writing either document', async (t) => {
  const fixture = setup({}, pack, { irlClaims: [pack] });
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const keys = [commerceKeys.claimCode(CODE), commerceKeys.deliveryOrder(DROP, '7')];
  const before = await fixture.context.repository.getMany(keys);
  await assert.rejects(completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, {
    ...packResult, figureIds: [46, 47, 49],
  }), /target is inconsistent/);
  assert.deepEqual(await fixture.context.repository.getMany(keys), before);
  await fixture.context.repository.run(NOW, (unit) => unit.update(keys[1], {
    irlClaims: [{ ...pack, boxAssetId: 'other-asset' }],
  }));
  const changed = await fixture.context.repository.getMany(keys);
  await assert.rejects(completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, packResult), /target is inconsistent/);
  assert.deepEqual(await fixture.context.repository.getMany(keys), changed);
});

test('completion refuses to overwrite either reserved order claim after reassignment', async t => {
  for (const path of ['stripeReceiptClaimsByBoxId.box_16', 'stripeReceiptClaim']) {
    const fixture = setup({}, {}, { stripeReceiptClaimsByBoxId: {
      box_16: { namespace: 'stripe_receipt_v1', code: CODE, boxId: 16, status: 'unclaimed' },
    } });
    t.after(() => fixture.database.close());
    const { context } = fixture;
    const reserved = await reserveReceiptClaimWorkflow(context, CODE, RECIPIENT, NOW);
    if (reserved.status !== 'pending') return assert.fail();
    const keys = [commerceKeys.claimCode(CODE), commerceKeys.deliveryOrder(DROP, '7')];
    await context.repository.run(NOW, unit => unit.update(keys[1], { [`${path}.code`]: 'ABCDEF-0000000001' }));
    const before = await context.repository.getMany(keys);
    await assert.rejects(completeReceiptClaimWorkflow(context, reserved.snapshot, {
      processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: [],
    }), { code: 'failed-precondition' });
    assert.deepEqual(await context.repository.getMany(keys), before);
  }
});

test('completion rejects a reassigned direct receipt without writing either document', async (t) => {
  const { context, snapshot, database } = await legacyDirectFixture();
  t.after(() => database.close());
  const keys = [commerceKeys.claimCode(CODE), commerceKeys.deliveryOrder(DROP, '7')];
  await context.repository.run(NOW, unit => unit.update(keys[1], { 'stripeReceiptClaim.receiptAssetId': 'another-asset' }));
  const before = await context.repository.getMany(keys);
  await assert.rejects(completeReceiptClaimWorkflow(context, snapshot, {
    processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'figure', receiptsTransferred: 1,
    receiptAssetIds: ['receipt-asset'], figureIds: [16], receiptTxs: [],
  }), { code: 'failed-precondition' });
  assert.deepEqual(await context.repository.getMany(keys), before);
});

test('receipt claim reservations and completion retry conflicts and update singular and plural mirrors', async (t) => {
  let conflicts = 1;
  let commitAttempts = 0;
  const fixture = setup({ observeCall: (call) => {
    if (call.method === 'batch' && call.statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) {
      commitAttempts += 1;
      if (conflicts > 0) {
        conflicts -= 1;
        throw new Error('commerce transaction conflict');
      }
    }
  } }, {}, { stripeReceiptClaimsByBoxId: {
    box_16: { namespace: 'stripe_receipt_v1', code: CODE, boxId: 16, status: 'unclaimed' },
  } });
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail('Expected pending claim');
  assert.equal(commitAttempts, 2);
  const orderKey = commerceKeys.deliveryOrder(DROP, '7');
  const processingOrder = await fixture.context.repository.get(orderKey);
  assert.ok(processingOrder);
  const processingPlural = processingOrder.data.stripeReceiptClaimsByBoxId as Record<string, Record<string, unknown>>;
  const processingSingular = processingOrder.data.stripeReceiptClaim as Record<string, unknown>;
  assert.equal(processingSingular.status, 'processing');
  assert.equal(processingSingular.recipient, RECIPIENT);
  assert.equal(processingSingular.processingLeaseExpiresAt, undefined);
  assert.deepEqual(processingPlural.box_16, processingSingular);
  conflicts = 1;
  await completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, {
    processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: ['signature'],
  });
  assert.equal(commitAttempts, 4);
  const completedOrder = await fixture.context.repository.get(orderKey);
  assert.ok(completedOrder);
  const completedPlural = completedOrder.data.stripeReceiptClaimsByBoxId as Record<string, Record<string, unknown>>;
  const completedSingular = completedOrder.data.stripeReceiptClaim as Record<string, unknown>;
  assert.equal(completedSingular.status, 'claimed');
  assert.deepEqual(completedSingular.receiptTxs, ['signature']);
  assert.deepEqual(completedPlural.box_16, completedSingular);
});

test('concurrent different recipients cannot reserve separate receipt operations', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const results = await Promise.allSettled([
    reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW),
    reserveReceiptClaimWorkflow(fixture.context, CODE, '22222222222222222222222222222222', NOW),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
});

test('receipt claim reservations and journals reconcile lost commit acknowledgements', async (t) => {
  let loseNextCommit = false;
  const fixture = setup({ observeBatchAfterCommit: ({ statements }) => {
    if (loseNextCommit && statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) {
      loseNextCommit = false;
      throw new TypeError('commit acknowledgement lost');
    }
  } });
  t.after(() => fixture.database.close());
  loseNextCommit = true;
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  assert.equal(reserved.status, 'pending');
  if (reserved.status !== 'pending') return;
  loseNextCommit = true;
  await persistReceiptClaimWorkflowSubmission(fixture.context, reserved.snapshot, submission());
  const saved = await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId);
  assert.equal(saved?.operation.submission?.signature, 'signature-one');
});

test('receipt claim journal fences replaced generations and preserves settled evidence', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  await persistReceiptClaimWorkflowSubmission(fixture.context, reserved.snapshot, submission());
  let current = await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId);
  assert.ok(current);
  await assert.rejects(persistReceiptClaimWorkflowSubmission(fixture.context, current, submission('signature-two')), /still resolving/);
  await settleReceiptClaimWorkflowSubmission(fixture.context, current, 'not_landed');
  current = await loadReceiptClaimWorkflow(fixture.context, current.operation.operationId);
  assert.ok(current);
  await persistReceiptClaimWorkflowSubmission(fixture.context, current, submission('signature-two'));
  current = await loadReceiptClaimWorkflow(fixture.context, current.operation.operationId);
  assert.ok(current);
  assert.equal(current.operation.submissionHistory[0].signature, 'signature-one');
  assert.equal(current.operation.submissionHistory[0].status, 'not_landed');
  const next = await advanceReceiptClaimWorkflowGeneration(fixture.context, current, NOW + 1);
  assert.equal(next?.operation.generation, 2);
  await assert.rejects(persistReceiptClaimWorkflowSubmission(fixture.context, current, submission('stale')), /execution changed/);
  await assert.rejects(completeReceiptClaimWorkflow(fixture.context, current, {
    processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: [],
  }), /execution changed/);
});

test('journal deadline races remain retryable without persisting an expired transaction', async (t) => {
  for (const expiresDuring of ['preparation', 'persistence'] as const) {
    const fixture = setup();
    t.after(() => fixture.database.close());
    const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
    if (reserved.status !== 'pending') return assert.fail();
    const deadline = reserved.snapshot.operation.deadlineAtMs;
    const candidate = { ...submission(), preparedAtMs: expiresDuring === 'preparation' ? deadline : deadline - 1 };
    const context = { ...fixture.context, nowMs: expiresDuring === 'persistence' ? deadline : NOW };
    const error = await persistReceiptClaimWorkflowSubmission(context, reserved.snapshot, candidate).then(() => assert.fail('Expected deadline failure'), (error: unknown) => error);
    const failure = receiptClaimWorkflowFailure(error);
    assert.equal(failure.code, 'deadline-exceeded');
    assert.equal(failure.retryable, true);
    await failReceiptClaimWorkflow(context, reserved.snapshot, failure, true);
    const failed = await loadReceiptClaimWorkflow(context, reserved.snapshot.operation.operationId);
    assert.ok(failed);
    assert.equal(failed.operation.submission, undefined);
    assert.equal(await advanceReceiptClaimWorkflowGeneration(context, failed, deadline, {
      resetRetryWindow: true, requestId: failed.operation.requestId,
    }), null);
    const resumed = await advanceReceiptClaimWorkflowGeneration(context, failed, deadline, {
      resetRetryWindow: true, requestId: crypto.randomUUID(),
    });
    assert.equal(resumed?.operation.generation, 2);
    assert.equal(resumed?.operation.phase, 'pending');
  }
});

test('a conflicting legacy pack submission leaves the journal readable and retryable', async (t) => {
  const fixture = setup({}, {}, { irlClaims: [{ boxId: 16, boxAssetId: 'asset' }] });
  t.after(() => fixture.database.close());
  const { context } = fixture;
  const reserved = await reserveReceiptClaimWorkflow(context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const { snapshot } = reserved;
  const wrong = submission();
  wrong.target.receiptAssetId = 'other-asset';
  await assert.rejects(persistReceiptClaimWorkflowSubmission(context, snapshot, wrong), { code: 'failed-precondition' });
  assert.deepEqual(await loadReceiptClaimWorkflow(context, snapshot.operation.operationId), snapshot);
  await persistReceiptClaimWorkflowSubmission(context, snapshot, submission());
  assert.deepEqual((await loadReceiptClaimWorkflow(context, snapshot.operation.operationId))?.operation.submission, submission());
});

test('journal target mismatches retain a nonretryable failure', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const candidate = submission();
  candidate.target.dropId = 'another-drop';
  const error = await persistReceiptClaimWorkflowSubmission(fixture.context, reserved.snapshot, candidate).then(() => assert.fail('Expected target failure'), (error: unknown) => error);
  assert.deepEqual(receiptClaimWorkflowFailure(error), {
    code: 'failed-precondition', message: 'Receipt claim submission is outside its operation.', retryable: false,
  });
  assert.equal((await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId))?.operation.submission, undefined);
});

test('receipt claim completion atomically stores its durable result and order mirror', async (t) => {
  let loseNextCommit = false;
  const fixture = setup({ observeBatchAfterCommit: ({ statements }) => {
    if (loseNextCommit && statements.some(({ sql }) => sql.includes('INSERT INTO commerce_commit_guards'))) {
      loseNextCommit = false;
      throw new TypeError('completion acknowledgement lost');
    }
  } });
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const result: StripeReceiptClaimResult = { processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: ['signature'] };
  loseNextCommit = true;
  await completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, result);
  await completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, result);
  const complete = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  assert.deepEqual(complete, { status: 'complete', result });
  const order = await fixture.context.repository.get(commerceKeys.deliveryOrder(DROP, '7'));
  assert.equal((order?.data.stripeReceiptClaim as Record<string, unknown>).status, 'claimed');
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW + 1_000_000), []);
});

test('receipt claim completion keeps claim and order timestamps aligned', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail('Expected pending claim');
  const orderKey = commerceKeys.deliveryOrder(DROP, '7');
  await fixture.context.repository.run(NOW + 10_000, (unit) => unit.update(orderKey, { updatedAt: NOW + 10_000 }));
  const previousOrder = await fixture.context.repository.get(orderKey);
  await completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, {
    processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: ['signature'],
  });
  const claim = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
  const order = await fixture.context.repository.get(orderKey);
  assert.ok(claim && order && previousOrder);
  assert.equal(claim.updateTime, order.updateTime);
  assert.ok(order.updateTime > previousOrder.updateTime);
  assert.equal(claim.data.claimedAt, (order.data.stripeReceiptClaim as Record<string, unknown>).claimedAt);
});

test('receipt claim completion rejects missing orders without changing the claim or Workflow', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail('Expected pending claim');
  await fixture.context.repository.run(NOW, (unit) => unit.delete(commerceKeys.deliveryOrder(DROP, '7')));
  const before = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
  await assert.rejects(completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, {
    processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: ['signature'],
  }), { name: 'CommerceWriteConflict', code: 'failed-precondition' });
  assert.deepEqual(await fixture.context.repository.get(commerceKeys.claimCode(CODE)), before);
  assert.deepEqual(await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId), reserved.snapshot);
});

test('completed receipt claim results remain readable while commerce is paused', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const result: StripeReceiptClaimResult = { processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: [] };
  await completeReceiptClaimWorkflow(fixture.context, reserved.snapshot, result);
  seedCommerceDocument(fixture, { key: commerceKeys.claimCode('ABCDEF-0000000001'), data: {
    receiptClaimWorkflowV1: { phase: 'pending', operationId: 'src-v1-123e4567-e89b-42d3-a456-426614174000', nextAttemptAtMs: NOW },
  } });
  const [due] = await queryDueReceiptClaimWorkflows(fixture.db, NOW);
  assert.ok(due);
  fixture.database.exec(`INSERT INTO commerce_authority_control_lease (
      singleton, lease_token, acquired_at_ms, expires_at_ms
    ) VALUES (1, '00000000-0000-4000-8000-000000000717',
      CAST(strftime('%s', 'now') AS INTEGER) * 1000, CAST(strftime('%s', 'now') AS INTEGER) * 1000 + 60000);
    UPDATE commerce_authority_control SET authority_state = 'paused', revision = revision + 1,
      paused_at_ms = NULL, updated_at_ms = CAST(strftime('%s', 'now') AS INTEGER) * 1000 WHERE singleton = 1;
    DELETE FROM commerce_authority_control_lease WHERE singleton = 1`);
  const stored = await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId);
  assert.equal(stored?.operation.phase, 'complete');
  assert.deepEqual(stored?.operation.result, result);
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW), []);
  assert.deepEqual(await queryDueReceiptClaimWorkflows(fixture.db, NOW, 8, due), []);
});

test('uncertain receipt claim failures remain locked and retries require a new request token', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  await persistReceiptClaimWorkflowSubmission(fixture.context, reserved.snapshot, submission());
  await failReceiptClaimWorkflow(fixture.context, reserved.snapshot, { code: 'unavailable', message: 'Retry later.', retryable: true }, false);
  const current = await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId);
  assert.equal(current?.operation.phase, 'manual_review');
  assert.ok(current);
  assert.equal(await advanceReceiptClaimWorkflowGeneration(fixture.context, current, NOW + 1_000_000,
    { resetRetryWindow: true, requestId: current.operation.requestId }), null);
  const restarted = await advanceReceiptClaimWorkflowGeneration(fixture.context, current, NOW + 1_000_000,
    { resetRetryWindow: true, requestId: crypto.randomUUID() });
  assert.equal(restarted?.operation.generation, 2);
  assert.equal(restarted?.operation.submission?.signature, 'signature-one');
  await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, 'another-recipient', NOW + 1_000_000), /original receiver/);
});

test('a joined request replay cannot restart a failed receipt operation', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const originalId = crypto.randomUUID();
  const joinedId = crypto.randomUUID();
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW, { requestId: originalId });
  if (reserved.status !== 'pending') return assert.fail();
  await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW, { requestId: joinedId });
  await failReceiptClaimWorkflow(fixture.context, reserved.snapshot, { code: 'unavailable', message: 'Retry later.', retryable: true }, false);
  const failed = await loadReceiptClaimWorkflow(fixture.context, reserved.snapshot.operation.operationId);
  assert.ok(failed);
  assert.deepEqual(failed.operation.requestIds, [originalId, joinedId]);
  assert.equal(await advanceReceiptClaimWorkflowGeneration(fixture.context, failed, NOW,
    { resetRetryWindow: true, requestId: joinedId }), null);
  const fresh = crypto.randomUUID();
  const resumed = await advanceReceiptClaimWorkflowGeneration(fixture.context, failed, NOW,
    { resetRetryWindow: true, requestId: fresh });
  assert.deepEqual(resumed?.operation.requestIds, [originalId, joinedId, fresh]);
});

test('claim dispatch leases expire without releasing durable recipient ownership', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const args = { operationId: reserved.snapshot.operation.operationId, generation: 1, nowMs: NOW };
  assert.ok(await claimReceiptClaimWorkflowDispatch(fixture.context, args));
  assert.equal(await claimReceiptClaimWorkflowDispatch(fixture.context, args), null);
  assert.ok(await claimReceiptClaimWorkflowDispatch(fixture.context, { ...args, nowMs: NOW + 30_000 }));
  await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, 'another-recipient', NOW + 1_000_000), /original receiver/);
});

test('legacy claim adoption waits for old handlers and retains recipient restrictions', async (t) => {
  const fixture = setup({}, { status: 'processing', recipient: RECIPIENT,
    processingStartedAt: NOW - 100_000, processingLeaseExpiresAt: NOW - 10_000 });
  t.after(() => fixture.database.close());
  await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW), /previous receipt claim request/);
  await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, 'another-recipient', NOW + 180_000), /locked/);
  const adopted = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW + 180_000);
  assert.equal(adopted.status, 'pending');
  if (adopted.status !== 'pending') return assert.fail('Expected adopted claim');
  assert.equal(adopted.snapshot.started.resumingPreviousProcessingClaim, true);
  const claim = await fixture.context.repository.get(commerceKeys.claimCode(CODE));
  assert.equal(claim?.data.processingLeaseExpiresAt, undefined);
  assert.equal(claim?.data.processingAttemptId, adopted.snapshot.started.attemptId);
});

test('direct legacy processing without a journal keeps its original recipient and rejects missing identity', async (t) => {
  for (const recipient of [RECIPIENT, '', 'invalid']) {
    const fixture = setup({}, { status: 'processing', recipient, receiptKind: 'figure', receiptAssetId: RECIPIENT,
      figureId: 16, processingStartedAt: NOW - 300_000, processingLeaseExpiresAt: NOW - 100_000 });
    t.after(() => fixture.database.close());
    await assert.rejects(reserveReceiptClaimWorkflow(fixture.context, CODE, '22222222222222222222222222222222', NOW),
      recipient === RECIPIENT ? /locked/ : /receiver is invalid/);
  }
});

test('different claims in one order retain independent recipients and completion mirrors', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const otherCode = 'ABCDEF-0987654321';
  seedCommerceDocument(fixture, { key: commerceKeys.claimCode(otherCode), data: {
    namespace: 'stripe_receipt_v1', code: otherCode, dropId: DROP, deliveryId: 7, boxId: 17, status: 'unclaimed',
  } });
  await fixture.context.repository.run(NOW, async (unit) => unit.update(commerceKeys.deliveryOrder(DROP, '7'), {
    stripeReceiptClaimsByBoxId: {
      box_16: { namespace: 'stripe_receipt_v1', code: CODE, boxId: 16, status: 'unclaimed' },
      box_17: { namespace: 'stripe_receipt_v1', code: otherCode, boxId: 17, status: 'unclaimed' },
    },
  }));
  const starts = await Promise.all([
    reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW),
    reserveReceiptClaimWorkflow(fixture.context, otherCode, 'other-recipient', NOW),
  ]);
  await Promise.all(starts.map((entry) => {
    if (entry.status !== 'pending') return assert.fail();
    return completeReceiptClaimWorkflow(fixture.context, entry.snapshot, {
      processed: true, dropId: DROP, deliveryId: 7, receiptKind: 'box', receiptsTransferred: 1, receiptTxs: [],
    });
  }));
  const order = await fixture.context.repository.get(commerceKeys.deliveryOrder(DROP, '7'));
  const claims = order?.data.stripeReceiptClaimsByBoxId as Record<string, { recipient: string; status: string }>;
  assert.equal(claims.box_16.recipient, RECIPIENT);
  assert.equal(claims.box_17.recipient, 'other-recipient');
  assert.equal(claims.box_16.status, 'claimed');
  assert.equal(claims.box_17.status, 'claimed');
});

test('stored Workflow validation rejects malformed recovery state', async (t) => {
  const fixture = setup();
  t.after(() => fixture.database.close());
  const reserved = await reserveReceiptClaimWorkflow(fixture.context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  assert.throws(() => parseReceiptClaimWorkflowState({ ...reserved.snapshot.operation, claim: { ...reserved.snapshot.started, receiptTxs: [1] } }), /invalid/);
  assert.throws(() => parseReceiptClaimWorkflowState({ ...reserved.snapshot.operation, error: { code: 'internal', message: 'oops', retryable: 'yes' } }), /invalid/);
});

for (const source of ['scheduled', 'workflow claim', 'workflow order']) {
  test(`${source} recovery removes an inconsistent receipt assignment from the due queue`, async (t) => {
    t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'log', () => {});
    const { context, db, database } = setup({}, pack, { irlClaims: [pack] });
    t.after(() => database.close());
    const reserved = await reserveReceiptClaimWorkflow(context, CODE, RECIPIENT, NOW);
    if (reserved.status !== 'pending') return assert.fail();
    const { operationId, generation } = reserved.snapshot.operation;
    const leased = await claimReceiptClaimWorkflowDispatch(context, { operationId, generation, nowMs: NOW });
    assert.ok(leased?.operation.dispatchLeaseUntilMs);
    const now = leased.operation.dispatchLeaseUntilMs;
    const orderKey = commerceKeys.deliveryOrder(DROP, '7');
    const changed = { ...pack, dudeIds: [46, 47, 49] };
    await context.repository.run(now, (unit) => source === 'workflow order'
      ? unit.update(orderKey, { irlClaims: [changed] })
      : unit.update(commerceKeys.claimCode(CODE), changed));
    const order = await context.repository.get(orderKey);
    assert.equal((await queryDueReceiptClaimWorkflows(db, now)).length, 1);
    const env = { COMMERCE_DB: db } as Env;
    if (source === 'scheduled') {
      const result = await reconcileReceiptClaimWorkflows(env, context.signal, {
        nowMs: () => now, ensure: async () => assert.fail('Invalid claims must not dispatch'),
      });
      assert.equal(result.failed, 1);
      assert.equal(result.hasMore, false);
    } else {
      const { runStripeReceiptClaimWorkflow } = await loadCloudflareWorkersModule(() => import('../src/stripeReceiptClaimWorkflow.ts'));
      const steps = {
        do: async (_name: string, _config: unknown, run: (ctx: { attempt: number }) => Promise<unknown>) => run({ attempt: 1 }),
        sleep: async () => assert.fail('Invalid claims must not continue'),
      } as unknown as Pick<WorkflowStep, 'do' | 'sleep'>;
      const result = await runStripeReceiptClaimWorkflow(env, {
        instanceId: leased.started.attemptId, timestamp: new Date(now), workflowName: 'receipt',
        payload: { version: 1, operationId, generation },
      }, steps, {
        nowMs: () => now,
        reconcile: async () => ({ status: 'complete', result: packResult }),
        broadcast: async () => assert.fail('Invalid claims must not broadcast'),
      });
      assert.equal(result.status, 'failed');
    }
    const current = await loadReceiptClaimWorkflow(context, operationId);
    assert.deepEqual(current?.operation, {
      ...leased.operation, phase: 'manual_review', nextAttemptAtMs: null, dispatchLeaseUntilMs: null,
      error: { code: 'failed-precondition', message: 'Receipt claim target is inconsistent.', retryable: false },
    });
    assert.deepEqual(await queryDueReceiptClaimWorkflows(db, now + 1_000_000), []);
    assert.deepEqual(await context.repository.get(orderKey), order);
  });
}

test('recovery rechecks the assignment, generation and phase after a stale receipt lookup', async (t) => {
  for (const winner of ['repair', 'advance', 'complete']) {
    const { context, database } = setup({}, pack, { irlClaims: [pack] });
    t.after(() => database.close());
    const reserved = await reserveReceiptClaimWorkflow(context, CODE, RECIPIENT, NOW);
    if (reserved.status !== 'pending') return assert.fail();
    const { operationId, generation } = reserved.snapshot.operation;
    const key = commerceKeys.claimCode(CODE);
    const original = await context.repository.get(key);
    assert.ok(original);
    if (winner === 'advance') {
      await advanceReceiptClaimWorkflowGeneration(context, reserved.snapshot, NOW);
      await context.repository.run(NOW, (unit) => unit.update(key, { dudeIds: [46, 47, 49] }));
      assert.equal(await recoverReceiptClaimWorkflow(context, operationId, generation), null);
    } else if (winner === 'complete') {
      await completeReceiptClaimWorkflow(context, reserved.snapshot, packResult);
    }
    const before = await context.repository.get(key);
    t.mock.method(context.repository, 'getReceiptClaimWorkflowOperation', async () => ({
      ...original, data: { ...original.data, dudeIds: [46, 47, 49] },
    }));
    const recovered = await recoverReceiptClaimWorkflow(context, operationId);
    assert.equal(recovered?.operation.phase, winner === 'advance' ? undefined : winner === 'complete' ? 'complete' : 'pending');
    assert.deepEqual(await context.repository.get(key), before);
  }
});

test('receipt recovery preserves identity failures even when an assignment changed', async (t) => {
  const { context, database } = setup({}, pack, { irlClaims: [pack] });
  t.after(() => database.close());
  const reserved = await reserveReceiptClaimWorkflow(context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const { operationId, generation } = reserved.snapshot.operation;
  const key = commerceKeys.claimCode(CODE);
  await context.repository.run(NOW, (unit) => unit.update(key, { processingAttemptId: 'other', dudeIds: [46, 47, 49] }));
  const before = await context.repository.get(key);
  await assert.rejects(recoverReceiptClaimWorkflow(context, operationId), /identity is inconsistent/);
  await assert.rejects(recoverReceiptClaimWorkflow(context, operationId, generation), /identity is inconsistent/);
  assert.deepEqual(await context.repository.get(key), before);
});

test('manual review write failures leave the inconsistent claim due for recovery', async (t) => {
  const { context, db, database } = setup({}, pack, { irlClaims: [pack] });
  t.after(() => database.close());
  const reserved = await reserveReceiptClaimWorkflow(context, CODE, RECIPIENT, NOW);
  if (reserved.status !== 'pending') return assert.fail();
  const { operationId } = reserved.snapshot.operation;
  const key = commerceKeys.claimCode(CODE);
  await context.repository.run(NOW, (unit) => unit.update(key, { dudeIds: [46, 47, 49] }));
  const before = await context.repository.get(key);
  const failure = new Error('D1 unavailable');
  t.mock.method(context.repository, 'run', async () => { throw failure; }, { times: 1 });
  await assert.rejects(recoverReceiptClaimWorkflow(context, operationId), (error) => error === failure);
  assert.deepEqual(await context.repository.get(key), before);
  assert.equal((await queryDueReceiptClaimWorkflows(db, NOW))[0].operationId, operationId);
  assert.equal((await recoverReceiptClaimWorkflow(context, operationId))?.operation.phase, 'manual_review');
  assert.deepEqual(await queryDueReceiptClaimWorkflows(db, NOW), []);
});
