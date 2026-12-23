import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { type ProfileProviderFetch } from '../src/boundedResponse.ts';
import { type CommerceDocumentData } from '../src/commerceRepository.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import {
  FULFILLMENT_ORDER_STATUS_PATH,
  FULFILLMENT_SHIPSTATION_LABEL_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH,
  LABEL_PURCHASE_BODY, LABEL_VOID_BODY, NOW_MS, OWNER, SHIP_TO, d1Dependencies, orderFixture, request,
} from './profileWriteTestSupport.ts';

const storedLabel = {
  labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed', purchasedAt: NOW_MS - 1000,
};
const providerLabel = { label_id: 'label-1', shipment_id: 'shipment-1', status: 'completed' };
const lookupBody = { dropId: 'card_nft_2', deliveryId: 7 };

function labelOrder(t: TestContext, station: CommerceDocumentData, fields: CommerceDocumentData = {}) {
  return orderFixture(t, { ...fields, shipstation: { shipmentId: 'shipment-1', ...station } });
}

type Order = ReturnType<typeof labelOrder>;

function lookup(order: Order, fetch: ProfileProviderFetch, env = order.env, overrides: Parameters<typeof d1Dependencies>[1] = {}) {
  return handleProfileWriteRequest(request(FULFILLMENT_SHIPSTATION_LABEL_PATH, lookupBody),
    env, FULFILLMENT_SHIPSTATION_LABEL_PATH, {}, d1Dependencies(fetch, overrides));
}

function voidLabel(order: Order, fetch: ProfileProviderFetch, env = order.env, signal?: AbortSignal) {
  const req = request(FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH, LABEL_VOID_BODY);
  return handleProfileWriteRequest(signal ? new Request(req, { signal }) : req,
    env, FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH, {}, d1Dependencies(fetch));
}

test('ShipStation label route refreshes and conditionally persists an active stored label', async t => {
  const claim = { ratesClaimId: 'active-claim', ratesClaimedBy: OWNER, ratesClaimedAt: NOW_MS };
  const order = labelOrder(t, {
    ...claim, label: { ...storedLabel, status: 'processing', trackingNumber: 'old-tracking' },
    labelPurchase: { status: 'purchasing' }, rateQuotes: [{ rateId: 'rate-1' }],
  }, { fulfillmentTrackingCode: 'old-tracking' });
  let reads = 0;
  order.afterRead = () => {
    if (++reads === 1) return order.patch({ operatorNote: 'keep the concurrent update' });
  };
  const result = await lookup(order, async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.origin, 'https://api.shipstation.com');
    assert.equal(url.pathname, '/v2/labels/label-1');
    assert.equal(url.searchParams.get('label_download_type'), 'url');
    assert.equal(new Headers(init?.headers).get('api-key'), 'shipstation-api-key');
    return Response.json({ label: {
      ...providerLabel, tracking_number: 'new-tracking', created_at: '2026-08-18T11:59:00.000Z',
      shipment_cost: { currency: 'usd', amount: 10 }, insurance_cost: { currency: 'usd', amount: 1 },
      label_download: { pdf: 'https://labels.example/label-1.pdf' },
    } });
  });
  assert.equal(result.response.status, 200);
  const payload = await result.response.json() as {
    deliveryId: number; shipmentId: string; label: CommerceDocumentData; labelDownloadUrl: string;
  };
  assert.equal(payload.deliveryId, 7);
  assert.equal(payload.shipmentId, 'shipment-1');
  assert.equal(payload.label.status, 'completed');
  assert.equal(payload.label.trackingNumber, 'new-tracking');
  assert.deepEqual(payload.label.totalCost, { currency: 'usd', amount: 11 });
  assert.equal(payload.labelDownloadUrl, 'https://labels.example/label-1.pdf');
  assert.deepEqual(order.station(), { ...claim, shipmentId: 'shipment-1', label: { ...payload.label, recordedBy: OWNER } });
  assert.equal(order.read().fulfillmentTrackingCode, 'new-tracking');
  assert.equal(reads, 2);
  assert.equal(order.read().operatorNote, 'keep the concurrent update');
});

test('checking an already-linked shipment retires only a different shipment’s voided label', async t => {
  const old = { ...storedLabel, shipmentId: 'previous', status: 'voided', carrierCode: 'usps', trackingNumber: 'OLD' };
  const manual = 'https://tracking.example/manual';
  for (const code of ['https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD', manual]) {
    const order = labelOrder(t, { label: old, voidedLabelIds: ['earlier'] }, { fulfillmentTrackingCode: code });
    const { response } = await lookup(order, async input => {
      const url = new URL(String(input));
      assert.equal(url.pathname, '/v2/labels');
      assert.equal(url.searchParams.get('shipment_id'), 'shipment-1');
      return Response.json({ labels: [] });
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { deliveryId: lookupBody.deliveryId, shipmentId: 'shipment-1' });
    assert.equal(order.station().label, undefined);
    assert.deepEqual(order.station().voidedLabelIds, ['earlier', old.labelId]);
    assert.equal(order.read().fulfillmentTrackingCode, code === manual ? manual : undefined);
  }
});

test('ShipStation refresh and void update automatic tracking links and preserve manual overrides', async t => {
  const dhlUrl = (trackingNumber: string) => `https://www.dhl.com/us-en/home/tracking.html?tracking-id=${trackingNumber}&submit=1`;
  const label = { ...storedLabel, carrierCode: 'dhl_express', trackingNumber: '1234567890' };
  const manual = 'https://tracking.example/manual';
  for (const [before, afterRefresh, afterVoid] of [
    [dhlUrl(label.trackingNumber), dhlUrl('9876543210'), undefined],
    [manual, manual, manual],
    [undefined, undefined, undefined],
  ] as const) {
    const order = labelOrder(t, { label }, {
      fulfillmentStatus: 'Shipped', addressSnapshot: { email: 'buyer@example.com' },
      ...(before ? { fulfillmentTrackingCode: before } : {}),
    });
    const refreshed = await lookup(order, async () => Response.json({
      ...providerLabel, carrier_code: 'dhl_express', tracking_number: '9876543210',
    }));
    assert.equal(refreshed.response.status, 200);
    assert.partialDeepStrictEqual(order.station().label, { trackingNumber: '9876543210' });
    assert.equal(order.read().fulfillmentTrackingCode, afterRefresh);
    assert.equal(await order.repository.notificationOutbox.get(order.key.path, 'shipped'), null);

    const voided = await voidLabel(order, async () => Response.json({ approved: true }));
    assert.equal(voided.response.status, 200);
    assert.equal(order.read().fulfillmentTrackingCode, afterVoid);
  }
});

test('refreshing, adopting or reprinting a label adds tracking to a shipped order without sending email', async t => {
  const label = {
    ...providerLabel, carrier_code: 'stamps_com', tracking_number: '12345',
    label_download: { pdf: 'https://labels.example/label-1.pdf' },
  };
  for (const [mode, station] of [
    ['refresh', { label: { ...storedLabel, status: 'processing' } }],
    ['adopt', {}],
    ['reprint', { label: { ...storedLabel, carrierCode: 'stamps_com', trackingNumber: '12345' } }],
  ] as const) {
    const order = labelOrder(t, station, {
      fulfillmentStatus: 'Shipped', addressSnapshot: { email: 'buyer@example.com' },
      ...(mode === 'reprint' ? { fulfillmentTrackingCode: '12345' } : {}),
    });
    const { response } = await lookup(order, async () => Response.json(mode === 'adopt' ? { labels: [label] } : label));
    assert.equal(response.status, 200, mode);
    assert.equal((await response.json() as { labelDownloadUrl: string }).labelDownloadUrl, label.label_download.pdf, mode);
    assert.equal(order.read().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=12345', mode);
    assert.equal(await order.repository.notificationOutbox.get(order.key.path, 'shipped'), null, mode);
  }
});

test('reprinting an untrackable label preserves the manual carrier link and pending shipment email', async t => {
  const label = { ...storedLabel, carrierCode: 'stamps_com', trackingNumber: 'AB123', trackable: false };
  const trackingCode = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=AB123';
  const order = labelOrder(t, { label }, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
  const outbox = () => order.repository.notificationOutbox.get(order.key.path, 'shipped');
  const req = request(FULFILLMENT_ORDER_STATUS_PATH, { ...lookupBody, status: 'Shipped', trackingCode });
  req.headers.set('X-Mons-Expected-Status', 'Preparing');
  const shipped = await handleProfileWriteRequest(
    req, order.env, FULFILLMENT_ORDER_STATUS_PATH, {}, d1Dependencies(async () => assert.fail('Unexpected provider call')),
  );
  assert.equal(shipped.response.status, 200);
  const pending = await outbox();
  assert.equal(pending?.state, 'pending');
  assert.equal(order.read().fulfillmentTrackingCode, trackingCode);

  const refreshed = await lookup(order, async () => Response.json({
    ...providerLabel, carrier_code: label.carrierCode, tracking_number: label.trackingNumber, trackable: false,
    label_download: { pdf: 'https://labels.example/label-1.pdf' },
  }));
  assert.equal(refreshed.response.status, 200);
  assert.equal(order.read().fulfillmentTrackingCode, trackingCode);
  assert.deepEqual(await outbox(), pending);
});

test('voiding a label cancels a pending email from marking the order shipped with automatic tracking', async t => {
  const label = { ...storedLabel, carrierCode: 'stamps_com', trackingNumber: '12345' };
  const order = labelOrder(t, { label }, {
    fulfillmentStatus: 'Preparing', fulfillmentTrackingCode: label.trackingNumber, addressSnapshot: { email: 'buyer@example.com' },
  });
  const outbox = () => order.repository.notificationOutbox.get(order.key.path, 'shipped');
  const req = request(FULFILLMENT_ORDER_STATUS_PATH, { ...lookupBody, status: 'Shipped' });
  req.headers.set('X-Mons-Expected-Status', 'Preparing');
  const shipped = await handleProfileWriteRequest(
    req,
    order.env, FULFILLMENT_ORDER_STATUS_PATH, {}, d1Dependencies(async () => assert.fail('Unexpected provider call')),
  );
  assert.equal(shipped.response.status, 200);
  assert.equal(order.read().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=12345');
  assert.equal((await outbox())?.state, 'pending');
  assert.equal((await voidLabel(order, async () => Response.json({ approved: true }))).response.status, 200);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  assert.equal((await outbox())?.state, 'cancelled');
});

test('ShipStation label route adopts a discovered label and resolves an uncertain purchase', async t => {
  const adoptedOrder = labelOrder(t, {});
  const adopted = await lookup(adoptedOrder, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels');
    return Response.json({ labels: [{ ...providerLabel, label_id: 'adopted-label', tracking_number: 'adopted-tracking' }] });
  });
  assert.equal(adopted.response.status, 200);
  const adoptedLabel = (await adopted.response.json() as { label: CommerceDocumentData }).label;
  assert.equal(adoptedLabel.labelId, 'adopted-label');
  assert.deepEqual(adoptedOrder.station().label, { ...adoptedLabel, recordedBy: OWNER });
  assert.equal(adoptedOrder.read().fulfillmentTrackingCode, 'adopted-tracking');

  const order = labelOrder(t, { labelPurchase: { status: 'purchasing', requestId: 'request-1' } });
  const unknown = await lookup(order, async () => Response.json({ labels: [] }));
  assert.equal(unknown.response.status, 200);
  assert.deepEqual(await unknown.response.json(), { deliveryId: 7, shipmentId: 'shipment-1', purchaseUnknown: true });
  assert.deepEqual(order.station().labelPurchase, { status: 'unknown', requestId: 'request-1', checkedBy: OWNER, checkedAt: NOW_MS });
});

test('ShipStation label adoption replaces stale metadata from the previous label', async t => {
  const order = labelOrder(t, {
    label: { ...storedLabel, labelId: 'old-label', status: 'voided', trackingNumber: 'stale-tracking',
      rateId: 'stale-rate', totalCost: { currency: 'usd', amount: 99 }, purchasedBy: OWNER },
  }, { fulfillmentTrackingCode: 'stale-tracking' });
  const replacement = { ...providerLabel, label_id: 'adopted-label', status: 'processing' };
  const result = await lookup(order, async input => {
    const url = new URL(String(input));
    if (url.pathname === '/v2/labels/old-label') {
      return Response.json({ label: { ...providerLabel, label_id: 'old-label', status: 'voided' } });
    }
    if (url.pathname === '/v2/labels/adopted-label') return Response.json(replacement);
    assert.equal(url.pathname, '/v2/labels');
    return Response.json({ labels: [replacement] });
  });
  assert.equal(result.response.status, 200);
  const expected = { labelId: 'adopted-label', shipmentId: 'shipment-1', status: 'processing', purchasedAt: NOW_MS };
  assert.deepEqual((await result.response.json() as { label: unknown }).label, expected);
  assert.deepEqual(order.station().label, { ...expected, recordedBy: OWNER });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('ShipStation label route keeps a voided label terminal across stale provider reads', async t => {
  const order = labelOrder(t, { label: { ...storedLabel, status: 'voided', trackingNumber: 'tracking-1' } });
  order.beforeWrite = () => assert.fail('The terminal label must not be changed');
  const result = await lookup(order, async input => {
    const label = { ...providerLabel, tracking_number: 'tracking-1' };
    return Response.json(new URL(String(input)).pathname === '/v2/labels/label-1' ? { label } : { labels: [label] });
  });
  assert.equal(result.response.status, 200);
  assert.equal((await result.response.json() as { label: { status: string } }).label.status, 'voided');
});

test('ShipStation label checks permit a retry only for a pending shipment with a resolved purchase', async t => {
  for (const mode of ['pending', 'unknown', 'label_purchased', 'voided'] as const) {
    const order = labelOrder(t, {
      label: { ...storedLabel, status: 'error' },
      ...(mode === 'unknown' ? { labelPurchase: { status: 'unknown' } } : {}),
    });
    const result = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      const failed = { ...providerLabel, status: 'error', tracking_number: 'updated' };
      if (pathname === '/v2/labels/label-1') return Response.json({ ...failed, voided: mode === 'voided' });
      if (pathname === '/v2/labels') return Response.json({ labels: [failed] });
      assert.equal(pathname, '/v2/shipments/shipment-1');
      return Response.json({
        shipment_id: 'shipment-1', shipment_status: mode === 'unknown' ? 'pending' : mode, ship_to: SHIP_TO, packages: [{}],
      });
    });
    assert.equal(result.response.status, 200);
    assert.deepEqual(await result.response.json(), {
      deliveryId: 7, shipmentId: 'shipment-1',
      label: { ...storedLabel, status: mode === 'voided' ? 'voided' : 'error', trackingNumber: 'updated' },
      ...(mode === 'pending' ? { canRetryLabel: true } : {}),
      ...(mode === 'unknown' ? { purchaseUnknown: true } : {}),
    });
    assert.equal((order.station().label as { trackingNumber: string }).trackingNumber, 'updated');
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
  }
});

test('ShipStation keeps direct errors and clears automatic tracking if replacement discovery fails', async t => {
  const order = labelOrder(t, { label: { ...storedLabel, trackingNumber: 'old' } }, { fulfillmentTrackingCode: 'old' });
  const { response } = await lookup(order, async input =>
    new URL(String(input)).pathname === '/v2/labels/label-1'
      ? Response.json({ ...providerLabel, status: 'error' })
      : Response.json({}, { status: 503 }));
  assert.equal(response.status, 502);
  assert.equal((order.station().label as { status: string }).status, 'error');
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('ShipStation direct label errors supersede stale completed list entries and clear automatic tracking', async t => {
  const order = labelOrder(t, { label: { ...storedLabel, trackingNumber: 'old' } }, { fulfillmentTrackingCode: 'old' });
  const { response } = await lookup(order, async input => {
    const label = { ...providerLabel, label_download: { pdf: 'https://labels.example/stale.pdf' } };
    return Response.json(new URL(String(input)).pathname === '/v2/labels/label-1'
      ? { ...label, status: 'error' } : { labels: [label] });
  });
  assert.equal(response.status, 200);
  const payload = await response.json() as { label: { status: string }; labelDownloadUrl?: string };
  assert.equal(payload.label.status, 'error');
  assert.equal(payload.labelDownloadUrl, undefined);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('ShipStation never restores a voided PDF from a stale list after recording a newer error', async t => {
  const order = labelOrder(t, { label: { ...storedLabel, status: 'voided' } });
  const stale = {
    ...providerLabel, tracking_number: 'voided-tracking', label_download: { pdf: 'https://labels.example/voided.pdf' },
  };
  const failed = { ...providerLabel, label_id: 'replacement', status: 'error', created_at: new Date(NOW_MS).toISOString() };
  const fetch: ProfileProviderFetch = async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels/label-1') return Response.json({ ...stale, voided: true });
    if (pathname === '/v2/labels/replacement') return Response.json(failed);
    if (pathname === '/v2/labels') return Response.json({ labels: [failed, stale] });
    assert.equal(pathname, '/v2/shipments/shipment-1');
    return Response.json({ shipment_id: 'shipment-1', shipment_status: 'label_purchased', ship_to: SHIP_TO, packages: [{}] });
  };
  for (let check = 0; check < 2; check++) {
    const { response } = await lookup(order, fetch);
    assert.equal(response.status, 200);
    const payload = await response.json() as { label: CommerceDocumentData; labelDownloadUrl?: string };
    assert.equal(payload.label.labelId, 'replacement');
    assert.equal(payload.label.status, 'error');
    assert.equal(payload.labelDownloadUrl, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
  }
});

test('ShipStation keeps an unknown purchase blocked when both label lookups show a voided label as completed', async t => {
  const labelPurchase = { status: 'unknown', requestId: 'unresolved' };
  const order = labelOrder(t, { label: { ...storedLabel, status: 'voided' }, labelPurchase });
  const stale = {
    ...providerLabel, created_at: new Date(storedLabel.purchasedAt).toISOString(),
    tracking_number: 'voided-tracking', label_download: { pdf: 'https://labels.example/voided.pdf' },
  };
  const failed = { ...providerLabel, label_id: 'replacement', status: 'error', created_at: new Date(NOW_MS).toISOString() };
  const fetch: ProfileProviderFetch = async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [failed, stale] });
    if (pathname === '/v2/labels/label-1') return Response.json(stale);
    if (pathname === '/v2/labels/replacement') return Response.json(failed);
    assert.equal(pathname, '/v2/shipments/shipment-1');
    return Response.json({ shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}] });
  };
  for (let check = 0; check < 2; check++) {
    const { response } = await lookup(order, fetch);
    assert.equal(response.status, 200);
    const payload = await response.json() as CommerceDocumentData;
    const label = payload.label as CommerceDocumentData;
    assert.equal(label.labelId, 'replacement');
    assert.equal(label.status, 'error');
    assert.equal(payload.labelDownloadUrl, undefined);
    assert.equal(payload.purchaseUnknown, true);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    const { status } = order.station().label as CommerceDocumentData;
    assert.ok(status === 'error' || status === 'voided');
    assert.deepEqual(order.station().labelPurchase, labelPurchase);
  }
});

test('ShipStation verifies a replacement even when the first listed active label has failed or disappeared', async t => {
  for (const [status, shipmentId] of [[200, 'shipment-1'], [200, 'other'], [404, 'shipment-1'], [404, 'other']] as const) {
    const order = labelOrder(t, {
      label: { ...storedLabel, status: 'error' }, labelPurchase: { status: 'unknown' },
    });
    const replacement = { ...providerLabel, label_id: 'replacement' };
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, status: 'error' }, { status });
      if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel, replacement] });
      assert.equal(pathname, '/v2/labels/replacement');
      return Response.json({
        ...replacement, shipment_id: shipmentId, tracking_number: 'verified',
        label_download: { pdf: 'https://labels.example/verified.pdf' },
      });
    });
    if (shipmentId === 'other') {
      assert.equal(response.status, 409);
      assert.deepEqual(order.station().labelPurchase, { status: 'unknown' });
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      continue;
    }
    assert.equal(response.status, 200);
    const payload = await response.json() as { label: CommerceDocumentData; labelDownloadUrl: string };
    assert.equal(payload.label.labelId, 'replacement');
    assert.equal(payload.labelDownloadUrl, 'https://labels.example/verified.pdf');
    assert.equal(order.read().fulfillmentTrackingCode, 'verified');
    assert.equal(order.station().labelPurchase, undefined);
  }
});

test('ShipStation keeps a missing errored label blocked without a verified active replacement', async t => {
  const label = { ...storedLabel, status: 'error' };
  const replacement = { ...providerLabel, label_id: 'replacement' };
  for (const labels of [[], [replacement]]) {
    const order = labelOrder(t, {
      label, rateQuotes: [{ rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal }],
    });
    const fetch: ProfileProviderFetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json({}, { status: 404 });
      if (pathname === '/v2/labels') return Response.json({ labels });
      if (pathname === '/v2/labels/replacement') return Response.json({ ...replacement, status: 'error' });
      assert.fail('A missing label must not allow rate lookup or purchase');
    };
    const check = await lookup(order, fetch);
    assert.equal(check.response.status, 200);
    assert.deepEqual(await check.response.json(), { deliveryId: 7, shipmentId: 'shipment-1', label });
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const { response } = await handleProfileWriteRequest(
      request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(fetch),
    );
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { deliveryId: 7, shipmentId: 'shipment-1', label, alreadyPurchased: false });
    assert.equal(order.station().labelPurchase, undefined);
    assert.deepEqual(order.station().label, label);
  }
});

test('ShipStation only falls back to discovery on a 404 for a stored errored label', async t => {
  for (const [status, httpStatus, expected] of [['completed', 404, 409], ['error', 503, 502]] as const) {
    const order = labelOrder(t, { label: { ...storedLabel, status } });
    const calls: string[] = [];
    const { response } = await lookup(order, async input => {
      calls.push(new URL(String(input)).pathname);
      return Response.json({}, { status: httpStatus });
    });
    assert.equal(response.status, expected);
    assert.deepEqual(calls, ['/v2/labels/label-1']);
  }
});

test('ShipStation does not use the local observation time to dismiss a newer provider error', async t => {
  const order = labelOrder(t, {});
  const failed = { ...providerLabel, status: 'error' };
  await lookup(order, async () => Response.json({ labels: [failed] }));
  assert.equal((order.station().label as CommerceDocumentData).purchasedAt, NOW_MS);
  const newer = { ...failed, label_id: 'replacement', created_at: new Date(NOW_MS - 5000).toISOString() };
  const { response } = await lookup(order, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels/label-1') return Response.json(failed);
    assert.equal(pathname, '/v2/labels');
    return Response.json({ labels: [newer, { ...failed, created_at: new Date(NOW_MS - 10000).toISOString() }] });
  });
  assert.equal(response.status, 200);
  assert.equal((order.station().label as CommerceDocumentData).labelId, 'replacement');
});

test('ShipStation label discovery ignores historical, return, and wrong-shipment errors and prefers active labels', async t => {
  const failed = { ...providerLabel, status: 'error', created_at: '2026-08-17T12:00:00Z' };
  const active = { ...providerLabel, label_id: 'active' };
  const voided = { ...storedLabel, status: 'voided', labelId: 'voided' };
  for (const [stored, labels, expected] of [
    [undefined, [failed, active], 'active'],
    [undefined, [{ ...failed, is_return_label: true }, { ...failed, shipment_id: 'other' }], undefined],
    [undefined, [{ ...active, status: 'voided' }, failed], undefined],
    [voided, [failed], 'voided'],
  ] as const) {
    const order = labelOrder(t, stored ? { label: stored } : {});
    const result = await lookup(order, async input => {
      if (new URL(String(input)).pathname === '/v2/labels/active') return Response.json(active);
      if (new URL(String(input)).pathname === '/v2/labels/voided') {
        return Response.json({ ...providerLabel, label_id: 'voided', status: 'voided', created_at: '2026-08-18T11:59:59Z' });
      }
      return Response.json({ labels });
    });
    assert.equal(result.response.status, 200);
    const payload = await result.response.json() as { label?: { labelId: string } };
    assert.equal(payload.label?.labelId, expected);
  }
});

test('ShipStation label route does not overwrite a label created during adoption', async t => {
  const order = labelOrder(t, {});
  const replacement = { ...storedLabel, labelId: 'newer-label' };
  const writeAfterReplacement = t.mock.fn(() => {});
  const result = await lookup(order, async () => {
    await order.patch({ shipstation: { shipmentId: 'shipment-1', label: replacement } });
    order.beforeWrite = writeAfterReplacement;
    return Response.json({ labels: [{ ...providerLabel, label_id: 'adopted-label' }] });
  });
  assert.equal(result.response.status, 409);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'aborted');
  assert.deepEqual(order.station().label, replacement);
  assert.equal(writeAfterReplacement.mock.callCount(), 0);
});

test('ShipStation label route rejects a label from another shipment before persisting it', async t => {
  const order = labelOrder(t, { label: { ...storedLabel, status: 'processing' } });
  order.beforeWrite = () => assert.fail('Mismatched shipment must not update the order');
  const result = await lookup(order, async () => Response.json({ label: { ...providerLabel, shipment_id: 'shipment-2' } }));
  assert.equal(result.response.status, 409);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'aborted');
});

test('ShipStation label route rejects a shipment change before transitioning purchase state', async t => {
  const purchase = { status: 'purchasing', requestId: 'request-1' };
  const order = labelOrder(t, { labelPurchase: purchase });
  const writeAfterReplacement = t.mock.fn(() => {});
  const result = await lookup(order, async () => {
    await order.patch({ shipstation: { shipmentId: 'shipment-2', labelPurchase: purchase } });
    order.beforeWrite = writeAfterReplacement;
    return Response.json({ labels: [] });
  });
  assert.equal(result.response.status, 409);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'aborted');
  assert.deepEqual(order.station(), { shipmentId: 'shipment-2', labelPurchase: purchase });
  assert.equal(writeAfterReplacement.mock.callCount(), 0);
});

test('ShipStation label route fails closed for missing configuration and oversized provider responses', async t => {
  const order = labelOrder(t, {});
  const missing = await lookup(order, async () => assert.fail('Missing key must prevent provider calls'),
    { ...order.env, SHIPSTATION_API_KEY: '' });
  assert.equal(missing.response.status, 409);
  assert.equal((await missing.response.json() as { error: { code: string } }).error.code, 'failed-precondition');
  assert.equal(missing.authOutcome, 'provider-failure');

  const rateLimited = await lookup(order, async () => Response.json({}, { status: 429 }));
  assert.equal(rateLimited.response.status, 429);
  assert.equal(rateLimited.authOutcome, 'provider-failure');
  const emptyLabels = { labels: [] };
  assert.equal((await lookup(order, async () => Response.json(emptyLabels))).response.status, 200);
  for (const response of [
    Response.json(emptyLabels, { headers: { 'Content-Length': String(300 * 1024) } }),
    Response.json({}),
    Response.json({ labels: [{}] }),
  ]) {
    const failed = await lookup(order, async () => response);
    assert.equal(failed.response.status, 502);
    assert.equal((await failed.response.json() as { error: { code: string } }).error.code, 'unavailable');
    assert.equal(failed.authOutcome, 'provider-failure');
  }
  const timedOut = await lookup(order, async (_input, init) => new Promise<Response>((_resolve, reject) => {
    const signal = init?.signal;
    const abort = () => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
  }), order.env, { timeoutMs: 25 });
  assert.equal(timedOut.response.status, 504);
  assert.equal((await timedOut.response.json() as { error: { code: string } }).error.code, 'deadline-exceeded');
});

test('ShipStation label void route persists the exact label and conditionally removes its tracking code', async t => {
  const label = { ...storedLabel, trackingNumber: 'tracking-1' };
  for (const fulfillmentTrackingCode of ['tracking-1', 'manual-tracking']) {
    const order = labelOrder(t, { label, rateQuotes: [{ rateId: 'rate-1' }] }, { fulfillmentTrackingCode, fulfillmentStatus: 'Shipped' });
    const commits: CommerceDocumentData[] = [];
    order.afterWrite = () => { commits.push(order.read()); };
    let putCalls = 0;
    const result = await voidLabel(order, async (input, init) => {
      putCalls += 1;
      assert.equal(String(input), 'https://api.shipstation.com/v2/labels/label-1/void');
      assert.equal(init?.method, 'PUT');
      assert.equal(init?.body, undefined);
      assert.equal(new Headers(init?.headers).get('api-key'), 'shipstation-api-key');
      return Response.json({ approved: true, message: 'Refund requested' });
    });
    assert.equal(putCalls, 1);
    assert.equal(result.response.status, 200);
    assert.deepEqual(await result.response.json(), { deliveryId: 7, shipmentId: 'shipment-1', label: { ...label, status: 'voided' } });
    assert.equal(commits.length, 1);
    const [voidedOrder] = commits;
    assert.deepEqual(voidedOrder.shipstation, { shipmentId: 'shipment-1', label: { ...label, status: 'voided', recordedBy: OWNER } });
    assert.equal(voidedOrder.fulfillmentStatus, 'Shipped');
    assert.equal(voidedOrder.fulfillmentTrackingCode, fulfillmentTrackingCode === label.trackingNumber ? undefined : fulfillmentTrackingCode);
  }
});

test('ShipStation label void route is idempotent and rejects stale or ineligible labels before calling ShipStation', async t => {
  async function guardedVoid(order: Order, env = order.env) {
    const providerFetch = t.mock.fn(async () => Response.json({ approved: true }));
    const write = t.mock.fn(() => {});
    order.beforeWrite = write;
    const { response } = await voidLabel(order, providerFetch, env);
    assert.equal(providerFetch.mock.callCount(), 0, 'Unexpected ShipStation request');
    assert.equal(write.mock.callCount(), 0, 'Unexpected order write');
    return response;
  }
  const voided = { ...storedLabel, status: 'voided' };
  const order = labelOrder(t, { label: voided });
  const idempotent = await guardedVoid(order);
  assert.equal(idempotent.status, 200);
  assert.equal((await idempotent.json() as { label: { status: string } }).label.status, 'voided');
  for (const [label, code] of [
    [{ ...storedLabel, status: 'processing' }, 'failed-precondition'],
    [{ ...storedLabel, status: 'error' }, 'failed-precondition'],
    [{ ...voided, labelId: 'replacement-label' }, 'aborted'],
  ] as const) {
    const response = await guardedVoid(labelOrder(t, { label }));
    assert.equal(response.status, 409);
    assert.equal((await response.json() as { error: { code: string } }).error.code, code);
  }
  const irl = labelOrder(t, { label: voided }, { source: 'admin_irl_redeem' });
  assert.equal((await guardedVoid(irl)).status, 409);
  assert.equal((await guardedVoid(order, { ...order.env, SHIPSTATION_API_KEY: '' })).status, 409);
});

test('ShipStation label void route maps definite rejection without leaking provider messages', async t => {
  const order = labelOrder(t, { label: storedLabel });
  order.beforeWrite = () => assert.fail('Rejected void must not modify the order');
  const result = await voidLabel(order, async () => Response.json({
    approved: false, message: 'Private 100 Main St secret-token', reason_code: 'label_already_used',
  }));
  assert.equal(result.response.status, 409);
  const payload = await result.response.json() as { error: { message: string } };
  assert.match(payload.error.message, /already been used/);
  assert.doesNotMatch(payload.error.message, /Private|100 Main|secret-token/);
});

test('ShipStation label void route reconciles an ambiguous provider result with a fresh signal', async t => {
  const order = labelOrder(t, { label: { ...storedLabel, trackingNumber: 'tracking-1' } }, { fulfillmentTrackingCode: 'tracking-1' });
  let mutationSignal: AbortSignal | null | undefined;
  const calls: string[] = [];
  const result = await voidLabel(order, async (input, init) => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path.endsWith('/void')) {
      mutationSignal = init?.signal;
      return Response.json({}, { status: 408 });
    }
    assert.notEqual(init?.signal, mutationSignal);
    assert.equal(init?.signal?.aborted, false);
    return Response.json({ label: { ...providerLabel, status: 'voided' } });
  });
  assert.equal(result.response.status, 200);
  assert.equal((await result.response.json() as { label: { status: string } }).label.status, 'voided');
  assert.deepEqual(calls, ['/v2/labels/label-1/void', '/v2/labels/label-1']);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  assert.equal((order.station().label as CommerceDocumentData).status, 'voided');
});

test('ShipStation label void disconnect reconciles the provider mutation before rethrowing cancellation', async t => {
  const order = labelOrder(t, { label: storedLabel });
  const client = new AbortController();
  const reason = new DOMException('Client disconnected', 'AbortError');
  let commits = 0;
  order.afterWrite = () => { commits++; };
  await assert.rejects(voidLabel(order, async (input, init) => {
    const path = new URL(String(input)).pathname;
    if (path.endsWith('/void')) {
      client.abort(reason);
      throw init?.signal?.reason ?? reason;
    }
    assert.equal(path, '/v2/labels/label-1');
    assert.equal(init?.signal?.aborted, false);
    return Response.json({ label: { ...providerLabel, status: 'voided' } });
  }, order.env, client.signal), error => error === reason);
  assert.equal(commits, 1);
  assert.equal((order.station().label as CommerceDocumentData).status, 'voided');
});

test('ShipStation label void route does not overwrite a replacement label after provider approval', async t => {
  const order = labelOrder(t, { label: storedLabel });
  const replacement = { ...storedLabel, labelId: 'replacement-label' };
  const writeAfterReplacement = t.mock.fn(() => {});
  const logs: string[] = [];
  t.mock.method(console, 'error', (...values: unknown[]) => logs.push(values.map(String).join(' ')));
  let orderReads = 0;
  order.afterRead = () => { orderReads++; };
  const result = await voidLabel(order, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1/void');
    await order.patch({ shipstation: { shipmentId: 'shipment-1', label: replacement } });
    order.beforeWrite = writeAfterReplacement;
    return Response.json({ approved: true, message: 'Refund requested' });
  });
  assert.equal(result.response.status, 409);
  assert.match((await result.response.json() as { error: { message: string } }).error.message, /did not confirm/);
  assert.ok(orderReads >= 3);
  assert.equal(writeAfterReplacement.mock.callCount(), 0);
  assert.deepEqual(order.station().label, replacement);
  assert.match(logs.join('\n'), /fulfillment_shipstation_label_void_reconcile_failed/);
});
