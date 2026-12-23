import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { handleProfileWriteRequest } from '../../cloud/workers/api/src/profileWrites.ts';
import { handleStaffReadRequest } from '../../cloud/workers/api/src/staffReads.ts';
import {
  LABEL_PURCHASE_BODY, LABEL_VOID_BODY, OWNER, SHIP_FROM, SHIPSTATION_RATE, d1Dependencies, orderFixture,
} from '../../cloud/workers/api/test/profileWriteTestSupport.ts';
import { d1StaffDependencies } from '../../cloud/workers/api/test/readTestFixtures.ts';
import { fulfillmentRoutes } from '../../shared/api/fulfillment.ts';
import { createFulfillmentApiClient } from '../../src/api/fulfillment.ts';
import { canEditFulfillmentOrderAddress } from '../../src/lib/fulfillmentOrderVisibility.ts';
import { workerApiCall } from '../helpers/workerApiCall.ts';

const { deliveryId, dropId } = LABEL_PURCHASE_BODY;
const full = 'Test Recipient\n100 Main St\nPittsburgh, PA 15222\nUnited States';

function fulfillmentClient(t: TestContext, providerFetch: typeof fetch, fields: Parameters<typeof orderFixture>[1] = {}) {
  const { env } = orderFixture(t, { addressSnapshot: { countryCode: 'US' }, ...fields });
  const reads = d1StaffDependencies(providerFetch, {
    verifyIdentity: async () => ({ kind: 'staff-wallet', wallet: OWNER }),
  });
  const writes = d1Dependencies(providerFetch);
  return createFulfillmentApiClient(workerApiCall({ authSubject: OWNER, token: 'test-token' }, (path, request) => {
    const route = Object.values(fulfillmentRoutes).find(route => route.path === path);
    assert.ok(route, `Unexpected fulfillment route ${path}`);
    return route.path === fulfillmentRoutes.orders.path || route.path === fulfillmentRoutes.manualReview.path
      ? handleStaffReadRequest(request, env, route.path, {}, reads)
      : handleProfileWriteRequest(request, env, route.path, {}, writes);
  }));
}

test('fulfillment clients read and update the same order through the Worker', async t => {
  const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'));
  const saved = await client.updateFulfillmentAddress(deliveryId, `  ${full}\n`, dropId);
  assert.equal(saved.address.full, full);
  const updated = await client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, '');
  assert.equal(updated.fulfillmentStatus, 'Preparing');
  const { orders } = await client.listFulfillmentOrders({ dropId });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].deliveryId, deliveryId);
  assert.equal(orders[0].fulfillmentStatus, updated.fulfillmentStatus);
  assert.equal(orders[0].address.full, full);
  assert.deepEqual(await client.listFulfillmentManualReviewCheckouts({ dropId }), { checkouts: [], nextCursor: null });
});

for (const labelStatus of ['voided', 'error']) {
  test(`legacy label with status ${labelStatus} allows address edits unless a purchase is unresolved`, async t => {
    const label = { labelId: 'label-1', shipmentId: 'shipment-1', status: labelStatus };
    for (const status of [undefined, 'purchasing', 'unknown']) {
      const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
        shipstation: { label, ...(status ? { labelPurchase: { status } } : {}) },
      });
      const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
      assert.equal(order.shipstationLabel, undefined);
      assert.equal(canEditFulfillmentOrderAddress(order, { showFullAddress: true, hasAddressAccess: true }), !status);
      if (!status) {
        await client.updateFulfillmentAddress(deliveryId, full, dropId);
        assert.equal((await client.listFulfillmentOrders({ dropId })).orders[0].address.full, full);
      }
      if (labelStatus === 'error') {
        assert.equal(order.shipstationUnlinkedLabelError, true);
        await assert.rejects(client.addFulfillmentOrderToShipStation(deliveryId, dropId), /check the label/i);
      }
    }
  });
}

test('legacy tracking survives status changes and reloads and stays editable without reactivating the label', async t => {
  const label = {
    labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed', carrierCode: 'stamps_com', trackingNumber: 'TRACK1',
  };
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK1';
  for (const fulfillmentTrackingCode of [url, label.trackingNumber]) {
    const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode, shipstation: { label },
    });
    const read = async () => (await client.listFulfillmentOrders({ dropId })).orders[0];
    assert.equal((await read()).fulfillmentTrackingCode, url);
    for (const status of ['Preparing', ''] as const) {
      const updated = await client.updateFulfillmentStatus(deliveryId, status, dropId, 'Shipped');
      assert.equal(updated.fulfillmentTrackingCode, url);
      const order = await read();
      assert.equal(order.fulfillmentStatus ?? '', status);
      assert.equal(order.fulfillmentTrackingCode, url);
      assert.equal(order.shipstationLabel, undefined);
      assert.equal(order.shipstationPurchaseUnknown, true);
      await assert.rejects(client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, status, {
        mode: 'carrier', value: url,
      }), /shipment/i);
      const shipped = await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, status, {
        mode: 'preserve', value: order.fulfillmentTrackingCode,
      });
      assert.equal(shipped.fulfillmentTrackingCode, url);
    }
    await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', '');
    assert.equal((await read()).fulfillmentTrackingCode, undefined);
    await client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, 'Shipped');
    assert.equal((await read()).fulfillmentTrackingCode, undefined);
    await assert.rejects(client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Preparing', url), /shipment/i);
    await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Preparing', { mode: 'preserve', value: url });
    assert.equal((await read()).fulfillmentTrackingCode, undefined);
  }
});

test('conflicting stored labels cannot supply staff tracking or mark another shipment as shipped', async t => {
  const label = {
    labelId: 'label-2', shipmentId: 'shipment-2', status: 'completed', carrierCode: 'stamps_com', trackingNumber: 'TRACK2',
  };
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK2';
  for (const [storedLabel, fulfillmentTrackingCode] of [
    [label, label.trackingNumber],
    [{ ...label, status: 'voided' }, url],
    [{ ...label, status: 'error' }, url],
    [{ ...label, trackable: false }, url],
  ] as const) {
    const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
      shipstation: { label: storedLabel, shipmentId: 'shipment-1' }, fulfillmentTrackingCode,
    });
    const { orders } = await client.listFulfillmentOrders({ dropId });
    assert.equal(orders.length, 1);
    assert.equal(orders[0].shipstationLabel, undefined);
    assert.equal(orders[0].fulfillmentTrackingCode, undefined);
    assert.equal(orders[0].shipstationPurchaseUnknown, true);
    await assert.rejects(client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, '', {
      mode: 'carrier', value: 'TRACK2',
    }), /shipment/i);
    await assert.rejects(client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, '', {
      mode: 'preserve', value: '',
    }), /shipment/i);
    await assert.rejects(client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, '', url), /shipment/i);
    const manual = 'https://tracking.example/manual';
    const updated = await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, '', manual);
    assert.equal(updated.fulfillmentTrackingCode, manual);
    assert.equal((await client.listFulfillmentOrders({ dropId })).orders[0].fulfillmentTrackingCode, manual);
  }
});

test('a new shipment supports rates, purchase, lookup and void after reloading an order with an old voided label', async t => {
  const shipment = {
    shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_FROM,
    packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
  };
  const label = {
    label_id: 'label-1', shipment_id: shipment.shipment_id, status: 'completed', trackable: true,
    label_download: { pdf: 'https://labels.example/label-1.pdf' },
  };
  const client = fulfillmentClient(t, async input => {
    const { origin, pathname } = new URL(String(input));
    assert.equal(origin, 'https://api.shipstation.com');
    switch (pathname) {
      case '/v2/shipments/external_shipment_id/mons-card_nft_2-7': return Response.json({}, { status: 404 });
      case '/v2/shipments': return Response.json({ shipments: [shipment] });
      case '/v2/shipments/shipment-1': return Response.json(shipment);
      case '/v2/labels': return Response.json({ labels: [] });
      case '/v2/carriers': return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      case '/v2/rates': return Response.json({
        shipment_id: shipment.shipment_id, rate_request_id: 'request-1', status: 'completed', rates: [SHIPSTATION_RATE],
      });
      case '/v2/rates/rate-1': return Response.json(SHIPSTATION_RATE);
      case '/v2/labels/rates/rate-1':
      case '/v2/labels/label-1': return Response.json(label);
      case '/v2/labels/label-1/void': return Response.json({ approved: true });
      default: assert.fail(`Unexpected ShipStation call ${pathname}`);
    }
  }, {
    shipstation: { label: { labelId: 'old-label', shipmentId: 'old-shipment', status: 'voided', trackingNumber: 'OLD' } },
    fulfillmentTrackingCode: 'OLD',
  });
  await client.updateFulfillmentAddress(deliveryId, full, dropId);
  const added = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
  assert.equal(added.shipmentId, shipment.shipment_id);
  assert.equal(added.fulfillmentTrackingCode, null);
  const retry = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
  assert.equal(retry.alreadyAdded, true);
  assert.equal(retry.fulfillmentTrackingCode, null);
  const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
  assert.equal(order.shipstationShipmentId, shipment.shipment_id);
  assert.equal(order.shipstationPurchaseUnknown, undefined);
  assert.equal(order.fulfillmentTrackingCode, undefined);
  const { rates } = await client.getFulfillmentShipStationRates(deliveryId, dropId);
  assert.equal(rates[0].shipmentId, added.shipmentId);
  const purchase = await client.purchaseFulfillmentShipStationLabel({
    ...LABEL_PURCHASE_BODY, rateId: rates[0].rateId, expectedTotal: rates[0].totalAmount,
  });
  assert.equal(purchase.alreadyPurchased, false);
  assert.equal(purchase.label.trackable, true);
  const { orders } = await client.listFulfillmentOrders({ dropId });
  assert.equal(orders[0].shipstationLabel?.labelId, purchase.label.labelId);
  const refreshed = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
  assert.equal(refreshed.label?.labelId, purchase.label.labelId);
  assert.equal(refreshed.labelDownloadUrl, label.label_download.pdf);
  const voided = await client.voidFulfillmentShipStationLabel({ ...LABEL_VOID_BODY, labelId: purchase.label.labelId });
  assert.equal(voided.label.status, 'voided');
});
