import assert from 'node:assert/strict';
import test from 'node:test';
import { setDeliveryOrderFulfillment } from '../src/deliveryOrderCommerce.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import {
  FULFILLMENT_SHIPSTATION_LABEL_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, FULFILLMENT_SHIPSTATION_RATES_PATH,
  LABEL_PURCHASE_BODY, NOW_MS, OWNER, SHIPSTATION_RATE, SHIP_TO, d1Dependencies, orderFixture, request,
} from './profileWriteTestSupport.ts';

function markShipped(order: ReturnType<typeof orderFixture>, trackingCode: string) {
  const { deliveryId, dropId } = LABEL_PURCHASE_BODY;
  return setDeliveryOrderFulfillment({
    common: { repository: order.repository, nowMs: NOW_MS }, createNotificationJobId: () => crypto.randomUUID(),
    deliveryId, dropId, wallet: OWNER, status: 'Shipped', trackingCode,
  });
}

test('an empty label lookup leaves the order version unchanged even with a buyer email', async t => {
  const order = orderFixture(t, {
    fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, shipstation: { shipmentId: 'shipment-1' },
  });
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const before = await order.repository.get(order.key);
  const { response } = await handleProfileWriteRequest(request(path, { deliveryId: 7, dropId: 'card_nft_2' }), order.env, path, {},
    d1Dependencies(async () => Response.json({ labels: [] })));
  assert.equal(response.status, 200);
  assert.deepEqual(await order.repository.get(order.key), before);
});

test('rates and purchases verify a listed void for known tracking before releasing mail', async t => {
  const { deliveryId, dropId } = LABEL_PURCHASE_BODY;
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const old = { label_id: 'old', shipment_id: shipmentId, status: 'voided' };
  const active = { ...old, label_id: 'new', status: 'completed', carrier_code: 'usps', tracking_number: 'NEW' };
  for (const path of [FULFILLMENT_SHIPSTATION_RATES_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH] as const) {
    for (const recipient of [false, true]) {
      const order = orderFixture(t, {
        fulfillmentStatus: 'Preparing', ...(recipient && { addressSnapshot: { email: 'buyer@example.com' } }),
        shipstation: { shipmentId }, fulfillmentLabelTracking: [{ labelId: 'old', trackingNumber: 'OLD', carrierCode: 'usps' }],
      });
      await markShipped(order, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
      const outbox = () => order.repository.notificationOutbox.get(order.key.path, 'shipped');
      assert.equal((await outbox())?.state, recipient ? 'pending' : undefined);
      const body = path === FULFILLMENT_SHIPSTATION_RATES_PATH ? { deliveryId, dropId } : LABEL_PURCHASE_BODY;
      const calls: string[] = [];
      const { response } = await handleProfileWriteRequest(request(path, body), order.env, path, {}, d1Dependencies(async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') return Response.json({ labels: [old, active] });
        calls.push(pathname);
        return Response.json(pathname === '/v2/labels/old' ? old : active);
      }));
      assert.equal(response.status, 200);
      assert.deepEqual(calls.sort(), ['/v2/labels/new', '/v2/labels/old']);
      assert.deepEqual(order.station().voidedLabelIds, ['old']);
      assert.partialDeepStrictEqual(order.station().label, { labelId: 'new', trackingNumber: 'NEW' });
      assert.equal((await outbox())?.state, recipient ? 'cancelled' : undefined);
    }
  }
});

test('buyer email does not change postage decisions or add writes to ordinary purchases', async t => {
  const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const retired = { label_id: 'old', shipment_id: shipmentId, status: 'voided' };
  const active = { ...retired, label_id: 'existing', status: 'completed' };
  const cases = [
    { labels: [retired], calls: ['/v2/labels/rates/rate-1'], label: { labelId: 'purchased' }, writes: 3 },
    { labels: [retired, active], calls: ['/v2/labels/existing'], label: { labelId: 'existing', trackingNumber: 'VERIFIED' }, writes: 1 },
    { labels: [retired, { ...retired, status: 'error' }], calls: [], label: { labelId: 'old', status: 'error' }, writes: 1 },
  ];
  const mail = [[false, false], [true, false], [false, true], [true, true]];
  for (const [recipient, shipped] of mail) for (const scenario of cases) {
    const detail = JSON.stringify({ recipient, shipped, label: scenario.label });
    const pending = recipient && shipped;
    const order = orderFixture(t, {
      fulfillmentStatus: 'Preparing', ...(recipient && { addressSnapshot: { email: 'buyer@example.com' } }),
      shipstation: { shipmentId, rateQuotes: [{ shipmentId, rateId, totalAmount: expectedTotal }] },
    });
    if (shipped) await markShipped(order, 'https://carrier.example/track');
    assert.equal((await order.repository.notificationOutbox.get(order.key.path, 'shipped'))?.state, pending ? 'pending' : undefined);
    let writes = 0;
    order.afterWrite = () => { writes++; };
    const labelCalls: string[] = [];
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
      d1Dependencies(async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') return Response.json({ labels: scenario.labels });
        if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
        if (pathname === '/v2/shipments/shipment-1') return Response.json({
          shipment_id: shipmentId, shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}],
        });
        labelCalls.push(pathname);
        if (pathname === '/v2/labels/existing') return Response.json({ ...active, tracking_number: 'VERIFIED' });
        if (pathname === '/v2/labels/rates/rate-1') return Response.json({ ...active, label_id: 'purchased' });
        return Response.json({}, { status: 404 });
      }));
    assert.equal(response.status, 200, detail);
    assert.deepEqual(labelCalls, scenario.calls, detail);
    assert.partialDeepStrictEqual(order.station().label, scenario.label);
    if (!pending) assert.equal(writes, scenario.writes, detail);
  }
});
