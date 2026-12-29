import assert from 'node:assert/strict';
import test from 'node:test';
import type { DmxShipment } from '../../../shared/ethereum/dmxShipment.ts';
import { DMX_STRIPE_DROP_ID } from '../../../shared/ethereum/dmxStripe.ts';
import type { DmxStripeOrderSummary } from '../../../shared/ethereum/dmxStripeOrders.ts';
import { dmxOrderView, dmxHistoryRows, emptyBuyer, updateDmxOrders } from '../../../src/ethereum/dmxOrderView.ts';

const sessionId = 'cs_test_reconcile';
const shipment: DmxShipment = {
  dropId: DMX_STRIPE_DROP_ID, deliveryId: 1, stripeCheckoutSessionId: sessionId,
  status: 'ready_to_ship', items: [{ kind: 'dude', refId: 7 }, { kind: 'dude', refId: 8 }],
};
const confirmed: DmxStripeOrderSummary = {
  sessionId, quantity: 2, state: 'ready_to_ship', assignment: 'confirmed',
  revision: { checkout: 3, delivery: 2 }, delivery: shipment,
};
const provisional: DmxStripeOrderSummary = {
  sessionId, quantity: 2, state: 'allocating', assignment: 'provisional',
  revision: { checkout: 2, delivery: 0 }, provisionalCardIds: [17, 18],
};

const markers = new Map([[sessionId, { quantity: 2 }]]);
const dispute: DmxStripeOrderSummary = {
  sessionId, quantity: 2, state: 'allocating', assignment: 'disputed', revision: { checkout: 3, delivery: 0 },
};

function lookup(buyer: typeof emptyBuyer, order?: DmxStripeOrderSummary, before = buyer) {
  return updateDmxOrders(buyer, { source: 'checkout', before, ids: [sessionId], orders: order ? [order] : [] });
}

function history(buyer: typeof emptyBuyer, ...orders: DmxShipment[]) {
  return updateDmxOrders(buyer, { source: 'history', history: { orders, disputes: [] }, markers, complete: true });
}

function view(buyer: typeof emptyBuyer) {
  return dmxOrderView(buyer, markers, sessionId);
}

const listed = { ...shipment, orderRevision: confirmed.revision };
const noMarkers = new Map<string, { quantity?: number }>();

for (const saved of [markers, noMarkers]) for (const omitted of [false, true]) {
  const context = `${saved.size ? 'saved' : 'markerless'}, ${omitted ? 'retry' : 'initial'}`;
  const before = omitted ? lookup(emptyBuyer) : emptyBuyer;
  const show = (buyer: typeof emptyBuyer) => dmxOrderView(buyer, saved, sessionId, [provisional]);
  const list = (buyer: typeof emptyBuyer) => updateDmxOrders(buyer, {
    source: 'history', history: { orders: [listed], disputes: [] }, markers: saved, returnSession: sessionId,
    readVersions: new Map([[listed, before.version]]), complete: true,
  });

  test(`confirmed history beats an older preview in either response order (${context})`, () => {
    const pending = list(before);
    assert.deepEqual(show(pending).deliveries, saved.size && !omitted ? [listed] : []);
    for (const buyer of [lookup(pending, provisional, before), list(lookup(before, provisional))]) {
      const { orders, deliveries } = show(buyer);
      assert.equal(orders[0].assignment, 'confirmed');
      assert.equal(orders[0].provisionalCardIds, undefined);
      assert.deepEqual(deliveries, [listed]);
      assert.equal(orders[0].delivery, deliveries[0]);
    }
  });

  test(`a missing or mismatched lookup cannot authorize cards in either response order (${context})`, () => {
    for (const response of [undefined, { ...provisional, quantity: 3, provisionalCardIds: [17, 18, 19] }]) {
      for (const buyer of [lookup(list(before), response, before), list(lookup(before, response))]) {
        const { orders, deliveries, unresolved } = dmxOrderView(buyer, saved, sessionId, response ? [response] : []);
        assert.equal(unresolved, true);
        assert.deepEqual(deliveries, []);
        assert.equal(orders[0]?.provisionalCardIds, undefined);
        assert.equal(orders[0]?.delivery, undefined);
        assert.deepEqual(show(lookup(buyer, confirmed)).deliveries, [shipment]);
      }
    }
  });
}

test('a dispute wins in every ordering of a concurrent confirmation, dispute and older preview', () => {
  const before = lookup(emptyBuyer);
  const changes = [
    (buyer: typeof before) => lookup(buyer, provisional, before),
    (buyer: typeof before) => updateDmxOrders(buyer, { source: 'history', history: { orders: [listed], disputes: [] },
      markers, readVersions: new Map([[listed, before.version]]), complete: true }),
    (buyer: typeof before) => updateDmxOrders(buyer, { source: 'disputes', disputes: [{ sessionId, revision: dispute.revision! }],
      started: before.version }),
  ];
  for (const first of changes) for (const second of changes) {
    if (second === first) continue;
    const last = changes.find(change => change !== first && change !== second)!;
    const buyer = last(second(first(before)));
    const result = dmxOrderView(buyer, markers, sessionId, [provisional]);
    assert.deepEqual(result.orders, [dispute]);
    assert.deepEqual(result.deliveries, []);
    assert.deepEqual(view(lookup(buyer, confirmed)).deliveries, [shipment]);
  }
});

test('a newer checkout owns the whole assignment even if old tracking changed more recently', () => {
  const stale = { ...shipment, items: [...shipment.items].reverse(), fulfillmentTrackingCode: 'STALE',
    fulfillmentUpdatedAt: 999, orderRevision: { checkout: 2, delivery: 500 } };
  const buyer = lookup(history(emptyBuyer, stale), confirmed);
  assert.deepEqual(view(buyer).orders, [confirmed]);
  assert.deepEqual(view(buyer).deliveries, [shipment]);
  assert.deepEqual(view(lookup(buyer, provisional)), view(buyer));
});

test('tracking revisions replace complete rows and survive a stale lookup even after the page changes', () => {
  const latest = { ...shipment, fulfillmentTrackingCode: 'TRACK', orderRevision: { checkout: 3, delivery: 3 } };
  const buyer = history(lookup(emptyBuyer, provisional), latest);
  const { orders, deliveries } = view(buyer);
  assert.equal(orders[0].assignment, 'confirmed');
  assert.equal(orders[0].provisionalCardIds, undefined);
  assert.deepEqual(deliveries, [latest]);
  assert.deepEqual(view(lookup(history(buyer), confirmed)).orders, orders);
  assert.deepEqual(view(lookup(buyer)).orders, []);
  assert.deepEqual(view(lookup(buyer)).deliveries, []);
});

test('an unresolved delivery link suppresses cached history until checkout confirms the link again', () => {
  const cached = history(lookup(emptyBuyer, confirmed), shipment);
  for (const delivery of [0, 3]) {
    const disputed = { ...dispute, revision: { checkout: 3, delivery } };
    const blocked = lookup(cached, disputed);
    assert.deepEqual(view(blocked).orders, [disputed]);
    assert.deepEqual(view(blocked).deliveries, []);
    const corrected = { ...confirmed, revision: { checkout: 3, delivery: 4 } };
    assert.deepEqual(view(lookup(blocked, corrected)).orders, [corrected]);
  }
});

test('provider checks can revoke previews without advancing the stored document version', () => {
  const unavailable: DmxStripeOrderSummary = { sessionId, quantity: 2, state: 'unavailable',
    assignment: 'none', revision: provisional.revision };
  const buyer = lookup(lookup(emptyBuyer, provisional), unavailable);
  const { orders, deliveries } = dmxOrderView(buyer, markers, sessionId, [unavailable]);
  assert.equal(orders[0].state, 'allocating');
  assert.equal(orders[0].assignment, 'none');
  assert.equal(orders[0].provisionalCardIds, undefined);
  assert.deepEqual(deliveries, []);
  assert.deepEqual(dmxOrderView(lookup(buyer, provisional), markers, sessionId, [provisional]).orders, [provisional]);
});

test('a dispute during an omitted checkout retry blocks the delayed preview until confirmation', () => {
  const omitted = lookup(emptyBuyer);
  for (const delivery of [0, 1]) {
    const revision = { checkout: 3, delivery };
    const blocked = updateDmxOrders(omitted, {
      source: 'disputes', started: omitted.version, disputes: [{ sessionId, revision }],
    });
    const late = lookup(blocked, provisional, omitted);
    const result = dmxOrderView(late, markers, sessionId, [provisional]);
    assert.deepEqual(result.orders, [{ ...dispute, revision }]);
    assert.deepEqual(result.deliveries, []);
    assert.equal(result.unresolved, true);
    assert.deepEqual(view(lookup(late, confirmed)).deliveries, [shipment]);
  }
});

test('history without checkout markers rejects contradictory deliveries and follows the highest revision across pages', () => {
  const other = { ...shipment, deliveryId: 9, items: [...shipment.items].reverse() };
  const earlier = { ...shipment, orderRevision: { checkout: 3, delivery: 9 } };
  const latest = { ...other, orderRevision: { checkout: 4, delivery: 1 } };
  for (const reverse of [false, true]) {
    const rows = (...orders: DmxShipment[]) => dmxHistoryRows(11155111,
      (reverse ? orders.reverse() : orders).map(row => ({ orders: [row], nextCursor: null }))).orders;
    assert.deepEqual(rows(shipment, other), []);
    assert.deepEqual(rows(earlier, { ...latest, orderRevision: earlier.orderRevision }), []);
    assert.deepEqual(rows(earlier, latest), [latest]);
    assert.deepEqual(rows(shipment, latest), [latest]);
    assert.deepEqual(rows({ ...shipment, stripeCheckoutSessionId: 'cs_live_wrong_network' }), []);
  }
});

test('a page reporting a dispute retires a previously confirmed shipment until a newer revision arrives', () => {
  const dispute = { sessionId, revision: { checkout: 3, delivery: 3 } };
  const cached = { ...shipment, orderRevision: confirmed.revision };
  const page = { orders: [], nextCursor: null, disputes: [dispute] };
  const history = dmxHistoryRows(11155111, [page, { orders: [cached], nextCursor: null }]);
  assert.deepEqual(history.orders, []);
  const buyer = lookup(emptyBuyer, confirmed);
  const blocked = updateDmxOrders(buyer, { source: 'disputes', started: buyer.version, disputes: history.disputes });
  assert.equal(view(blocked).orders[0].assignment, 'disputed');
  assert.deepEqual(view(blocked).deliveries, []);
  const latest = { ...shipment, orderRevision: { checkout: 4, delivery: 1 } };
  const correction = dmxHistoryRows(11155111, [page, { orders: [latest], nextCursor: null }]);
  assert.deepEqual(correction, { orders: [latest], disputes: [] });
});

test('a missing link takes precedence over positive versions from the same checkout across pages', () => {
  const linked = { ...shipment, orderRevision: { checkout: 3, delivery: 9 } };
  const unlinked = { sessionId, revision: { checkout: 3, delivery: 0 } };
  const disputed = { sessionId, revision: { checkout: 3, delivery: 6 } };
  const pages = [
    { orders: [linked], nextCursor: null },
    { orders: [], disputes: [unlinked], nextCursor: null },
    { orders: [], disputes: [disputed], nextCursor: null },
  ];
  for (const order of [pages, pages.toReversed()]) {
    assert.deepEqual(dmxHistoryRows(11155111, order), { orders: [], disputes: [unlinked] });
    const repaired = { ...linked, orderRevision: { checkout: 4, delivery: 1 } };
    assert.deepEqual(dmxHistoryRows(11155111, [...order, { orders: [repaired], nextCursor: null }]),
      { orders: [repaired], disputes: [] });
  }
});

test('only subsequent reads can reverse a broken link or its repair at the same checkout revision', () => {
  const original = { ...confirmed, revision: { checkout: 3, delivery: 8 } };
  const first = lookup(emptyBuyer, original);
  const blocked = lookup(first, dispute);
  const replacement = { ...confirmed, revision: { checkout: 3, delivery: 1 } };
  const otherDispute = { ...dispute, revision: replacement.revision };
  assert.deepEqual(view(lookup(blocked, otherDispute)), view(blocked));
  assert.deepEqual(view(lookup(blocked, replacement, first)), view(blocked));
  assert.deepEqual(view(history(blocked, { ...shipment, orderRevision: replacement.revision })), view(blocked));
  const restored = lookup(blocked, replacement);
  assert.deepEqual(view(restored).orders, [replacement]);
  for (const stale of [dispute, original, undefined]) {
    assert.deepEqual(view(lookup(restored, stale, first)), view(restored));
  }
  const withdrawn = lookup(restored, dispute);
  assert.deepEqual(view(withdrawn).orders, [dispute]);
  assert.deepEqual(view(lookup(withdrawn, replacement, restored)), view(withdrawn));
});

for (const checkout of [3, 4]) test(`a second broken link at checkout revision ${checkout} invalidates a pending repair`, () => {
  const first = lookup(lookup(emptyBuyer, confirmed), dispute);
  const revision = { checkout, delivery: 0 };
  const second = updateDmxOrders(first, {
    source: 'disputes', started: first.version, disputes: [{ sessionId, revision }],
  });
  const repair = { ...confirmed, revision: { checkout, delivery: 1 } };
  const late = lookup(second, repair, first);
  assert.deepEqual(view(late).orders, [{ ...dispute, revision }]);
  assert.deepEqual(view(late).deliveries, []);
  assert.deepEqual(view(lookup(late, repair)).orders, [repair]);
});

test('a versioned dispute after a broken link blocks an in-flight repair for that checkout', () => {
  const original = { ...confirmed, revision: { checkout: 3, delivery: 8 } };
  const blocked = lookup(lookup(emptyBuyer, original), dispute);
  const repair = { ...confirmed, revision: { checkout: 3, delivery: 1 } };
  const report = (checkout: number) => updateDmxOrders(blocked, {
    source: 'disputes', started: blocked.version, disputes: [{ sessionId, revision: { checkout, delivery: 2 } }],
  });
  assert.deepEqual(view(lookup(report(2), repair, blocked)).orders, [repair]);
  const late = lookup(report(3), repair, blocked);
  assert.deepEqual(view(late).deliveries, []);
  assert.equal(view(late).orders[0].assignment, 'disputed');
  const fresh = { ...confirmed, revision: { checkout: 3, delivery: 3 } };
  assert.deepEqual(view(lookup(late, fresh)).orders, [fresh]);
});

test('a tracking update during a checkout lookup cannot hide a broken link, even after a repair', () => {
  const first = lookup(emptyBuyer, confirmed);
  for (const buyer of [first, lookup(lookup(first, dispute), confirmed)]) {
    const tracked = history(buyer, { ...shipment, fulfillmentTrackingCode: 'UPDATED', orderRevision: { checkout: 3, delivery: 3 } });
    assert.equal(view(tracked).deliveries[0].fulfillmentTrackingCode, 'UPDATED');
    const withdrawn = lookup(tracked, dispute, buyer);
    assert.deepEqual(view(withdrawn).orders, [dispute]);
    assert.deepEqual(view(withdrawn).deliveries, []);
    assert.deepEqual(view(buyer).orders, [confirmed]);
  }
});

test('only a lookup started after a replacement can omit it', () => {
  const original = lookup(emptyBuyer, confirmed);
  const revision = { checkout: 4, delivery: 1 };
  const replacement = { ...shipment, deliveryId: 43, orderRevision: revision };
  for (const buyer of [
    history(original, replacement),
    lookup(original, { ...confirmed, revision, delivery: replacement }),
  ]) {
    const late = lookup(buyer, undefined, original);
    assert.deepEqual(view(late).deliveries, [replacement]);
    assert.deepEqual(view(lookup(late)).deliveries, []);
    const withdrawn = lookup(buyer, { ...dispute, revision: { checkout: 4, delivery: 0 } }, original);
    assert.deepEqual(view(withdrawn).deliveries, []);
  }
});

test('a late omission cannot satisfy the next check when a checkout reuses the delivery ID', () => {
  const missing = history(lookup(emptyBuyer, confirmed));
  const replacement = { ...confirmed, revision: { checkout: 4, delivery: 1 } };
  const pending = history(lookup(missing, replacement));
  const omitted = { source: 'checkout' as const, ids: [sessionId], orders: [], verification: true };
  const late = updateDmxOrders(pending, { ...omitted, before: missing });
  assert.deepEqual(view(late).orders, [replacement]);
  assert.deepEqual(view(updateDmxOrders(late, { ...omitted, before: pending })).orders, []);
});

test('an explicit checkout supplies the quantity when markerless history reports the dispute first', () => {
  const history = { orders: [], disputes: [{ sessionId, revision: dispute.revision! }] };
  const buyer = updateDmxOrders(emptyBuyer, { source: 'disputes', started: 0, disputes: history.disputes });
  for (const started of [emptyBuyer, buyer]) {
    const result = dmxOrderView(lookup(buyer, dispute, started), new Map(), sessionId);
    assert.deepEqual(result.orders, [dispute]);
    assert.deepEqual(result.deliveries, []);
    assert.equal(result.unresolved, true);
  }
});

test('navigating away from a markerless return cannot clear an explicit dispute', () => {
  const buyer = lookup(emptyBuyer, dispute);
  const markers = new Map();
  const orders = [{ ...shipment, orderRevision: confirmed.revision }];
  const listed = updateDmxOrders(buyer, { source: 'history', history: { orders, disputes: [] }, markers, complete: true });
  assert.deepEqual(dmxOrderView(listed, markers).deliveries, []);
  assert.deepEqual(dmxOrderView(listed, markers, sessionId).orders, [dispute]);
  assert.deepEqual(dmxOrderView(lookup(listed, confirmed), markers).deliveries, [shipment]);
});
