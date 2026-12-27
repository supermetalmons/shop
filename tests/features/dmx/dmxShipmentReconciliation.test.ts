import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import type { DeliveryOrderSummary } from '../../../shared/contracts.ts';
import { DMX_STRIPE_DROP_ID } from '../../../shared/ethereum/dmxStripe.ts';
import type { DmxStripeOrderSummary } from '../../../shared/ethereum/dmxStripeOrders.ts';
import { reconcileDmxShipments } from '../../../src/ethereum/dmxShipmentReconciliation.ts';

const sessionId = 'cs_test_reconcile';
const shipment: DeliveryOrderSummary = {
  dropId: DMX_STRIPE_DROP_ID, deliveryId: 1, stripeCheckoutSessionId: sessionId,
  status: 'ready_to_ship', items: [{ kind: 'dude', refId: 7 }, { kind: 'dude', refId: 8 }],
};
const confirmed: DmxStripeOrderSummary = { sessionId, quantity: 2, state: 'ready_to_ship', delivery: shipment };
const baseline = {
  dropId: DMX_STRIPE_DROP_ID, orders: [], shipments: [shipment],
  checkedSessions: [sessionId], checkedAt: 10, historyUpdatedAt: 10,
  markersBySession: new Map([[sessionId, { quantity: 2 }]]), rejectedHistory: new Set<string>(),
} as const;

test('conflicting shipments are withheld until checkout confirms the delivery', () => {
  const other = { ...shipment, deliveryId: 2, items: [...shipment.items].reverse() };
  const shipments = [shipment, other];
  const conflict = reconcileDmxShipments({ ...baseline, shipments,
    orders: [{ sessionId, quantity: 2, state: 'allocating', provisionalCardIds: [8, 7] }] });
  assert.deepEqual(conflict.deliveries, []);
  assert.deepEqual(conflict.ambiguous, new Set([sessionId]));
  const fingerprint = createHash('sha256').update(JSON.stringify([sessionId, [7, 8]])).digest('hex');
  assert.deepEqual(conflict.rejected, new Set([fingerprint]));
  assert.equal(baseline.rejectedHistory.size, 0);

  const cached = reconcileDmxShipments({ ...baseline, orders: [confirmed], rejectedHistory: conflict.rejected });
  assert.deepEqual(cached.deliveries, []);
  assert.equal(cached.rejected, conflict.rejected);
  const fresh = reconcileDmxShipments({ ...baseline, orders: [confirmed], freshOrders: [confirmed], rejectedHistory: conflict.rejected });
  assert.deepEqual(fresh.deliveries, [shipment]);
  assert.equal(fresh.rejected.size, 0);
  assert.equal(conflict.rejected.size, 1);
});

test('newer history updates fulfillment without replacing confirmed cards', () => {
  const update = { ...shipment, fulfillmentUpdatedAt: 12, fulfillmentTrackingCode: 'TRACK', items: [...shipment.items].reverse() };
  const input = { ...baseline, orders: [confirmed], shipments: [update] };
  const result = reconcileDmxShipments(input);
  assert.deepEqual(result.deliveries, [{ ...update, items: shipment.items }]);
  const repeated = reconcileDmxShipments({ ...input, freshOrders: [confirmed], rejectedHistory: result.rejected });
  assert.equal(repeated.rejected, result.rejected);
});

test('only newer history can supersede an unpaid lookup outside the active return', () => {
  const pending: DmxStripeOrderSummary = { sessionId, quantity: 2, state: 'awaiting_payment' };
  const input = { ...baseline, orders: [pending] };
  assert.deepEqual(reconcileDmxShipments(input).deliveries, []);
  assert.deepEqual(reconcileDmxShipments({ ...input, historyUpdatedAt: 11 }).deliveries, [shipment]);
  assert.deepEqual(reconcileDmxShipments({ ...input, historyUpdatedAt: 11, revealSession: sessionId }).deliveries, []);
  assert.deepEqual(reconcileDmxShipments({ ...baseline, omittedSession: sessionId }).deliveries, []);
});
