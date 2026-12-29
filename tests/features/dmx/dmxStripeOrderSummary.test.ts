import assert from 'node:assert/strict';
import test from 'node:test';
import {dmxOrdersRoute} from '../../../shared/api/dmxOrders.ts';
import {parseDmxStripeOrders} from '../../../shared/ethereum/dmxStripeOrders.ts';

const order = {sessionId: 'cs_test_preview', quantity: 2, state: 'allocating', provisionalCardIds: [17, 23]};

test('DMX response contracts limit returned orders to the requested sessions and network', () => {
  const response = {orders: [order]};
  const request = {sessionIds: [order.sessionId, 'cs_test_other']};
  const {decode} = dmxOrdersRoute;
  assert.deepEqual(decode(response, request), response);
  assert.equal(decode(response, {sessionIds: ['cs_test_other']}), null);
  assert.throws(() => decode(response, {...request, chainId: 1}), /Invalid DMX order/);
  const live = {...order, sessionId: 'cs_live_preview'};
  assert.deepEqual(decode({orders: [live]}, {sessionIds: [live.sessionId], chainId: 1}), {orders: [live]});
});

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

test('the order decoder checks revisions against the actual assignment', () => {
  const revision = { checkout: 3, delivery: 0 };
  const preview = { ...order, assignment: 'provisional', revision };
  const disputed = { sessionId: order.sessionId, quantity: 2, state: 'allocating', assignment: 'disputed',
    revision: { checkout: 4, delivery: 2 } };
  for (const value of [preview, disputed]) assert.deepEqual(parseDmxStripeOrders({ orders: [value] }), [value]);
  for (const bad of [undefined, null, {}, { checkout: 0, delivery: 0 }, { checkout: 1.1, delivery: 0 },
    { checkout: 1, delivery: -1 }, { checkout: 1, delivery: 1 }, { checkout: Number.MAX_SAFE_INTEGER + 1, delivery: 0 }]) {
    assert.throws(() => parseDmxStripeOrders({ orders: [{ ...preview, revision: bad }] }), /revision/);
  }
  for (const assignment of [undefined, 'none', 'disputed', 'confirmed', 'unknown']) {
    assert.throws(() => parseDmxStripeOrders({ orders: [{ ...preview, assignment }] }), /revision/);
  }
});
