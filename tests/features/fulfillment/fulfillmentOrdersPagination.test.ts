import assert from 'node:assert/strict';
import test from 'node:test';
import { createFulfillmentApiClient } from '../../../src/api/fulfillment.ts';
import type { FulfillmentOrdersCursor } from '../../../shared/contracts.ts';

const dropId = 'card_nft_2';
const cursor = { id: '9', processedAt: { seconds: 100, nanos: 123 } };

function page(nextCursor: unknown, previous?: FulfillmentOrdersCursor) {
  const api = createFulfillmentApiClient(async () => ({ orders: [], nextCursor }));
  return api.listFulfillmentOrders({ dropId, cursor: previous });
}

test('order pages reject cursors the Worker cannot accept on the next request', async () => {
  for (const invalid of [
    {}, [], 'cursor', { ...cursor, extra: true },
    ...['', 'x'.repeat(129), 1, null].map(id => ({ ...cursor, id })),
    ...[null, {}, [], { ...cursor.processedAt, extra: true },
      ...[-1, 0.5, Number.MAX_SAFE_INTEGER + 1, '1'].map(seconds => ({ seconds, nanos: 0 })),
      ...[-1, 1.5, 1_000_000_000, '0'].map(nanos => ({ seconds: 1, nanos })),
    ].map(processedAt => ({ ...cursor, processedAt })),
  ]) {
    await assert.rejects(page(invalid), /Invalid fulfillment orders response/);
  }
});

test('orders advance by descending seconds, nanoseconds and document ID, including filtered pages', async () => {
  for (const invalid of [
    structuredClone(cursor),
    { id: '99', processedAt: cursor.processedAt },
    { id: '1', processedAt: { seconds: 100, nanos: 124 } },
    { id: '1', processedAt: { seconds: 101, nanos: 0 } },
  ]) {
    await assert.rejects(page(invalid, cursor), /Invalid fulfillment orders response/);
  }
  for (const valid of [
    { id: '10', processedAt: cursor.processedAt },
    { id: '99', processedAt: { seconds: 100, nanos: 122 } },
    { id: 'x'.repeat(128), processedAt: { seconds: 99, nanos: 999_999_999 } },
    { id: '1', processedAt: { seconds: 0, nanos: 0 } },
    null, undefined,
  ]) {
    assert.deepEqual((await page(valid, cursor)).nextCursor, valid);
  }
});

test('complete order reads require explicit completion and advance through undated orders by ID', async () => {
  const undated = { id: '8', processedAt: null };
  const read = (nextCursor: unknown, previous?: FulfillmentOrdersCursor) =>
    createFulfillmentApiClient(async (_route, body) => {
      assert.deepEqual(body, { dropId, limit: 20, cursor: previous, includeUndated: true });
      return { orders: [], nextCursor };
    }).listFulfillmentOrders({ dropId, cursor: previous, includeUndated: true, limit: 20 });

  assert.deepEqual((await read(undated)).nextCursor, undated);
  assert.deepEqual((await read(undated, cursor)).nextCursor, undated);
  assert.deepEqual((await read({ ...undated, id: '10' }, undated)).nextCursor, { ...undated, id: '10' });
  assert.equal((await read(null, undated)).nextCursor, null);
  for (const invalid of [undefined, cursor, undated, { ...undated, id: '9' }]) {
    await assert.rejects(read(invalid, undated), /Invalid fulfillment orders response/);
  }
});

test('merged pages require a selected drop and advance by full document path when timestamps tie', async () => {
  const dropIds = [dropId, 'little_swag_boxes'];
  const first = { ...cursor, dropId: dropIds[1], id: '1' };
  const second = { ...cursor, dropId };
  const read = (nextCursor: unknown, previous?: FulfillmentOrdersCursor) =>
    createFulfillmentApiClient(async (_route, body) => {
      assert.deepEqual(body, { dropIds, limit: 10, cursor: previous, includeUndated: true, visibility: 'all' });
      return { orders: [], nextCursor };
    }).listFulfillmentOrders({ dropIds, cursor: previous, limit: 10, includeUndated: true, visibility: 'all' });

  for (const processedAt of [cursor.processedAt, null]) {
    const before = { ...first, processedAt };
    const after = { ...second, processedAt };
    assert.deepEqual((await read(after, before)).nextCursor, after);
    for (const invalid of [
      before, after, { ...cursor, processedAt }, { ...after, dropId: 'outside' },
      { ...after, id: 'a/b' }, { ...after, extra: true },
    ]) await assert.rejects(read(invalid, after), /Invalid fulfillment orders response/);
  }
  await assert.rejects(page(first), /Invalid fulfillment orders response/);
});
