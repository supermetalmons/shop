import assert from 'node:assert/strict';
import test from 'node:test';
import { createFulfillmentApiClient } from '../../../src/api/fulfillment.ts';
import { manualReviewDocumentCursor } from '../../../shared/fulfillmentManualReviewPagination.ts';

const DROP = 'card_nft_2';
const cursor = manualReviewDocumentCursor(DROP, {
  key: { documentId: 'cs_test', path: `drops/${DROP}/stripeCheckouts/cs_test` },
  data: { failedAt: 123 },
});

test('a count must match the entire requested selection and contain only a nonnegative integer', async () => {
  const dropIds = [DROP, 'other'];
  const { signal } = new AbortController();
  const client = createFulfillmentApiClient(async ({ path }, body, _, options) => {
    assert.equal(path, '/fulfillment/manual-review-count');
    assert.deepEqual(body, { dropIds });
    assert.equal(options?.signal, signal);
    return { dropIds, count: 31 };
  });
  assert.deepEqual(await client.getFulfillmentManualReviewCount(dropIds, signal), { dropIds, count: 31 });
  for (const invalid of [
    ...[undefined, -1, '1', 1.5, Number.MAX_SAFE_INTEGER + 1].map(count => ({ dropIds, count })),
    { dropIds: [DROP], count: 1 }, { dropIds: [DROP, 'wrong'], count: 1 }, { dropIds, count: 1, checkouts: [] },
  ]) {
    const api = createFulfillmentApiClient(async () => invalid);
    await assert.rejects(api.getFulfillmentManualReviewCount(dropIds), /Invalid fulfillment manual-review count/);
  }
});

test('multi-drop review pages require a selected drop and a strictly advancing cursor', async () => {
  const dropIds = [DROP, 'other'];
  const { signal } = new AbortController();
  const next = manualReviewDocumentCursor('other', {
    key: { documentId: 'cs_test', path: 'drops/other/stripeCheckouts/cs_test' }, data: { failedAt: 123 },
  });
  const api = createFulfillmentApiClient(async (_route, body, _, options) => {
    assert.deepEqual(body, { dropIds, limit: 1, cursor });
    assert.equal(options?.signal, signal);
    return { checkouts: [], nextCursor: next };
  });
  assert.deepEqual(await api.listFulfillmentManualReviewCheckouts({ dropIds, cursor, limit: 1 }, signal), { checkouts: [], nextCursor: next });
  for (const nextCursor of [cursor, { ...next, sortAtMs: 124 }, { ...next, dropId: 'unrelated' }, { ...next, documentPath: cursor.documentPath }]) {
    const wrong = createFulfillmentApiClient(async () => ({ checkouts: [], nextCursor }));
    await assert.rejects(wrong.listFulfillmentManualReviewCheckouts({ dropIds, cursor: next }), /Invalid fulfillment manual-review response/);
  }
});

test('manual-review client enforces descending UTF-8 order across filtered Unicode sessions', async () => {
  const earlier = { ...cursor, sessionId: 'cs_\u{1F600}' };
  const later = { ...cursor, sessionId: 'cs_\uE000' };
  const dropIds = [DROP, 'other'];
  const api = createFulfillmentApiClient(async () => ({ checkouts: [], nextCursor: later }));
  const page = await api.listFulfillmentManualReviewCheckouts({ dropIds, cursor: earlier });
  assert.deepEqual(page.nextCursor, later);
  const backwards = createFulfillmentApiClient(async () => ({ checkouts: [], nextCursor: earlier }));
  await assert.rejects(backwards.listFulfillmentManualReviewCheckouts({ dropIds, cursor: later }), /Invalid fulfillment manual-review response/);
});

test('manual-review client serializes pagination and validates its next cursor', async () => {
  const api = createFulfillmentApiClient(async ({ path }, body) => {
    assert.equal(path, '/fulfillment/manual-review-checkouts');
    assert.deepEqual(body, { dropId: DROP, limit: 25, cursor: null });
    return { checkouts: [], nextCursor: cursor };
  });
  assert.deepEqual(await api.listFulfillmentManualReviewCheckouts({ dropId: DROP, limit: 25, cursor: null }), {
    checkouts: [], nextCursor: cursor,
  });
});

test('manual-review client rejects malformed, cross-drop, or non-advancing cursors', async () => {
  for (const nextCursor of [undefined, {}, { ...cursor, dropId: 'other' }, { ...cursor, version: 2 }, { ...cursor, sortAtMs: NaN }, cursor]) {
    const api = createFulfillmentApiClient(async () => ({ checkouts: [], nextCursor }));
    await assert.rejects(api.listFulfillmentManualReviewCheckouts({ dropId: DROP, cursor }), /Invalid fulfillment manual-review response/);
  }
  const api = createFulfillmentApiClient(async () => ({ checkouts: [], nextCursor: null }));
  assert.deepEqual(await api.listFulfillmentManualReviewCheckouts({ dropId: DROP, cursor }), { checkouts: [], nextCursor: null });
});
