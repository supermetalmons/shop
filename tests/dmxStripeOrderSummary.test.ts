import assert from 'node:assert/strict';
import test from 'node:test';
import {parseDmxStripeOrders} from '../shared/ethereum/dmxStripeOrders.ts';

const order = {sessionId: 'cs_test_preview', quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]};

test('paid order previews are optional and copied independently of final shipment data', () => {
  assert.deepEqual(parseDmxStripeOrders({orders: [order]}), [order]);
  const parsed = parseDmxStripeOrders({orders: [order]})[0];
  assert.notEqual(parsed.provisionalCardIds, order.provisionalCardIds);
  assert.equal(parsed.delivery, undefined);
  const {provisionalCardIds: _, ...withoutPreview} = order;
  assert.deepEqual(parseDmxStripeOrders({orders: [withoutPreview]}), [withoutPreview]);
});

test('provisional assignments require matching quantity, distinct valid cards and paid pending state', () => {
  for (const provisionalCardIds of [null, [], [17], [17, 17], [0, 23], [778, 23], ['17', 23], [17.5, 23]]) {
    assert.throws(() => parseDmxStripeOrders({orders: [{...order, provisionalCardIds}]}), /provisional/);
  }
  for (const state of ['awaiting_payment', 'expired', 'unavailable', 'manual_review', 'ready_to_ship']) {
    assert.throws(() => parseDmxStripeOrders({orders: [{...order, state}]}), /provisional/);
  }
  assert.throws(() => parseDmxStripeOrders({orders: [{...order, delivery: {}}]}), /provisional/);
});
