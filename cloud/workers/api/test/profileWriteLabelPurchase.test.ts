import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import type { GetFulfillmentShipStationLabelRequest, PurchaseFulfillmentShipStationLabelRequest } from '../../../../shared/contracts.ts';
import { commerceFieldValue, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { ProfileReadError } from '../src/dataAccess.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import {
  FULFILLMENT_SHIPSTATION_LABEL_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
  FULFILLMENT_SHIPSTATION_RATES_PATH, LABEL_PURCHASE_BODY,
  NOW_MS, OWNER, SHIP_TO, SHIPSTATION_RATE, d1Dependencies, orderFixture, request,
} from './profileWriteTestSupport.ts';

const pendingShipment = { shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}] };

const retryPurchase = {
  ...LABEL_PURCHASE_BODY, reviewedError: { shipmentId: 'shipment-1', labelId: 'failed' },
};

function purchaseOrder(t: TestContext) {
  return orderFixture(t, {
    shipstation: {
      shipmentId: 'shipment-1',
      rateQuotes: [{ rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal }],
    },
  });
}

function purchaseState(order: ReturnType<typeof purchaseOrder>) {
  return order.station().labelPurchase as { status: string; requestId: string; lastError?: string } | undefined;
}

async function assertPurchaseError(response: Response, action: 'check-status' | 'refresh-rates' | 'review', status: 409 | 429 = 409) {
  assert.equal(response.status, status);
  const { error } = await response.json() as { error: { code: string; message: string; details: unknown } };
  assert.deepEqual(error.details, { kind: 'shipstation-label-purchase', action });
  return error;
}

function assertPurchaseCommits(commits: CommerceDocumentData[], quotedRates: CommerceDocumentData[string], labelId: string) {
  assert.equal(commits.length, 3);
  const [claimed, submitting, purchased] = commits;
  assert.partialDeepStrictEqual(claimed.labelPurchase, {
    status: 'purchasing', phase: 'preparing', requestId: LABEL_PURCHASE_BODY.requestId, claimedBy: OWNER, claimedAt: NOW_MS,
  });
  const { attemptId } = claimed.labelPurchase as CommerceDocumentData;
  assert.ok(attemptId);
  assert.partialDeepStrictEqual(submitting.labelPurchase, {
    status: 'purchasing', phase: 'submitting', attemptId, requestId: LABEL_PURCHASE_BODY.requestId,
  });
  assert.deepEqual(claimed.rateQuotes, quotedRates);
  assert.equal(claimed.label, undefined);
  assert.partialDeepStrictEqual(purchased.label, { labelId, status: 'completed' });
  assert.equal(purchased.labelPurchase, undefined);
  assert.equal(purchased.rateQuotes, undefined);
}

test('ShipStation label purchase route claims, validates, purchases, and atomically persists a label', async t => {
  const order = purchaseOrder(t);
  const trackingNumber = '9400111899223856928499';
  const quotedRates = order.station().rateQuotes;
  const commits: CommerceDocumentData[] = [];
  order.afterWrite = () => { commits.push(order.station()); };
  let labelListCalls = 0;
  let purchaseCalls = 0;
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    assert.equal(new Headers(init?.headers).get('api-key'), 'shipstation-api-key');
    assert.equal(init?.redirect, 'manual');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') {
      labelListCalls += 1;
      return Response.json({ labels: [] });
    }
    if (url.pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (url.pathname === '/v2/labels/rates/rate-1') {
      purchaseCalls += 1;
      assert.equal(purchaseState(order)?.requestId, LABEL_PURCHASE_BODY.requestId);
      assert.equal(purchaseState(order)?.status, 'purchasing');
      assert.equal(init?.method, 'POST');
      assert.deepEqual(JSON.parse(String(init?.body)), {
        label_format: 'pdf',
        label_layout: '4x6',
        label_download_type: 'url',
      });
      return Response.json({
        label_id: 'label-1',
        shipment_id: 'shipment-1',
        status: 'completed',
        tracking_number: trackingNumber,
        trackable: true,
        shipment_cost: { currency: 'usd', amount: 10 },
        created_at: '2026-08-18T12:00:00.000Z',
        label_download: { pdf: 'https://labels.example/label-1.pdf' },
      });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const purchase = request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY);
  purchase.headers.set('X-Mons-Tracking', 'label');
  const result = await handleProfileWriteRequest(
    purchase,
    order.env,
    FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 200);
  assert.deepEqual(await result.response.json(), {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    label: {
      labelId: 'label-1',
      shipmentId: 'shipment-1',
      status: 'completed',
      rateId: 'rate-1',
      trackingNumber,
      trackable: true,
      carrierId: 'carrier-1',
      carrierCode: 'stamps_com',
      carrierName: 'USPS',
      serviceCode: 'usps_priority_mail',
      serviceName: 'USPS Priority Mail',
      shipmentCost: { currency: 'usd', amount: 10 },
      totalCost: { currency: 'usd', amount: 10 },
      purchasedAt: NOW_MS,
      purchasedBy: OWNER,
    },
    labelDownloadUrl: 'https://labels.example/label-1.pdf',
    alreadyPurchased: false,
  });
  assert.equal(labelListCalls, 2);
  assert.equal(purchaseCalls, 1);
  assertPurchaseCommits(commits, quotedRates, 'label-1');
  assert.equal(order.read().fulfillmentTrackingCode, `https://tools.usps.com/go/TrackConfirmAction?tLabels=${trackingNumber}`);
});

test('a purchased label omits missing rate details and keeps provider overrides', async t => {
  for (const [rate, label] of [
    [{ ...SHIPSTATION_RATE, carrier_id: undefined }, {}],
    [{ ...SHIPSTATION_RATE, service_code: undefined }, {}],
    [SHIPSTATION_RATE, { carrier_id: 'provider-carrier', service_code: 'provider-service' }],
  ] as const) {
    const { order, purchase, charges } = purchaseDispatch(t);
    const response = await purchase({
      rateResponse: Response.json(rate),
      chargeResponse: Response.json({ label_id: 'paid', shipment_id: 'shipment-1', status: 'completed', ...label }),
    });
    assert.equal(response.status, 200);
    assert.equal(charges.length, 1);
    const result = await response.json() as { label: CommerceDocumentData };
    const details = { ...rate, ...label };
    assert.equal(result.label.carrierId, details.carrier_id);
    assert.equal(result.label.serviceCode, details.service_code);
    assert.deepEqual(order.station().label, { ...result.label, recordedBy: OWNER });
  }
});

test('a paid label keeps purchase details through an error and a sparse completion without copying error tracking', async t => {
  const order = purchaseOrder(t);
  const purchasedAt = NOW_MS - 60_000;
  const label = { label_id: 'paid', shipment_id: 'shipment-1' };
  const details = {
    labelId: label.label_id, purchasedBy: OWNER, purchasedAt, rateId: LABEL_PURCHASE_BODY.rateId,
    totalCost: SHIPSTATION_RATE.shipping_amount, carrierCode: SHIPSTATION_RATE.carrier_code,
  };
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const purchase = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
    d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      return Response.json({
        ...label, status: 'processing', created_at: new Date(purchasedAt).toISOString(),
        shipment_cost: SHIPSTATION_RATE.shipping_amount,
      });
    }));
  assert.equal(purchase.response.status, 200);
  assert.partialDeepStrictEqual(order.station().label, { ...details, status: 'processing', providerCreatedAt: purchasedAt });

  const check = async (status: string, trackingNumber?: string) => {
    const lookup = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const { response } = await handleProfileWriteRequest(
      request(lookup, { deliveryId: 7, dropId: 'card_nft_2' }), order.env, lookup, {}, d1Dependencies(async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') {
          return Response.json({ labels: [{
            ...label, label_id: 'historical', status: 'error', created_at: new Date(purchasedAt - 1000).toISOString(),
          }] });
        }
        if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
        assert.equal(pathname, '/v2/labels/paid');
        return Response.json({
          ...label, status, tracking_number: trackingNumber,
          ...(status === 'error' ? { carrier_code: 'dhl_express', service_code: 'globalpost_priority' } : {}),
        });
      }),
    );
    assert.equal(response.status, 200);
    const result = await response.json() as { label: CommerceDocumentData };
    assert.partialDeepStrictEqual(result.label, { ...details, status });
    assert.equal(result.label.providerCreatedAt, undefined);
    assert.equal(result.label.retainedVerifiedDetails, undefined);
    assert.partialDeepStrictEqual(order.station().label, { ...details, status, providerCreatedAt: purchasedAt });
    return result.label;
  };
  await check('error', 'ERROR-ONLY');
  await check('error', 'ANOTHER-ERROR');
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  const completed = await check('completed');
  assert.equal(completed.trackingNumber, undefined);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  await check('completed', 'VERIFIED');
  assert.equal(order.read().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=VERIFIED');
});

test('ShipStation checks the origin day before rate lookup and immediately before charging an open quote', async t => {
  for (const mode of [
    'same-day', 'stale-quote', 'stale-provider', 'stale-shipment', 'stale-shipment-undated-rate', 'midnight', 'midnight-at-commit', 'carrier-next-day',
  ]) {
    const order = purchaseOrder(t);
    let now = Date.parse('2026-12-16T04:59:59Z');
    const ratesUpdatedAt = now - (mode === 'stale-quote' ? 86_400_000 : 60_000);
    await order.patch({ shipstation: { ...order.station(), ratesUpdatedAt } });
    if (mode === 'midnight-at-commit') {
      order.afterWrite = () => {
        if ((order.station().labelPurchase as CommerceDocumentData)?.phase === 'submitting') now += 1000;
      };
    }
    let rateLookups = 0;
    let charges = 0;
    const providerFetch: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/shipments/shipment-1') {
        return Response.json(mode.startsWith('stale-shipment')
          ? { ...pendingShipment, ship_date: '2026-12-14T00:00:00Z' } : pendingShipment);
      }
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/rates/rate-1') {
        rateLookups++;
        if (mode === 'stale-shipment-undated-rate') return Response.json(SHIPSTATION_RATE);
        if (mode === 'midnight') {
          now += 1000;
          return Response.json(SHIPSTATION_RATE);
        }
        const day = mode === 'stale-provider' ? '14' : mode === 'carrier-next-day' ? '16' : '15';
        return Response.json({ ...SHIPSTATION_RATE, ship_date: `2026-12-${day}T00:00:00Z` });
      }
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      charges++;
      return Response.json({ label_id: 'new', shipment_id: 'shipment-1', status: 'completed' });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
      order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch, { nowMs: () => now }),
    );
    const allowed = mode === 'same-day' || mode === 'carrier-next-day';
    assert.equal(rateLookups, mode === 'stale-quote' ? 0 : 1, mode);
    assert.equal(charges, allowed ? 1 : 0, mode);
    assert.equal(response.status, allowed ? 200 : 409, mode);
    if (!allowed) {
      assert.match((await assertPurchaseError(response, 'refresh-rates')).message, /Refresh rates/);
      assert.equal(purchaseState(order)?.status, mode === 'stale-quote' ? undefined : 'failed', mode);
    }
  }
});

test('ShipStation label purchase route adopts an existing provider label without charging', async t => {
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
  const existing = { label_id: 'existing-label', shipment_id: 'shipment-1', status: 'completed' };
  const calls: string[] = [];
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    calls.push(`${init?.method} ${url.pathname}`);
    if (url.pathname === '/v2/labels') {
      return Response.json({ labels: [{
        ...existing, tracking_number: 'STALE', label_download: { pdf: 'https://labels.example/stale.pdf' },
      }] });
    }
    assert.equal(url.pathname, '/v2/labels/existing-label');
    return Response.json({
      ...existing,
      tracking_number: 'existing-tracking',
      carrier_code: 'stamps_com',
      trackable: false,
      label_download: { pdf: 'https://labels.example/existing.pdf' },
    });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
    order.env,
    FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 200);
  const payload = await result.response.json() as {
    alreadyPurchased: boolean;
    label: { labelId: string };
    labelDownloadUrl: string;
  };
  assert.equal(payload.alreadyPurchased, true);
  assert.equal(payload.label.labelId, 'existing-label');
  assert.equal(Object.hasOwn(payload.label, 'trackable'), false);
  assert.equal(payload.labelDownloadUrl, 'https://labels.example/existing.pdf');
  assert.deepEqual(calls, ['GET /v2/labels', 'GET /v2/labels/existing-label']);
  assert.partialDeepStrictEqual(order.station().label, { labelId: 'existing-label', trackable: false });
  assert.equal(order.read().fulfillmentTrackingCode, 'existing-tracking');
});

test('a label found during the final scan is verified and adopted without sending postage', async t => {
  const order = purchaseOrder(t);
  const existing = { label_id: 'existing', shipment_id: 'shipment-1', status: 'completed' };
  const calls: string[] = [];
  const providerFetch: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    calls.push(`${init?.method} ${pathname}`);
    if (pathname === '/v2/labels') {
      return Response.json({ labels: calls.length === 1 ? [] : [existing] });
    }
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    assert.equal(pathname, '/v2/labels/existing');
    return Response.json({ ...existing, tracking_number: 'VERIFIED' });
  };
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(providerFetch));
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), {
    alreadyPurchased: true, label: { labelId: 'existing', trackingNumber: 'VERIFIED' },
  });
  assert.deepEqual(calls, ['GET /v2/labels', 'GET /v2/rates/rate-1', 'GET /v2/labels', 'GET /v2/labels/existing']);
  assert.equal(order.station().labelPurchase, undefined);
  assert.equal(order.station().rateQuotes, undefined);
  assert.equal(order.read().fulfillmentTrackingCode, 'VERIFIED');
});

test('ShipStation stops purchases on current label errors and ignores earlier errors before the charge', async t => {
  for (const mode of ['label_purchased', 'pending', 'historical-error', 'late-error', 'purchase-error'] as const) {
    const order = purchaseOrder(t);
    const retry = mode === 'pending' || mode === 'historical-error';
    const stored = mode === 'label_purchased' || retry;
    if (stored) await order.patch({ shipstation: {
      ...order.station(), label: { labelId: 'failed', shipmentId: 'shipment-1', status: 'error' },
    } });
    const failed = {
      label_id: 'failed', shipment_id: 'shipment-1', status: 'error',
      label_download: { pdf: 'https://labels.example/failed.pdf' },
    };
    let charged = 0;
    let lists = 0;
    const providerFetch: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') return Response.json({ ...failed, created_at: new Date(NOW_MS).toISOString() });
      if (pathname === '/v2/labels') {
        lists += 1;
        if (mode === 'historical-error') {
          return Response.json({ labels: [{ ...failed, label_id: 'earlier', created_at: new Date(NOW_MS - 10000).toISOString() }] });
        }
        return Response.json({ labels: stored || (mode === 'late-error' && lists === 2) ? [failed] : [] });
      }
      if (pathname === '/v2/shipments/shipment-1') {
        return Response.json({ ...pendingShipment, shipment_status: mode === 'label_purchased' ? mode : 'pending' });
      }
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      charged += 1;
      return Response.json(mode === 'purchase-error' ? failed : {
        label_id: 'new', shipment_id: 'shipment-1', status: 'completed',
      });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, stored ? retryPurchase : LABEL_PURCHASE_BODY),
      order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(response.status, 200, mode);
    const payload = await response.json() as { label: { status: string }; labelDownloadUrl?: string; alreadyPurchased: boolean };
    if (retry) assert.equal(lists, 2, mode);
    assert.equal(payload.label.status, retry ? 'completed' : 'error', mode);
    assert.equal(payload.alreadyPurchased, false);
    assert.equal(payload.labelDownloadUrl, undefined);
    assert.equal(charged, retry || mode === 'purchase-error' ? 1 : 0, mode);
    assert.equal(order.station().labelPurchase, undefined);
    assert.equal(order.station().rateQuotes, undefined);
  }
});

test('conflicting dates for a checked or competing label block postage on both purchase scans', async t => {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const failed = (ms: number) => ({
    label_id: 'failed', shipment_id: 'shipment-1', status: 'error', created_at: new Date(NOW_MS - 1000 + ms).toISOString(),
  });
  const other = { ...failed(500), label_id: 'other', tracking_number: 'NEW' };
  const competing = { ...failed(200), label_id: 'competing', status: 'processing' };
  for (const scan of [1, 2]) for (const rows of [
    [failed(800), failed(200), other], [other, failed(200), failed(800)], [failed(200)], [competing],
  ]) {
    const order = purchaseOrder(t);
    const quotes = order.station().rateQuotes;
    await order.patch({
      'shipstation.label': { labelId: 'failed', shipmentId: 'shipment-1', status: 'error' },
      'shipstation.latestVoidedLabel': { shipmentId: 'shipment-1', createdAt: NOW_MS - 600 },
      'shipstation.voidedLabelIds': ['old'],
    });
    let lists = 0;
    let charges = 0;
    const { response } = await handleProfileWriteRequest(request(path, retryPurchase), order.env, path, {},
      d1Dependencies(async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels/failed') return Response.json(failed(800));
        if (pathname === '/v2/labels/competing') return Response.json({ ...failed(500), label_id: 'competing' });
        if (pathname === '/v2/labels') return Response.json({ labels: ++lists === scan ? rows : [failed(800)] });
        if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
        if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
        assert.equal(pathname, '/v2/labels/rates/rate-1');
        charges++;
        return Response.json({ label_id: 'paid', shipment_id: 'shipment-1', status: 'completed' });
      }));
    assert.equal(charges, 0);
    assert.equal(response.status, 409);
    assert.equal(lists, scan);
    assert.deepEqual(order.station().rateQuotes, quotes);
    assert.equal(purchaseState(order)?.status, scan === 1 ? undefined : 'failed');
  }
});

test('checking a label cannot erase a saved date conflict and unlock postage', async t => {
  const order = purchaseOrder(t);
  const saved = NOW_MS - 400;
  await order.patch({ 'shipstation.label': {
    labelId: 'failed', shipmentId: 'shipment-1', status: 'error', purchasedAt: saved, errorCreatedAt: saved,
  } });
  const before = order.station();
  const failed = { label_id: 'failed', shipment_id: 'shipment-1', status: 'error', created_at: new Date(saved + 200).toISOString() };
  const other = { ...failed, label_id: 'other', created_at: new Date(saved + 100).toISOString() };
  const active = { ...other, status: 'completed' };
  let replacement = false;
  const dependencies = d1Dependencies(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels/failed') return Response.json(failed);
    if (pathname === '/v2/labels') return Response.json({ labels: [replacement ? active : other] });
    if (pathname === '/v2/labels/other') return Response.json(active);
    if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    assert.fail(`Unexpected request to ${pathname}`);
  });
  const purchase = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const check = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const lookup = { deliveryId: 7, dropId: 'card_nft_2' };
  for (const path of [purchase, check, FULFILLMENT_SHIPSTATION_RATES_PATH, purchase] as const) {
    const { response } = await handleProfileWriteRequest(request(path, path === purchase ? retryPurchase : lookup),
      order.env, path, {}, dependencies);
    assert.equal(response.status, 409, path);
    assert.deepEqual(order.station(), before);
  }
  replacement = true;
  const { response } = await handleProfileWriteRequest(request(check, lookup), order.env, check, {}, dependencies);
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(order.station().label, { labelId: 'other', status: 'completed' });
});

test('only the reviewed shipment, error label and tracking can reuse a quote for postage', async t => {
  t.mock.method(console, 'error', () => undefined);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const identity = { ...retryPurchase.reviewedError, trackingNumber: 'CURRENT' };
  const order = purchaseOrder(t);
  await order.patch({ 'shipstation.label': { ...identity, status: 'error' } });
  const before = order.station();
  const failed = { label_id: identity.labelId, shipment_id: identity.shipmentId, tracking_number: identity.trackingNumber, status: 'error' };
  const calls: string[] = [];
  const dependencies = d1Dependencies(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels/failed') return Response.json(failed);
    if (pathname === '/v2/labels') return Response.json({ labels: [failed] });
    if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    calls.push(pathname);
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    assert.equal(pathname, '/v2/labels/rates/rate-1');
    return Response.json({ label_id: 'paid', shipment_id: identity.shipmentId, status: 'completed' });
  });
  const buy = async (body: PurchaseFulfillmentShipStationLabelRequest) =>
    (await handleProfileWriteRequest(request(path, body), order.env, path, {}, dependencies)).response;
  for (const reviewedError of [
    undefined, retryPurchase.reviewedError, { ...identity, trackingNumber: 'PREVIOUS' },
    { ...identity, labelId: 'different' }, { ...identity, shipmentId: 'different' },
  ]) {
    const error = await assertPurchaseError(await buy({ ...LABEL_PURCHASE_BODY, reviewedError }), 'check-status');
    if (!reviewedError) assert.match(error.message, /reload the page/i);
    assert.deepEqual(order.station(), before);
    assert.deepEqual(calls, []);
  }
  assert.equal((await buy({ ...LABEL_PURCHASE_BODY, reviewedError: identity })).status, 200);
  assert.deepEqual(calls, ['/v2/rates/rate-1', '/v2/labels/rates/rate-1']);
});

test('a stale error review cannot authorize an ordinary quote or retain approval after a rate limit', async t => {
  t.mock.method(console, 'error', () => undefined);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  for (const limited of [false, true]) {
    const order = purchaseOrder(t);
    if (limited) await order.patch({ 'shipstation.label': { ...retryPurchase.reviewedError, status: 'error', trackingNumber: 'NEW' } });
    const before = order.station();
    const calls: string[] = [];
    const { response } = await handleProfileWriteRequest(request(path, retryPurchase), order.env, path, {}, d1Dependencies(async input => {
      calls.push(new URL(String(input)).pathname);
      return limited ? Response.json({}, { status: 429 }) : Response.json({ labels: [] });
    }));
    await assertPurchaseError(response, 'check-status');
    assert.deepEqual(calls, [limited ? '/v2/labels/failed' : '/v2/labels']);
    assert.deepEqual(order.station(), before);
  }
});

test('new tracking on an errored label stops the purchase until staff check it again', async t => {
  for (const source of ['direct', 'final-list']) {
    const order = purchaseOrder(t);
    await order.patch({ shipstation: {
      ...order.station(), label: { labelId: 'failed', shipmentId: 'shipment-1', status: 'error' },
    } });
    const failed = { label_id: 'failed', shipment_id: 'shipment-1', status: 'error' };
    const tracked = { ...failed, tracking_number: 'assigned' };
    let lists = 0;
    const providerFetch: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') return Response.json(source === 'direct' ? tracked : failed);
      if (pathname === '/v2/labels') return Response.json({ labels: [++lists === 2 ? tracked : failed] });
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      assert.fail('Unexpected purchase');
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, retryPurchase),
      order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(response.status, 200);
    const { label } = await response.json() as { label: CommerceDocumentData };
    assert.partialDeepStrictEqual(label, { status: 'error', trackingNumber: 'assigned' });
    assert.deepEqual(order.station().label, { ...label, recordedBy: OWNER });
    assert.equal(order.station().labelPurchase, undefined);
    assert.equal(order.station().rateQuotes, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
  }
});

test('ShipStation cannot charge or adopt a stale PDF when a pending shipment label check changes', async t => {
  for (const mode of ['missing-date', 'same-date', 'stale-active', 'late-stale-active']) {
    const order = purchaseOrder(t);
    const stored = { labelId: 'old', shipmentId: 'shipment-1', status: 'error', purchasedAt: NOW_MS - 10000 };
    await order.patch({ shipstation: { ...order.station(), label: stored } });
    const failed = { label_id: 'old', shipment_id: 'shipment-1', status: 'error' };
    const competing = mode.endsWith('active')
      ? { ...failed, status: 'completed', tracking_number: 'stale', label_download: { pdf: 'https://labels.example/stale.pdf' } }
      : { ...failed, label_id: 'new', ...(mode === 'same-date' ? { created_at: new Date(stored.purchasedAt).toISOString() } : {}) };
    let lists = 0;
    let charges = 0;
    const providerFetch: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/old') return Response.json(failed);
      if (pathname === '/v2/labels') {
        lists += 1;
        return Response.json({ labels: lists === 2 || mode === 'stale-active' ? [competing, failed] : [failed] });
      }
      if (pathname === '/v2/shipments/shipment-1') {
        return Response.json({ shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}] });
      }
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      charges += 1;
      throw new Error('Unexpected purchase');
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {
        ...LABEL_PURCHASE_BODY, reviewedError: { shipmentId: stored.shipmentId, labelId: stored.labelId },
      }),
      order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(charges, 0, mode);
    assert.equal(response.status, 200, mode);
    const payload = await response.json() as { label: { labelId: string; status: string }; labelDownloadUrl?: string };
    assert.equal(payload.label.status, 'error');
    assert.equal(payload.label.labelId, mode.endsWith('active') ? 'old' : 'new');
    assert.equal(payload.labelDownloadUrl, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal(order.station().labelPurchase, undefined);
  }
});

test('checking the same errored label during rate lookup preserves the live purchase claim and quote', async t => {
  for (const mode of ['valid', 'expired']) {
    const order = purchaseOrder(t);
    const label = { labelId: 'failed', shipmentId: 'shipment-1', status: 'error', purchasedAt: NOW_MS - 60_000 };
    const failed = {
      label_id: label.labelId, shipment_id: label.shipmentId, status: label.status,
      created_at: new Date(label.purchasedAt).toISOString(),
    };
    await order.patch({ shipstation: { ...order.station(), label, ratesUpdatedAt: NOW_MS } });
    const quotedRates = order.station().rateQuotes;
    let checkResponse: Response | undefined;
    let checked: CommerceDocumentData | undefined;
    let charges = 0;
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') return Response.json(failed);
      if (pathname === '/v2/labels') return Response.json({ labels: [failed] });
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      if (pathname === '/v2/rates/rate-1') {
        assert.equal(init?.method, 'GET');
        checkResponse = (await handleProfileWriteRequest(
          request(FULFILLMENT_SHIPSTATION_LABEL_PATH, { deliveryId: 7, dropId: 'card_nft_2' }),
          order.env, FULFILLMENT_SHIPSTATION_LABEL_PATH, {}, d1Dependencies(providerFetch, { nowMs: () => NOW_MS + 2_000 }),
        )).response;
        checked = order.station();
        return Response.json({ ...SHIPSTATION_RATE, ship_date: mode === 'valid' ? '2026-08-18' : '2026-08-17' });
      }
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      assert.equal(init?.method, 'POST');
      charges++;
      return Response.json({ label_id: 'new', shipment_id: 'shipment-1', status: 'completed' });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, retryPurchase),
      order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(checkResponse?.status, 200);
    const status = await checkResponse.json() as { purchaseUnknown?: boolean; canRetryLabel?: boolean };
    assert.equal(status.purchaseUnknown, true);
    assert.equal(status.canRetryLabel, undefined);
    assert.partialDeepStrictEqual(checked?.labelPurchase, { status: 'purchasing', requestId: LABEL_PURCHASE_BODY.requestId });
    assert.deepEqual(checked?.rateQuotes, quotedRates);
    assert.equal(charges, mode === 'valid' ? 1 : 0);
    if (mode === 'valid') {
      assert.equal(response.status, 200);
      assert.equal(purchaseState(order), undefined);
      assert.partialDeepStrictEqual(order.station().label, { labelId: 'new', status: 'completed' });
    } else {
      assert.equal(response.status, 409);
      assert.match(await response.text(), /Refresh rates/);
      assert.equal(purchaseState(order)?.status, 'failed');
    }
  }
});

test('ShipStation rechecks the shipment and local quote after a concurrent label check', async t => {
  for (const change of ['label_purchased', 'removed', 'repriced', 'provider-repriced']) {
    const order = purchaseOrder(t);
    const label = { labelId: 'failed', shipmentId: 'shipment-1', status: 'error' };
    await order.patch({ shipstation: { ...order.station(), label } });
    let checks = 0;
    let charges = 0;
    const providerFetch: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') return Response.json({ label_id: 'failed', shipment_id: 'shipment-1', status: 'error' });
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/shipments/shipment-1') {
        const blocked = ++checks === 2 && change === 'label_purchased';
        return Response.json({ ...pendingShipment, shipment_status: blocked ? 'label_purchased' : 'pending' });
      }
      if (pathname === '/v2/rates/rate-1') {
        if (change === 'provider-repriced') {
          return Response.json({ ...SHIPSTATION_RATE, shipping_amount: { currency: 'usd', amount: 11 } });
        }
        if (change !== 'label_purchased') {
          const rateQuotes = change === 'removed' ? [] : [
            { rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: { currency: 'usd', amount: 11 } },
          ];
          await order.patch({ shipstation: { ...order.station(), rateQuotes } });
        }
        return Response.json(SHIPSTATION_RATE);
      }
      charges++;
      throw new Error('Unexpected purchase');
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, retryPurchase),
      order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch),
    );
    await assertPurchaseError(response, change === 'label_purchased' ? 'check-status' : 'refresh-rates');
    assert.equal(charges, 0);
    assert.equal(purchaseState(order)?.status, 'failed');
    assert.deepEqual(order.station().label, label);
  }
});

test('ShipStation discovering an error during an uncertain purchase cannot authorize a new charge', async t => {
  const order = purchaseOrder(t);
  const previous = { status: 'unknown', requestId: 'original-claim' };
  await order.patch({ shipstation: { ...order.station(), labelPurchase: previous } });
  const providerFetch: typeof fetch = async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels');
    return Response.json({ labels: [{ label_id: 'failed', shipment_id: 'shipment-1', status: 'error' }] });
  };
  const { response } = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
    order.env, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, {}, d1Dependencies(providerFetch),
  );
  assert.match((await assertPurchaseError(response, 'check-status')).message, /Check purchase status/);
  assert.deepEqual(order.station().labelPurchase, previous);
});

test('ShipStation label purchase route records definite failures and unresolved ambiguous purchases safely', async t => {
  for (const mode of [
    'definite',
    'ambiguous',
    'missing-status',
    'unsupported-status',
    'missing-status-voided',
    'unsupported-status-voided',
  ] as const) {
    const order = purchaseOrder(t);
    let labelListCalls = 0;
    const providerFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      if (url.pathname === '/v2/labels') {
        labelListCalls += 1;
        return Response.json({ labels: [] });
      }
      if (url.pathname === '/v2/rates/rate-1') {
        return mode === 'definite'
          ? Response.json({ errors: [{ error_code: 'invalid_rate', message: 'Private 100 Main St' }] }, { status: 400 })
          : Response.json(SHIPSTATION_RATE);
      }
      if (url.pathname === '/v2/labels/rates/rate-1') {
        if (mode === 'ambiguous') throw new TypeError('Private 100 Main St');
        return Response.json({
          label_id: 'label-1',
          shipment_id: 'shipment-1',
          ...(mode.startsWith('unsupported-status') ? { status: 'queued' } : {}),
          ...(mode.endsWith('-voided') ? { voided: true } : {}),
        });
      }
      return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
    };
    const result = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
      order.env,
      FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
      {},
      d1Dependencies(providerFetch),
    );
    assert.equal(result.response.status, 409, mode);
    const payload = await result.response.json() as { error: { code: string; message: string } };
    assert.equal(payload.error.code, mode === 'definite' ? 'failed-precondition' : 'aborted');
    assert.doesNotMatch(JSON.stringify(payload), /100 Main St|Private/);
    if (mode !== 'definite') {
      assert.match(payload.error.message, /Check purchase status or open ShipStation/);
      assert.equal(labelListCalls, 2);
    }
    const state = purchaseState(order);
    assert.equal(state?.status, mode === 'definite' ? 'failed' : 'unknown');
    assert.doesNotMatch(state?.lastError ?? '', /100 Main St|Private/);
  }
});

test('ShipStation purchase failures retain safe provider diagnostics after a successful retry', async t => {
  for (const stage of ['label lookup', 'rate lookup', 'label purchase'] as const) {
    const order = purchaseOrder(t);
    let reject = true;
    const logs: string[] = [];
    const providerFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      const currentStage = url.pathname === '/v2/labels' ? 'label lookup'
        : url.pathname === '/v2/rates/rate-1' ? 'rate lookup' : 'label purchase';
      if (reject && currentStage === stage) {
        return Response.json({
          request_id: 'provider-request-123',
          errors: [{
            error_code: 'unspecified',
            error_type: 'validation',
            error_source: 'carrier',
            field_name: 'ship_to.phone',
            message: 'Invalid phone for Private 100 Main St Bearer secret-token shipstation-api-key',
            field_value: 'private-phone',
          }],
        }, { status: 400 });
      }
      if (currentStage === 'label lookup') return Response.json({ labels: [] });
      if (currentStage === 'rate lookup') return Response.json(SHIPSTATION_RATE);
      assert.equal(url.pathname, '/v2/labels/rates/rate-1');
      return Response.json({ label_id: 'label-1', shipment_id: 'shipment-1', status: 'completed' });
    };
    const run = (requestId: string) => handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, { ...LABEL_PURCHASE_BODY, requestId }),
      order.env,
      FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
      {},
      d1Dependencies(providerFetch),
    );
    const originalConsoleError = console.error;
    console.error = (...values: unknown[]) => logs.push(values.map(String).join(' '));
    try {
      const failed = await run(LABEL_PURCHASE_BODY.requestId);
      assert.equal(failed.response.status, 409, stage);
      const payload = await failed.response.json() as { error: { message: string } };
      assert.match(payload.error.message, /phone/i);
      assert.ok(payload.error.message.includes(stage));
      assert.match(payload.error.message, /HTTP 400/);
      assert.match(payload.error.message, /provider-request-123/);
      assert.doesNotMatch(JSON.stringify(payload), /Private|100 Main|secret-token|shipstation-api-key|private-phone/);
      assert.equal(logs.length, 1);
      const diagnostic = JSON.parse(logs[0]);
      assert.equal(diagnostic.event, 'fulfillment_shipstation_label_purchase_failed');
      assert.equal(diagnostic.deliveryId, 7);
      assert.equal(diagnostic.dropId, 'card_nft_2');
      assert.equal(diagnostic.shipmentId, 'shipment-1');
      assert.equal(diagnostic.rateId, 'rate-1');
      assert.equal(diagnostic.purchaseRequestId, LABEL_PURCHASE_BODY.requestId);
      assert.equal(diagnostic.purchaseAttempted, stage === 'label purchase');
      assert.equal(diagnostic.provider.requestId, 'provider-request-123');
      assert.equal(diagnostic.provider.status, 400);
      assert.equal(diagnostic.provider.operation, stage === 'rate lookup' ? 'selected rate lookup' : stage);
      assert.equal(diagnostic.provider.errors[0].source, 'carrier');
      reject = false;
      const success = await run('6ba7b811-9dad-11d1-80b4-00c04fd430c8');
      assert.equal(success.response.status, 200, stage);
      const shipstation = order.station();
      assert.equal(shipstation.labelPurchase, undefined);
      assert.equal((shipstation.label as { labelId: string }).labelId, 'label-1');
      assert.equal(logs.length, 1);
      assert.doesNotMatch(logs[0], /Private|100 Main|Bearer|secret-token|shipstation-api-key|private-phone/);
    } finally {
      console.error = originalConsoleError;
    }
  }
});

function interruptedPurchase(t: TestContext, listed: string[], otherRateId?: string) {
  const order = purchaseOrder(t);
  const createdAt = NOW_MS - 5000;
  const providerLabel = (id: string) => ({
    label_id: id, shipment_id: 'shipment-1', status: 'completed', tracking_number: id.toUpperCase(),
    rate_id: id === 'paid' ? undefined : otherRateId,
    label_download: { pdf: `https://labels.example/${id}.pdf` },
  });
  const state = {
    charges: 0, scans: 0, lookups: [] as string[],
    nowMs: NOW_MS, keepFailingWrites: false,
    verify: (): Response | Promise<Response> => Response.json(providerLabel('paid')),
  };
  const invoke = (
    path: typeof FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH | typeof FULFILLMENT_SHIPSTATION_LABEL_PATH |
      typeof FULFILLMENT_SHIPSTATION_RATES_PATH,
    confirmLabel?: GetFulfillmentShipStationLabelRequest['confirmLabel'],
  ) => {
    const req = request(path, path === FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH ? LABEL_PURCHASE_BODY : {
      deliveryId: 7, dropId: 'card_nft_2', confirmLabel,
    });
    if (path === FULFILLMENT_SHIPSTATION_LABEL_PATH) req.headers.set('X-Mons-Order-Tracking', '2');
    return handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') {
        state.scans++;
        return Response.json({ labels: state.charges ? listed.map(providerLabel) : [] });
      }
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      if (pathname === '/v2/labels/rates/rate-1') {
        state.charges++;
        order.beforeWrite = () => {
          if (!state.keepFailingWrites) order.beforeWrite = undefined;
          throw new Error('D1 unavailable');
        };
        return Response.json({
          label_id: 'paid', shipment_id: 'shipment-1', status: 'processing', created_at: new Date(createdAt).toISOString(),
          shipment_cost: SHIPSTATION_RATE.shipping_amount,
        });
      }
      const id = pathname.split('/').at(-1)!;
      state.lookups.push(id);
      if (id === 'previous') return Response.json({}, { status: 404 });
      return id === 'paid' ? state.verify() : Response.json(providerLabel(id));
    }, { nowMs: () => state.nowMs }));
  };
  return { order, state, invoke, createdAt };
}

test('recovery verifies the paid ID even if the listing puts another label first or omits the purchase', async t => {
  for (const listed of [['other', 'paid'], ['paid', 'other'], ['other'], []]) {
    const { order, state, invoke, createdAt } = interruptedPurchase(t, listed);
    const { response } = await invoke(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH);
    assert.equal(response.status, 200);
    assert.equal(state.charges, 1);
    assert.equal(state.scans, 2);
    assert.deepEqual(state.lookups, ['paid']);
    assert.partialDeepStrictEqual(await response.json(), {
      alreadyPurchased: false, labelDownloadUrl: 'https://labels.example/paid.pdf',
      label: { labelId: 'paid', status: 'completed', trackingNumber: 'PAID' },
    });
    assert.partialDeepStrictEqual(order.station().label, {
      labelId: 'paid', purchasedBy: OWNER, providerCreatedAt: createdAt,
      rateId: LABEL_PURCHASE_BODY.rateId, totalCost: SHIPSTATION_RATE.shipping_amount,
    });
    assert.equal(purchaseState(order), undefined);
  }
});

test('an unavailable paid label stays bound to the purchase across later lookups, rates and purchase retries', async t => {
  const { order, state, invoke, createdAt } = interruptedPurchase(t, ['other']);
  const paid = { label_id: 'paid', shipment_id: 'shipment-1', status: 'completed' };
  const purchase = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const lookup = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  state.verify = () => Response.json({}, { status: 503 });
  await assertPurchaseError((await invoke(purchase)).response, 'check-status');
  assert.partialDeepStrictEqual(purchaseState(order), {
    status: 'unknown', requestId: LABEL_PURCHASE_BODY.requestId, acceptedLabel: { labelId: 'paid', shipmentId: 'shipment-1' },
  });
  state.verify = () => Response.json({ errors: [{ error_code: 'rate_expired' }] }, { status: 400 });
  await assertPurchaseError((await invoke(purchase)).response, 'check-status');
  for (const [path, result] of [
    [lookup, () => Response.json({}, { status: 404 })],
    [FULFILLMENT_SHIPSTATION_RATES_PATH, () => Response.json({ ...paid, shipment_id: 'wrong-shipment' })],
    [purchase, () => Response.json({ ...paid, label_id: 'other' })],
    [purchase, () => Response.json({ ...paid, status: 'error', tracking_number: 'ERROR' })],
  ] as const) {
    state.verify = result;
    const { response } = await invoke(path);
    assert.equal(response.ok, false);
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal(purchaseState(order)?.status, 'unknown');
  }
  state.verify = () => Response.json({ ...paid, tracking_number: 'CONFIRMED' });
  const { response } = await invoke(lookup);
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), {
    label: { labelId: 'paid', purchasedBy: OWNER, purchasedAt: createdAt, trackingNumber: 'CONFIRMED',
      rateId: LABEL_PURCHASE_BODY.rateId, totalCost: SHIPSTATION_RATE.shipping_amount },
  });
  assert.equal(purchaseState(order), undefined);
  assert.equal(state.scans, 2);
  assert.deepEqual(state.lookups, Array(7).fill('paid'));
  assert.equal(state.charges, 1);
});

test('only a confirmed void allows recovery to move on from the paid ID', async t => {
  const { order, state, invoke } = interruptedPurchase(t, ['other']);
  const purchase = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  state.verify = () => Response.json({}, { status: 503 });
  assert.equal((await invoke(purchase)).response.status, 409);
  state.verify = () => Response.json({ label_id: 'paid', shipment_id: 'shipment-1', status: 'voided' });
  assert.equal((await invoke(purchase)).response.status, 409);
  assert.deepEqual(order.station().voidedLabelIds, ['paid']);
  assert.equal(purchaseState(order)?.status, 'unknown');
  const { response } = await invoke(purchase);
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), { alreadyPurchased: true, label: { labelId: 'other' } });
  const label = order.station().label as CommerceDocumentData;
  assert.equal(label.purchasedBy, undefined);
  assert.equal(label.rateId, undefined);
  assert.equal(label.totalCost, undefined);
  assert.equal(state.charges, 1);
  assert.deepEqual(state.lookups, ['paid', 'paid', 'other']);
});

test('a failed recovery write retries the paid identity without another provider request', async t => {
  const { order, state, invoke } = interruptedPurchase(t, ['other']);
  let attempts = 0;
  state.verify = () => {
    order.beforeWrite = () => {
      if (++attempts === 1) throw new Error('D1 unavailable');
    };
    return Response.json({}, { status: 404 });
  };
  const { response } = await invoke(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH);
  assert.equal(response.status, 409);
  assert.equal(attempts, 2);
  assert.equal(state.charges, 1);
  assert.deepEqual(state.lookups, ['paid']);
  assert.partialDeepStrictEqual(purchaseState(order), { status: 'unknown', acceptedLabel: { labelId: 'paid' } });
  assert.equal(order.station().label, undefined);
  assert.equal(order.station().rateQuotes, undefined);
});

async function lostPurchase(t: TestContext, listed: string[], otherRateId?: string) {
  const fixture = interruptedPurchase(t, listed, otherRateId);
  const { order, state, invoke } = fixture;
  state.keepFailingWrites = true;
  assert.equal((await invoke(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH)).response.status, 409);
  assert.deepEqual(state.lookups, ['paid']);
  assert.equal(purchaseState(order)?.status, 'purchasing');
  order.beforeWrite = undefined;
  return fixture;
}

test('a purchase that lost every post-charge write stays unresolved after the claim expires', async t => {
  const purchase = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const lookup = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const rates = FULFILLMENT_SHIPSTATION_RATES_PATH;
  for (const [first, candidates, otherRateId] of [
    [lookup, ['other', 'paid'], 'rate-2'],
    [rates, ['other'], LABEL_PURCHASE_BODY.rateId],
    [purchase, ['other'], undefined],
    [lookup, [], LABEL_PURCHASE_BODY.rateId],
  ] as const) {
    const listed = [...candidates];
    const { order, state, invoke } = await lostPurchase(t, listed, otherRateId);
    state.nowMs += 120_001;
    for (const path of [first, lookup, rates, purchase] as const) {
      const { response } = await invoke(path);
      assert.equal(response.status, path === purchase ? 409 : 200, path);
      const body = await response.json() as CommerceDocumentData;
      if (path !== purchase) assert.equal(body.purchaseUnknown, true);
      if (path === rates) assert.deepEqual(body.rates, []);
      assert.equal(body.label, undefined);
      assert.equal(body.labelDownloadUrl, undefined);
      assert.equal(order.station().label, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      assert.equal(purchaseState(order)?.requestId, LABEL_PURCHASE_BODY.requestId);
      assert.equal(state.charges, 1);
      if (!listed.length) {
        assert.equal(purchaseState(order)?.status, 'unknown');
        listed.push('other');
      }
    }
  }
});

async function reviewLostPurchase(t: TestContext) {
  const { order, state, invoke } = await lostPurchase(t, ['other']);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  state.nowMs += 120_001;
  const { response } = await invoke(path);
  assert.equal(response.status, 200);
  const orderVersion = (await order.repository.get(order.key))!.version;
  assert.partialDeepStrictEqual(await response.json(), {
    purchaseUnknown: true, canConfirmLabel: true, fulfillmentTrackingVersion: orderVersion,
  });
  assert.equal(purchaseState(order)?.status, 'unknown');
  const confirm = async (shipmentId = 'shipment-1') =>
    (await invoke(path, { labelId: 'paid', shipmentId, orderVersion })).response;
  state.lookups.length = 0;
  return { order, state, confirm, invoke };
}

test('legacy label lookups preserve their response shape but cannot confirm a purchase', async t => {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const shipmentId = 'shipment-1';
  const order = orderFixture(t, { shipstation: { shipmentId, labelPurchase: { status: 'unknown' } } });
  const before = await order.repository.get(order.key);
  const confirmLabel = { labelId: 'paid', shipmentId, orderVersion: before!.version };
  const provider = t.mock.fn(async () => Response.json({ label_id: 'paid', shipment_id: shipmentId, status: 'completed' }));
  for (const protocol of [undefined, '1']) {
    const invoke = async (confirm: boolean) => {
      const req = request(path, { dropId: 'card_nft_2', deliveryId: 7, ...(confirm && { confirmLabel }) });
      if (protocol) req.headers.set('X-Mons-Order-Tracking', protocol);
      return (await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(provider))).response;
    };
    const lookup = await invoke(false);
    assert.equal(lookup.status, 200);
    assert.deepEqual(await lookup.json(), {
      deliveryId: 7, shipmentId, purchaseUnknown: true, ...(protocol && { fulfillmentTrackingCode: null }),
    });
    const rejected = await invoke(true);
    assert.equal(rejected.status, 400);
    assert.partialDeepStrictEqual(await rejected.json(), { error: { code: 'invalid-argument' } });
    assert.equal(provider.mock.callCount(), 0);
    assert.deepEqual(await order.repository.get(order.key), before);
  }
});

test('staff confirmation verifies the submitted label ID even when the shipment lists only another label', async t => {
  const { order, state, confirm } = await reviewLostPurchase(t);
  const response = await confirm();
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), {
    label: { labelId: 'paid', trackingNumber: 'PAID' }, labelDownloadUrl: 'https://labels.example/paid.pdf',
    fulfillmentTrackingVersion: (await order.repository.get(order.key))!.version,
  });
  assert.partialDeepStrictEqual(order.station().label, { labelId: 'paid', trackingNumber: 'PAID' });
  assert.equal(purchaseState(order), undefined);
  assert.equal((await confirm()).ok, false);
  assert.deepEqual(state.lookups, ['paid']);
  assert.equal(state.charges, 1);
});

test('an unavailable previous void cannot block confirmation of a purchase after an outage', async t => {
  const { order, state, invoke } = await lostPurchase(t, ['other']);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const shipmentId = 'shipment-1';
  const previous = { labelId: 'previous', shipmentId, status: 'voided', trackingNumber: 'OLD', carrierCode: 'usps' };
  await order.patch({ 'shipstation.label': previous, fulfillmentTrackingCode: 'OLD' });
  state.nowMs += 120_001;
  const { response } = await invoke(path);
  assert.equal(response.status, 200);
  const orderVersion = (await order.repository.get(order.key))!.version;
  assert.partialDeepStrictEqual(await response.json(), {
    purchaseUnknown: true, canConfirmLabel: true, fulfillmentTrackingCode: null, fulfillmentTrackingVersion: orderVersion,
  });
  const result = await invoke(path, { labelId: 'paid', shipmentId, orderVersion });
  assert.equal(result.response.status, 200);
  assert.deepEqual(state.lookups, ['paid', 'paid']);
  assert.deepEqual(order.station().voidedLabelIds, ['previous']);
  assert.partialDeepStrictEqual(order.station().label, { labelId: 'paid' });
  assert.equal(state.charges, 1);
});

test('staff confirmation requires the reviewed version and shipment through the final write', async t => {
  const { order, state, confirm } = await reviewLostPurchase(t);
  assert.equal((await confirm('different-shipment')).ok, false);
  assert.deepEqual(state.lookups, []);
  const verify = state.verify;
  state.verify = async () => {
    await order.patch({ concurrentEdit: true });
    return verify();
  };
  assert.equal((await confirm()).status, 409);
  state.verify = verify;
  assert.equal((await confirm()).status, 409);
  assert.deepEqual(state.lookups, ['paid']);
  assert.equal(purchaseState(order)?.status, 'unknown');
  assert.equal(order.station().label, undefined);
  assert.equal(state.charges, 1);
});

test('staff confirmation rejects inactive, return and conflicting provider labels', async t => {
  for (const conflict of [
    { label_id: 'other' }, { shipment_id: 'other' }, { rate_id: 'other' },
    { is_return_label: true }, { status: 'error' }, { voided: true },
  ]) {
    const { order, state, confirm } = await reviewLostPurchase(t);
    state.verify = () => Response.json({
      label_id: 'paid', shipment_id: 'shipment-1', status: 'completed', tracking_number: 'STALE', ...conflict,
    });
    assert.equal((await confirm()).ok, false, JSON.stringify(conflict));
    assert.deepEqual(state.lookups, ['paid']);
    assert.equal(purchaseState(order)?.status, 'unknown');
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal(state.charges, 1);
  }
});

test('a void seen during staff confirmation survives a stale active response and a fresh review', async t => {
  const { order, state, confirm, invoke } = await reviewLostPurchase(t);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const active = state.verify;
  state.verify = () => Response.json({ label_id: 'paid', shipment_id: 'shipment-1', status: 'voided' });
  assert.equal((await confirm()).status, 409);
  assert.deepEqual(order.station().voidedLabelIds, ['paid']);
  state.verify = active;
  assert.equal((await confirm()).status, 409);
  const { response } = await invoke(path);
  const review = await response.json() as { canConfirmLabel: boolean; fulfillmentTrackingVersion: number };
  assert.equal(review.canConfirmLabel, true);
  const fresh = await invoke(path, { labelId: 'paid', shipmentId: 'shipment-1', orderVersion: review.fulfillmentTrackingVersion });
  assert.equal(fresh.response.status, 409);
  assert.deepEqual(state.lookups, ['paid']);
  assert.equal(state.scans, 2);
  assert.equal(state.charges, 1);
  assert.equal(order.station().label, undefined);
  assert.equal(purchaseState(order)?.status, 'unknown');
});

test('staff confirmation cannot override a live or unchecked purchase or a saved paid identity', async t => {
  for (const mode of ['live', 'expired', 'accepted']) {
    const { order, state, invoke } = interruptedPurchase(t, ['other']);
    state.keepFailingWrites = mode !== 'accepted';
    if (mode === 'accepted') state.verify = () => Response.json({}, { status: 503 });
    assert.equal((await invoke(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH)).response.status, 409);
    order.beforeWrite = undefined;
    if (mode === 'expired') state.nowMs += 120_001;
    const before = purchaseState(order);
    if (mode === 'accepted') assert.partialDeepStrictEqual(before, { status: 'unknown', acceptedLabel: { labelId: 'paid' } });
    else assert.equal(before?.status, 'purchasing');
    const { response } = await invoke(FULFILLMENT_SHIPSTATION_LABEL_PATH, {
      labelId: 'other', shipmentId: 'shipment-1', orderVersion: (await order.repository.get(order.key))!.version,
    });
    assert.equal(response.ok, false);
    assert.deepEqual(state.lookups, ['paid']);
    assert.deepEqual(purchaseState(order), before);
    assert.equal(order.station().label, undefined);
    assert.equal(state.charges, 1);
  }
});

test('ShipStation label purchase stays unknown after a successful charge and repeated Commerce conflicts', async t => {
  const order = purchaseOrder(t);
  const committedStatuses: (string | undefined)[] = [];
  order.afterWrite = () => { committedStatuses.push(purchaseState(order)?.status); };
  let purchaseCalls = 0;
  let persistenceConflicts = 0;
  const providerFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/labels/charged-label') {
      order.beforeWrite = undefined;
      return Response.json({}, { status: 503 });
    }
    if (url.pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (url.pathname === '/v2/labels/rates/rate-1') {
      purchaseCalls += 1;
      order.beforeWrite = () => order.patch({ competingWrite: ++persistenceConflicts });
      return Response.json({
        label_id: 'charged-label',
        shipment_id: 'shipment-1',
        status: 'completed',
      });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
    order.env,
    FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
    {},
    d1Dependencies(providerFetch, { timeoutMs: 2_000 }),
  );
  assert.equal(result.response.status, 409);
  const payload = await result.response.json() as { error: { code: string; message: string } };
  assert.equal(payload.error.code, 'aborted');
  assert.match(payload.error.message, /Check purchase status or open ShipStation/);
  assert.equal(purchaseCalls, 1);
  assert.ok(persistenceConflicts > 1);
  assert.deepEqual(committedStatuses, ['purchasing', 'purchasing', 'unknown']);
});

test('ShipStation label purchase timeout uses a fresh cleanup signal and stores unknown', async t => {
  const order = purchaseOrder(t);
  let chargedPostStarted = false;
  let chargedPostAborted = false;
  const deferred: Promise<unknown>[] = [];
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (url.pathname === '/v2/labels/rates/rate-1') {
      chargedPostStarted = true;
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        const abort = () => {
          chargedPostAborted = true;
          reject(signal?.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal?.addEventListener('abort', abort, { once: true });
        if (signal?.aborted) abort();
      });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
    order.env,
    FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
    {},
    d1Dependencies(providerFetch, {
      defer: (promise) => { deferred.push(promise); },
      timeoutMs: 75,
    }),
  );
  assert.equal(chargedPostStarted, true);
  assert.equal(chargedPostAborted, true);
  assert.equal(result.response.status, 504);
  assert.equal(
    (await result.response.json() as { error: { code: string } }).error.code,
    'deadline-exceeded',
  );
  assert.equal(deferred.length, 1);
  await assert.rejects(
    deferred[0],
    (error: unknown) => error instanceof ProfileReadError && error.code === 'aborted',
  );
  assert.equal(purchaseState(order)?.status, 'unknown');
});

test('ShipStation label purchase disconnect releases its claim after a cleanup conflict', async t => {
  const order = purchaseOrder(t);
  const client = new AbortController();
  const abortReason = new DOMException('Client disconnected', 'AbortError');
  let cleanupCommitAttempts = 0;
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/rates/rate-1') {
      order.beforeWrite = () => {
        if (++cleanupCommitAttempts === 1) return order.patch({ competingWrite: true });
      };
      client.abort(abortReason);
      throw init?.signal?.reason ?? abortReason;
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const disconnectedRequest = new Request(
    `https://api.mons.shop${FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' },
      body: JSON.stringify(LABEL_PURCHASE_BODY),
      signal: client.signal,
    },
  );
  await assert.rejects(
    handleProfileWriteRequest(
      disconnectedRequest,
      order.env,
      FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
      {},
      d1Dependencies(providerFetch, { timeoutMs: 2_000 }),
    ),
    (error) => error === abortReason,
  );
  assert.equal(cleanupCommitAttempts, 2);
  assert.equal(purchaseState(order)?.status, 'failed');
});

test('ShipStation label purchase disconnect saves an ambiguous charge for review before rethrowing cancellation', async t => {
  const order = purchaseOrder(t);
  const client = new AbortController();
  const reason = new DOMException('Client disconnected', 'AbortError');
  let cleanupWrites = 0;
  order.afterWrite = () => { if (client.signal.aborted) cleanupWrites++; };
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') {
      assert.equal(client.signal.aborted, false);
      return Response.json({ labels: [] });
    }
    if (url.pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (url.pathname === '/v2/labels/rates/rate-1') {
      client.abort(reason);
      throw init?.signal?.reason ?? reason;
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const disconnectedRequest = new Request(
    `https://api.mons.shop${FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH}`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://mons.shop' },
      body: JSON.stringify(LABEL_PURCHASE_BODY),
      signal: client.signal,
    },
  );

  await assert.rejects(
    handleProfileWriteRequest(
      disconnectedRequest,
      order.env,
      FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
      {},
      d1Dependencies(providerFetch, { timeoutMs: 2_000 }),
    ),
    (error) => error === reason,
  );
  assert.equal(cleanupWrites, 1);
  assert.equal(purchaseState(order)?.status, 'unknown');
});

test('ShipStation label purchase cleanup failure keeps the claim blocked and logs only safe metadata', async t => {
  const order = purchaseOrder(t);
  const logs: string[] = [];
  const providerFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (url.pathname === '/v2/labels/rates/rate-1') {
      order.afterRead = () => { throw new Error('Private 100 Main St Bearer secret-token'); };
      throw new TypeError('Private 100 Main St Bearer secret-token shipstation-api-key');
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const originalConsoleError = console.error;
  console.error = (...values: unknown[]) => logs.push(values.map(String).join(' '));
  try {
    const result = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
      order.env,
      FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
      {},
      d1Dependencies(providerFetch, { timeoutMs: 2_000 }),
    );
    assert.equal(result.response.status, 409);
    const payload = await result.response.json() as { error: { code: string; message: string } };
    assert.equal(payload.error.code, 'aborted');
    assert.match(payload.error.message, /Check purchase status or open ShipStation/);
  } finally {
    console.error = originalConsoleError;
  }
  order.afterRead = undefined;
  assert.equal(purchaseState(order)?.status, 'purchasing');
  assert.match(logs.join('\n'), /fulfillment_shipstation_label_purchase_cleanup_failed/);
  assert.doesNotMatch(logs.join('\n'), /Private|100 Main|Bearer|secret-token|shipstation-api-key/);
});

test('an ambiguous charge retains every void confirmed before submission and skips further discovery', async t => {
  for (const firstSeen of [1, 2, 3]) {
    const order = purchaseOrder(t);
    await order.patch({ shipstation: { ...order.station(), voidedLabelIds: ['retired'] } });
    const candidate = { label_id: 'candidate', shipment_id: 'shipment-1', status: 'completed',
      tracking_number: 'VOID', label_download: { pdf: 'https://labels.example/void.pdf' } };
    let scans = 0;
    let verifications = 0;
    let charges = 0;
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY),
      order.env, path, {}, d1Dependencies(async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') {
          scans++;
          return Response.json({ labels: scans < firstSeen ? [] : scans === firstSeen && scans < 3
            ? [{ ...candidate, label_id: 'retired' }, candidate] : [candidate] });
        }
        if (pathname === '/v2/labels/candidate') {
          verifications++;
          return Response.json({ ...candidate, voided: true });
        }
        if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
        if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
        assert.equal(pathname, '/v2/labels/rates/rate-1');
        charges++;
        return Response.json({}, { status: 503 });
      }));
    assert.equal(response.status, 409);
    assert.equal(scans, 2);
    assert.equal(verifications, firstSeen <= 2 ? 1 : 0);
    assert.equal(charges, 1);
    assert.deepEqual(order.station().voidedLabelIds, firstSeen <= 2 ? ['retired', 'candidate'] : ['retired']);
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal(purchaseState(order)?.status, 'unknown');
  }
});

for (const action of ['rate refresh', 'duplicate purchase', 'purchase with a new ID']) {
  test(`a concurrent ${action} cannot adopt a label while a fresh purchase is in flight`, async t => {
    const order = purchaseOrder(t);
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const rates = action === 'rate refresh';
    const concurrentPath = rates ? FULFILLMENT_SHIPSTATION_RATES_PATH : path;
    const body = rates ? { deliveryId: 7, dropId: 'card_nft_2' } : {
      ...LABEL_PURCHASE_BODY, requestId: action === 'duplicate purchase' ? LABEL_PURCHASE_BODY.requestId : crypto.randomUUID(),
    };
    const stale = { label_id: 'void', shipment_id: 'shipment-1', status: 'completed', tracking_number: 'STALE' };
    const concurrentCalls: string[] = [];
    let concurrent: Response | undefined;
    let duringPurchase: CommerceDocumentData | undefined;
    let charges = 0;
    const providerFetch: typeof fetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      charges++;
      concurrent = (await handleProfileWriteRequest(
        request(concurrentPath, body), order.env, concurrentPath, {}, d1Dependencies(async nested => {
          const url = new URL(String(nested));
          concurrentCalls.push(url.pathname);
          return Response.json(url.pathname === '/v2/labels' ? { labels: [stale] } : stale);
        }, { nowMs: () => NOW_MS + 1_000 }),
      )).response;
      duringPurchase = order.station();
      return Response.json({ ...stale, voided: true });
    };
    const purchase = () => handleProfileWriteRequest(
      request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(providerFetch, { timeoutMs: 2_000 }),
    );
    const initial = await purchase();
    assert.deepEqual(concurrentCalls, []);
    assert.equal(concurrent?.status, rates ? 200 : 409);
    if (rates) assert.partialDeepStrictEqual(await concurrent.json(), { rates: [], purchaseUnknown: true });
    assert.partialDeepStrictEqual(duringPurchase?.labelPurchase, { status: 'purchasing', requestId: LABEL_PURCHASE_BODY.requestId });
    assert.equal(duringPurchase?.label, undefined);
    assert.equal(initial.response.status, 409);
    assert.partialDeepStrictEqual(purchaseState(order), { status: 'unknown', requestId: LABEL_PURCHASE_BODY.requestId });
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal((await purchase()).response.status, 409);
    assert.equal(charges, 1);
  });
}

test('a voided purchase records the void without replacing another request’s claim', async t => {
  const order = purchaseOrder(t);
  const newer = { status: 'purchasing', requestId: crypto.randomUUID(), rateId: 'new-rate', claimedAt: NOW_MS };
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
    d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      await order.patch({ 'shipstation.labelPurchase': newer });
      return Response.json({ label_id: 'retired', shipment_id: 'shipment-1', status: 'voided' });
    }));
  assert.equal(response.status, 409);
  assert.deepEqual(purchaseState(order), newer);
  assert.deepEqual(order.station().voidedLabelIds, ['retired']);
});

for (const source of ['retired ID', 'current void', 'concurrent retirement', 'unexpected new ID', 'failed void write',
  'lost acknowledgement', 'legacy adoption']) {
  test(`a paid request returning a voided label stays blocked until a verified replacement (${source})`, async t => {
    const order = purchaseOrder(t);
    const quotedRates = order.station().rateQuotes;
    const label = { labelId: 'void', shipmentId: 'shipment-1', status: 'voided', purchasedAt: NOW_MS - 86_400_000 };
    if (source === 'retired ID') await order.patch({ 'shipstation.voidedLabelIds': [label.labelId] });
    if (source === 'current void') await order.patch({ 'shipstation.label': label });
    const stale = { label_id: label.labelId, shipment_id: label.shipmentId, status: 'completed', tracking_number: 'STALE' };
    const replacement = { ...stale, label_id: 'verified', tracking_number: 'VERIFIED' };
    let charges = 0;
    let writeFailures = 0;
    let resolved = false;
    let now = NOW_MS;
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({
        labels: resolved ? [stale, { ...replacement, tracking_number: 'LISTED' }] : charges ? [stale] : [],
      });
      if (pathname === '/v2/labels/verified') return Response.json(replacement);
      if (pathname === '/v2/labels/void') return Response.json(stale);
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      assert.equal(pathname, '/v2/labels/rates/rate-1');
      assert.equal(init?.method, 'POST');
      charges++;
      if (source === 'concurrent retirement') await order.patch({ 'shipstation.voidedLabelIds': [label.labelId] });
      if (source === 'legacy adoption') {
        await order.patch({
          shipstation: { shipmentId: label.shipmentId, label: { ...label, status: 'completed', trackingNumber: 'STALE' } },
          fulfillmentTrackingCode: 'STALE',
        });
      }
      if (source === 'failed void write' || source === 'lost acknowledgement') {
        const hook = source === 'failed void write' ? 'beforeWrite' : 'afterWrite';
        order[hook] = () => {
          order[hook] = undefined;
          writeFailures++;
          throw new Error('D1 temporarily unavailable');
        };
      }
      return Response.json({
        ...stale, created_at: new Date(label.purchasedAt).toISOString(),
        ...(source === 'unexpected new ID' ? { voided: true } : { status: 'voided' }),
      });
    };
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const purchase = (requestId: string) => handleProfileWriteRequest(
      request(path, { ...LABEL_PURCHASE_BODY, requestId }), order.env, path, {}, d1Dependencies(providerFetch, { nowMs: () => now }),
    );
    const initial = await purchase(LABEL_PURCHASE_BODY.requestId);
    assert.equal(charges, 1);
    assert.equal(writeFailures, Number(source === 'failed void write' || source === 'lost acknowledgement'));
    assert.equal(initial.response.status, 409);
    assert.partialDeepStrictEqual(purchaseState(order), { status: 'unknown', requestId: LABEL_PURCHASE_BODY.requestId });
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal(order.station().rateQuotes, undefined);

    now += 180_000;
    await order.patch({ 'shipstation.rateQuotes': quotedRates });
    const retry = await purchase(crypto.randomUUID());
    assert.equal(retry.response.status, 409);
    assert.equal(charges, 1);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.partialDeepStrictEqual(purchaseState(order), { status: 'unknown', requestId: LABEL_PURCHASE_BODY.requestId });

    resolved = true;
    const checked = await purchase(crypto.randomUUID());
    assert.equal(checked.response.status, 200);
    assert.partialDeepStrictEqual(await checked.response.json(), {
      alreadyPurchased: true, label: { labelId: 'verified', status: 'completed', trackingNumber: 'VERIFIED' },
    });
    assert.equal(charges, 1);
    assert.equal(purchaseState(order), undefined);
    assert.equal(order.read().fulfillmentTrackingCode, 'VERIFIED');
  });
}

test('ShipStation label purchase never adopts a listed label after a lost purchase response', async t => {
  const order = purchaseOrder(t);
  const recovered = { label_id: 'recovered-label', shipment_id: 'shipment-1', status: 'completed' };
  const commits: CommerceDocumentData[] = [];
  order.afterWrite = () => { commits.push(order.station()); };
  let labelListCalls = 0;
  let chargeAttempts = 0;
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') {
      labelListCalls += 1;
      return Response.json({ labels: labelListCalls === 3 ? [{ ...recovered, tracking_number: 'STALE' }] : [] });
    }
    if (url.pathname === '/v2/labels/recovered-label') {
      assert.equal(init?.method, 'GET');
      return Response.json({ ...recovered, tracking_number: 'recovered-tracking' });
    }
    if (url.pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (url.pathname === '/v2/labels/rates/rate-1') {
      chargeAttempts += 1;
      throw new TypeError('connection closed');
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
    order.env,
    FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 409);
  assert.equal(labelListCalls, 2);
  assert.equal(chargeAttempts, 1);
  assert.equal(commits.length, 3);
  assert.partialDeepStrictEqual(commits[0].labelPurchase, { status: 'purchasing', phase: 'preparing' });
  assert.partialDeepStrictEqual(commits[1].labelPurchase, { status: 'purchasing', phase: 'submitting' });
  assert.partialDeepStrictEqual(commits[2].labelPurchase, { status: 'unknown', requestId: LABEL_PURCHASE_BODY.requestId });
  assert.equal(order.station().label, undefined);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('a superseded purchase remembers a void on the second scan without changing the new claim or charging', async t => {
  const order = purchaseOrder(t);
  const replacement = { status: 'purchasing', requestId: 'replacement-request', rateId: 'rate-2', claimedAt: NOW_MS };
  const candidate = { label_id: 'candidate', shipment_id: 'shipment-1', status: 'completed', tracking_number: 'STALE' };
  const calls: string[] = [];
  let scans = 0;
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY),
    order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      if (pathname === '/v2/labels') return Response.json({ labels: ++scans === 1 ? [] : [candidate] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      assert.equal(pathname, '/v2/labels/candidate');
      assert.equal(purchaseState(order)?.requestId, LABEL_PURCHASE_BODY.requestId);
      await order.patch({ shipstation: { ...order.station(), labelPurchase: replacement } });
      return Response.json({ ...candidate, voided: true });
    }));
  assert.deepEqual(calls, ['/v2/labels', '/v2/rates/rate-1', '/v2/labels', '/v2/labels/candidate']);
  assert.equal(response.status, 409);
  assert.deepEqual(order.station().voidedLabelIds, ['candidate']);
  assert.deepEqual(order.station().labelPurchase, replacement);
  assert.equal(order.station().label, undefined);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('ShipStation label purchase route never charges after its Commerce claim is replaced', async t => {
  const order = purchaseOrder(t);
  const replacement = { status: 'purchasing', requestId: 'replacement-request', rateId: 'rate-2' };
  const writeAfterReplacement = t.mock.fn(() => {});
  let purchaseCalls = 0;
  const providerFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/rates/rate-1') {
      await order.patch({ shipstation: { ...order.station(), labelPurchase: replacement } });
      order.beforeWrite = writeAfterReplacement;
      return Response.json(SHIPSTATION_RATE);
    }
    if (url.pathname === '/v2/labels/rates/rate-1') purchaseCalls += 1;
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, LABEL_PURCHASE_BODY),
    order.env,
    FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal((await assertPurchaseError(result.response, 'check-status')).code, 'aborted');
  assert.equal(purchaseCalls, 0);
  assert.equal(writeAfterReplacement.mock.callCount(), 0);
  assert.deepEqual(order.station().labelPurchase, replacement);
});

function purchaseDispatch(t: TestContext) {
  const order = purchaseOrder(t);
  const snapshot = () => order.station().labelPurchase as CommerceDocumentData | undefined;
  const calls: string[] = [];
  const charges: CommerceDocumentData[] = [];
  const purchase = async (options: {
    nowMs?: number;
    requestId?: string;
    signal?: AbortSignal;
    atRate?: () => Promise<void>;
    rateResponse?: Response;
    shipmentResponse?: Response;
    chargeResponse?: Response;
  } = {}) => {
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const body = { ...LABEL_PURCHASE_BODY, requestId: options.requestId ?? LABEL_PURCHASE_BODY.requestId };
    const req = new Request(request(path, body), { signal: options.signal });
    const { response } = await handleProfileWriteRequest(req, order.env, path, {},
      d1Dependencies(async (input, init) => {
        const { pathname } = new URL(String(input));
        calls.push(`${init?.method} ${pathname}`);
        if (pathname === '/v2/labels') return Response.json({ labels: [] });
        if (pathname === '/v2/rates/rate-1') {
          await options.atRate?.();
          return options.rateResponse ?? Response.json(SHIPSTATION_RATE);
        }
        if (pathname === '/v2/shipments/shipment-1') return options.shipmentResponse ?? Response.json(pendingShipment);
        assert.equal(pathname, '/v2/labels/rates/rate-1');
        assert.equal(init?.method, 'POST');
        charges.push(snapshot()!);
        return options.chargeResponse ?? Response.json({ label_id: 'paid', shipment_id: 'shipment-1', status: 'completed' });
      }, { nowMs: () => options.nowMs ?? NOW_MS, timeoutMs: 2_000 }));
    return response;
  };
  const loseAcknowledgement = (phase: 'preparing' | 'submitting', blockCleanup: boolean) => {
    order.afterWrite = () => {
      if (phase === 'submitting' && snapshot()?.phase !== phase) return;
      order.afterWrite = undefined;
      if (blockCleanup) order.beforeWrite = () => { throw new Error('D1 cleanup unavailable'); };
      throw new Error('D1 acknowledgement lost');
    };
  };
  return { order, snapshot, purchase, loseAcknowledgement, calls, charges };
}

test('ShipStation purchase errors prioritize an uncertain charge over the provider’s suggested rate refresh', async t => {
  for (const [status, codes, action] of [
    [400, ['insufficient_funds'], 'review'],
    [400, ['invalid_status'], 'check-status'],
    [400, ['rate_expired'], 'refresh-rates'],
    [503, ['rate_expired'], 'check-status'],
    [503, ['invalid_status', 'rate_expired'], 'check-status'],
  ] as const) {
    const chargeResponse = Response.json({ errors: codes.map(error_code => ({ error_code })) }, { status });
    const { order, purchase, snapshot, charges } = purchaseDispatch(t);
    const quotes = order.station().rateQuotes;
    const error = await assertPurchaseError(await purchase({ chargeResponse }), action);
    assert.equal(error.code, status === 503 ? 'aborted' : 'failed-precondition');
    assert.equal(snapshot()?.status, status === 503 ? 'unknown' : 'failed');
    if (status === 503) assert.deepEqual(order.station().rateQuotes, quotes);
    assert.equal(charges.length, 1);
  }
});

for (const [stage, codes, action] of [
  ['rate lookup', ['rate_expired'], 'refresh-rates'],
  ['label purchase', ['rate_expired'], 'refresh-rates'],
  ['rate lookup', ['rate_expired', 'invalid_status'], 'check-status'],
  ['label purchase', ['invalid_status', 'rate_expired'], 'check-status'],
] as const) {
  test(`rate expiry during ${stage} blocks a replay and a stale tab with a fresh request ID (${codes.join(', ')})`, async t => {
    const { order, purchase, calls, charges } = purchaseDispatch(t);
    const selected = { rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal };
    const other = { ...selected, rateId: 'rate-2' };
    await order.patch({ 'shipstation.rateQuotes': [selected, other] });
    const expired = Response.json({ errors: codes.map(error_code => ({ error_code })) }, { status: 400 });
    const first = await purchase(stage === 'rate lookup' ? { rateResponse: expired } : { chargeResponse: expired });
    await assertPurchaseError(first, action);
    assert.deepEqual(order.station().rateQuotes, [other]);
    const beforeRetry = calls.length;
    await assertPurchaseError(await purchase(), 'refresh-rates');
    await assertPurchaseError(await purchase({ requestId: crypto.randomUUID() }), 'refresh-rates');
    assert.deepEqual(calls.slice(beforeRetry), ['GET /v2/labels', 'GET /v2/labels']);
    assert.equal(charges.length, stage === 'rate lookup' ? 0 : 1);
    assert.deepEqual(order.station().rateQuotes, [other]);
  });
}

for (const [shipment_status, ship_date, action] of [
  ['label_purchased', '2026-08-17', 'check-status'],
  ['label_purchased', '2026-2-01', 'check-status'],
  ['pending', '2026-2-01', 'refresh-rates'],
] as const) test(`a ${shipment_status} shipment dated ${ship_date} requires ${action} and blocks a stale tab`, async t => {
  const { order, purchase, calls, charges } = purchaseDispatch(t);
  const shipmentResponse = Response.json({ ...pendingShipment, shipment_status, ship_date });
  await assertPurchaseError(await purchase({ shipmentResponse }), action);
  assert.equal(purchaseState(order)?.status, 'failed');
  assert.equal(order.station().rateQuotes, undefined);
  const beforeRetry = calls.length;
  await assertPurchaseError(await purchase({ requestId: crypto.randomUUID() }), 'refresh-rates');
  assert.deepEqual(calls.slice(beforeRetry), ['GET /v2/labels']);
  assert.equal(charges.length, 0);
});

test('disconnecting during the second label scan still removes a rate rejected by an earlier lookup', async t => {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const order = purchaseOrder(t);
  const client = new AbortController();
  const reason = new DOMException('Client disconnected', 'AbortError');
  const disconnected = new Request(request(path, LABEL_PURCHASE_BODY), { signal: client.signal });
  const labels = ['a', 'b'].map(label_id => ({ label_id, shipment_id: 'shipment-1', status: 'completed' }));
  let scans = 0;
  const providerFetch: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: ++scans === 2 ? labels : [] });
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (pathname === '/v2/labels/a') return Response.json({ errors: [{ error_code: 'rate_expired' }] }, { status: 400 });
    assert.equal(pathname, '/v2/labels/b');
    client.abort(reason);
    throw init?.signal?.reason ?? reason;
  };
  await assert.rejects(handleProfileWriteRequest(disconnected, order.env, path, {}, d1Dependencies(providerFetch)),
    error => error === reason);
  assert.equal(purchaseState(order)?.status, 'failed');
  assert.equal(order.station().rateQuotes, undefined);
});

test('expiry removes only the rejected rate even when the order has more than 100 quotes', async t => {
  const { order, purchase } = purchaseDispatch(t);
  const quotes = Array.from({ length: 102 }, (_, i) => ({
    rateId: `rate-${i + 1}`, shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal,
  }));
  await order.patch({ 'shipstation.rateQuotes': quotes });
  const rateResponse = Response.json({ errors: [{ error_code: 'rate_expired' }] }, { status: 400 });
  await assertPurchaseError(await purchase({ rateResponse }), 'refresh-rates');
  assert.deepEqual(order.station().rateQuotes, quotes.slice(1));
});

test('an unconfigured purchase cannot offer a retry on an unresolved order', async t => {
  const { order, purchase, calls } = purchaseDispatch(t);
  const previous = { status: 'unknown', requestId: crypto.randomUUID() };
  await order.patch({ 'shipstation.labelPurchase': previous });
  order.env.SHIPSTATION_API_KEY = '';
  const error = await assertPurchaseError(await purchase(), 'check-status');
  assert.equal(error.code, 'failed-precondition');
  assert.deepEqual(calls, []);
  assert.deepEqual(purchaseState(order), previous);
});

test('a repeated purchase after invalid_status still requires a status check', async t => {
  const { order, purchase, charges } = purchaseDispatch(t);
  const chargeResponse = Response.json({ errors: [{ error_code: 'invalid_status' }] }, { status: 400 });
  await assertPurchaseError(await purchase({ chargeResponse }), 'check-status');
  await assertPurchaseError(await purchase(), 'check-status');
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
    d1Dependencies(async () => Response.json({}, { status: 429 })));
  await assertPurchaseError(response, 'check-status', 429);
  assert.equal(charges.length, 1);
});

test('a fresh request can use the reviewed quote after an insufficient funds decline', async t => {
  const { purchase, charges } = purchaseDispatch(t);
  const chargeResponse = Response.json({ errors: [{ error_code: 'insufficient_funds' }] }, { status: 400 });
  await assertPurchaseError(await purchase({ chargeResponse }), 'review');
  assert.equal((await purchase({ requestId: crypto.randomUUID() })).status, 200);
  assert.equal(charges.length, 2);
});

for (const [endpoint, change, status] of [
  ['/v2/rates/rate-1', 'midnight', 429],
  ['/v2/labels', 'midnight', 429],
  ['/v2/labels/rates/rate-1', 'midnight', 429],
  ['/v2/rates/rate-1', 'removed', 429],
  ['/v2/labels', 'repriced', 429],
  ['/v2/shipments/shipment-1', 'expired provider date', 429],
  ['/v2/labels/rates/rate-1', 'midnight', 503],
] as const) {
  test(`a quote becomes stale during a claimed purchase with HTTP ${status} at ${endpoint} (${change})`, async t => {
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const order = purchaseOrder(t);
    let now = Date.parse('2026-12-16T04:59:59Z');
    await order.patch({ 'shipstation.ratesUpdatedAt': now - 60_000 });
    let charges = 0;
    let statusAtFailure: string | undefined;
    const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
      d1Dependencies(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (init?.method === 'POST') charges++;
        if (pathname === '/v2/labels' && (!purchaseState(order) || endpoint !== pathname)) return Response.json({ labels: [] });
        if (pathname === '/v2/rates/rate-1' && endpoint !== pathname) {
          return Response.json(change === 'expired provider date' ? { ...SHIPSTATION_RATE, ship_date: '2026-12-14' } : SHIPSTATION_RATE);
        }
        if (pathname === '/v2/shipments/shipment-1' && endpoint !== pathname) return Response.json(pendingShipment);
        assert.equal(pathname, endpoint);
        statusAtFailure = purchaseState(order)?.status;
        if (change === 'midnight') now += 1_000;
        if (change === 'removed') await order.patch({ 'shipstation.rateQuotes': commerceFieldValue.delete() });
        if (change === 'repriced') await order.patch({ 'shipstation.rateQuotes': [
          { rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: { currency: 'usd', amount: 11 } },
        ] });
        return Response.json({}, { status });
      }, { nowMs: () => now }));
    assert.equal(statusAtFailure, 'purchasing');
    const uncertain = status === 503;
    const error = await assertPurchaseError(response, uncertain ? 'check-status' : 'refresh-rates', uncertain ? 409 : 429);
    assert.equal(error.code, uncertain ? 'aborted' : 'resource-exhausted');
    assert.equal(purchaseState(order)?.status, uncertain ? 'unknown' : 'failed');
    assert.equal(charges, endpoint === '/v2/labels/rates/rate-1' ? 1 : 0);
  });
}

test('a charge left unresolved during the initial label scan overrides a rate limit or stale rate', async t => {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  for (const [status, code] of [[429, 'rate_limit_exceeded'], [400, 'rate_expired']] as const) {
    const { order, purchase, snapshot, charges } = purchaseDispatch(t);
    const requestId = crypto.randomUUID();
    const calls: string[] = [];
    const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
      d1Dependencies(async (input, init) => {
        calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
        const chargeResponse = Response.json({}, { status: 503 });
        await assertPurchaseError(await purchase({ requestId, chargeResponse }), 'check-status');
        return Response.json({ errors: [{ error_code: code }] }, { status });
      }, { timeoutMs: 2_000 }));
    await assertPurchaseError(response, 'check-status');
    assert.deepEqual(calls, ['GET /v2/labels']);
    assert.equal(charges.length, 1);
    assert.partialDeepStrictEqual(snapshot(), { status: 'unknown', requestId });
  }
});

for (const scan of [1, 2]) {
  for (const codes of [['rate_limit_exceeded'], ['rate_limit_exceeded', 'rate_expired']]) {
    test(`a verified active label requires a status check after ${codes.join(' and ')} on scan ${scan}`, async t => {
      const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
      const listed = { shipment_id: 'shipment-1', status: 'completed', tracking_number: 'LISTED' };
      const labels = ['a', 'b'].map(label_id => ({ ...listed, label_id }));
      const order = purchaseOrder(t);
      const calls: string[] = [];
      let scans = 0;
      const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
        d1Dependencies(async (input, init) => {
          const { pathname } = new URL(String(input));
          calls.push(`${init?.method} ${pathname}`);
          if (pathname === '/v2/labels') return Response.json({ labels: ++scans === scan ? labels : [] });
          if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
          if (pathname === '/v2/labels/a') return Response.json({ ...labels[0], tracking_number: 'VERIFIED', carrier_code: 'usps' });
          assert.equal(pathname, '/v2/labels/b');
          return Response.json({ errors: codes.map(error_code => ({ error_code })) }, { status: 429 });
        }));
      assert.deepEqual(calls, [
        ...(scan === 2 ? ['GET /v2/labels', 'GET /v2/rates/rate-1'] : []),
        'GET /v2/labels', 'GET /v2/labels/a', 'GET /v2/labels/b',
      ]);
      assert.equal(order.station().label, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      assert.deepEqual(order.read().fulfillmentLabelTracking, [{ labelId: 'a', trackingNumber: 'VERIFIED', carrierCode: 'usps' }]);
      assert.equal((await assertPurchaseError(response, 'check-status', 429)).code, 'resource-exhausted');
    });
  }
}

test('a failed lookup of an already paid label cannot offer another purchase to a stale tab', async t => {
  const { order, purchase, charges } = purchaseDispatch(t);
  assert.equal((await purchase()).status, 200);
  const paid = order.station();
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(
    request(path, { ...LABEL_PURCHASE_BODY, requestId: crypto.randomUUID() }), order.env, path, {},
    d1Dependencies(async (input, init) => {
      assert.equal(init?.method, 'GET');
      assert.equal(new URL(String(input)).pathname, '/v2/labels/paid');
      return Response.json({}, { status: 429 });
    }),
  );
  await assertPurchaseError(response, 'check-status');
  assert.deepEqual(order.station(), paid);
  assert.equal(charges.length, 1);
});

test('an unresolved replacement claim overrides a stale rate response during cleanup', async t => {
  const order = purchaseOrder(t);
  const replacement = { status: 'purchasing', requestId: crypto.randomUUID(), rateId: 'rate-2', claimedAt: NOW_MS };
  const rateQuotes = [{ rateId: replacement.rateId, shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal }];
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
    d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      assert.equal(pathname, '/v2/rates/rate-1');
      await order.patch({ shipstation: { ...order.station(), labelPurchase: replacement, rateQuotes } });
      return Response.json({ errors: [{ error_code: 'rate_expired' }] }, { status: 400 });
    }));
  await assertPurchaseError(response, 'check-status');
  assert.deepEqual(purchaseState(order), replacement);
  assert.deepEqual(order.station().rateQuotes, rateQuotes);
});

test('a lost purchase acknowledgement before dispatch releases only the unsubmitted attempt', async t => {
  for (const phase of ['preparing', 'submitting'] as const) {
    const { purchase, snapshot, loseAcknowledgement, calls, charges } = purchaseDispatch(t);
    loseAcknowledgement(phase, false);
    assert.equal((await purchase()).ok, false);
    assert.equal(snapshot()?.status, 'failed');
    if (phase === 'preparing') assert.deepEqual(calls, ['GET /v2/labels']);
    assert.equal(charges.length, 0);
    assert.equal((await purchase({ requestId: crypto.randomUUID() })).status, 200);
    assert.equal(charges.length, 1);
    assert.equal(snapshot(), undefined);
  }
});

test('disconnecting after the submission commit but before dispatch releases the quote for a new attempt', async t => {
  const { order, purchase, snapshot, charges } = purchaseDispatch(t);
  const client = new AbortController();
  const quotes = order.station().rateQuotes;
  order.afterWrite = () => {
    if (snapshot()?.phase !== 'submitting') return;
    order.afterWrite = undefined;
    client.abort();
  };
  await assert.rejects(purchase({ signal: client.signal }), error => error === client.signal.reason);
  assert.equal(charges.length, 0);
  assert.equal(snapshot()?.status, 'failed');
  assert.deepEqual(order.station().rateQuotes, quotes);
  await assertPurchaseError(await purchase(), 'check-status');
  assert.equal(charges.length, 0);
  assert.equal((await purchase({ requestId: crypto.randomUUID() })).status, 200);
  assert.equal(charges.length, 1);
});

test('a lost acknowledgement after saving postage returns the committed label and a replay never charges again', async t => {
  const order = purchaseOrder(t);
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const paid = { label_id: 'paid', shipment_id: 'shipment-1', status: 'completed', tracking_number: 'PAID' };
  const tracking = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=PAID';
  let charges = 0;
  let lost = false;
  order.afterWrite = () => {
    if (!order.station().label) return;
    order.afterWrite = undefined;
    lost = true;
    throw new Error('D1 acknowledgement lost');
  };
  const dependencies = d1Dependencies(async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
    if (pathname === '/v2/labels/paid') return Response.json(paid);
    assert.equal(pathname, '/v2/labels/rates/rate-1');
    charges++;
    return Response.json(paid);
  });
  for (const requestId of [LABEL_PURCHASE_BODY.requestId, LABEL_PURCHASE_BODY.requestId, crypto.randomUUID()]) {
    const req = request(path, { ...LABEL_PURCHASE_BODY, requestId });
    req.headers.set('X-Mons-Order-Tracking', '2');
    const { response } = await handleProfileWriteRequest(req, order.env, path, {}, dependencies);
    assert.equal(lost, true);
    assert.equal(response.status, 200);
    assert.equal(charges, 1);
    const saved = (await order.repository.get(order.key))!;
    assert.partialDeepStrictEqual(await response.json(), {
      alreadyPurchased: true, label: { labelId: 'paid', purchasedBy: OWNER, trackingNumber: 'PAID' },
      fulfillmentTrackingCode: tracking, fulfillmentTrackingVersion: saved.version,
    });
    assert.equal(saved.data.fulfillmentTrackingCode, tracking);
    assert.partialDeepStrictEqual(order.station().label, { labelId: 'paid', status: 'completed', trackingNumber: 'PAID' });
    assert.equal(purchaseState(order), undefined);
    assert.equal(order.station().rateQuotes, undefined);
  }
});

test('only an expired undispatched reservation can be reclaimed after cleanup fails', async t => {
  for (const phase of ['preparing', 'submitting', 'legacy'] as const) {
    const { order, purchase, snapshot, loseAcknowledgement, charges } = purchaseDispatch(t);
    if (phase === 'legacy') {
      await order.patch({ 'shipstation.labelPurchase': {
        status: 'purchasing', requestId: LABEL_PURCHASE_BODY.requestId, rateId: LABEL_PURCHASE_BODY.rateId, claimedAt: NOW_MS,
      } });
    } else {
      loseAcknowledgement(phase, true);
      assert.equal((await purchase()).ok, false);
      order.beforeWrite = undefined;
      assert.equal(snapshot()?.phase, phase);
    }
    const original = snapshot();
    await assertPurchaseError(await purchase({ nowMs: NOW_MS + 1_000 }), 'check-status');
    assert.deepEqual(snapshot(), original);
    assert.equal(charges.length, 0);
    const retry = await purchase({ nowMs: NOW_MS + 120_001 });
    if (phase === 'preparing') {
      assert.equal(retry.status, 200);
      assert.equal(charges.length, 1);
      assert.equal(charges[0].phase, 'submitting');
      assert.notEqual(charges[0].attemptId, original?.attemptId);
      assert.equal(snapshot(), undefined);
    } else {
      assert.equal(retry.status, 409);
      assert.equal((await purchase({ nowMs: NOW_MS + 120_002, requestId: crypto.randomUUID() })).status, 409);
      assert.equal(charges.length, 0);
      assert.equal(snapshot()?.requestId, original?.requestId);
    }
  }
});

test('an expired owner cannot submit or release its successor when both use the same client request ID', async t => {
  const { purchase, snapshot, charges } = purchaseDispatch(t);
  const paused = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const first = purchase({ atRate: async () => {
    paused.resolve();
    await resume.promise;
  } }).finally(paused.resolve);
  await paused.promise;
  const original = snapshot();
  let replacement: CommerceDocumentData | undefined;
  let afterCleanup: CommerceDocumentData | undefined;
  const second = await purchase({ nowMs: NOW_MS + 120_001, atRate: async () => {
    replacement = snapshot();
    resume.resolve();
    await first;
    afterCleanup = snapshot();
  } }).finally(resume.resolve);
  assert.equal((await first).status, 409);
  assert.equal(second.status, 200);
  assert.ok(original?.attemptId && replacement?.attemptId);
  assert.equal(replacement.requestId, original.requestId);
  assert.notEqual(replacement.attemptId, original.attemptId);
  assert.deepEqual(afterCleanup, replacement);
  assert.equal(charges.length, 1);
  assert.equal(charges[0].attemptId, replacement.attemptId);
  assert.equal(snapshot(), undefined);
});

test('status and rates release an expired preparation but never take over an active lease or an uncertain charge', async t => {
  for (const path of [FULFILLMENT_SHIPSTATION_LABEL_PATH, FULFILLMENT_SHIPSTATION_RATES_PATH] as const) {
    for (const phase of ['preparing', 'submitting'] as const) {
      const { order, loseAcknowledgement, purchase, snapshot, charges } = purchaseDispatch(t);
      loseAcknowledgement(phase, true);
      assert.equal((await purchase()).ok, false);
      order.beforeWrite = undefined;
      let scans = 0;
      const check = async (elapsed: number) => {
        const req = request(path, { deliveryId: 7, dropId: 'card_nft_2' });
        req.headers.set('X-Mons-Order-Tracking', '2');
        const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v2/labels') {
            scans++;
            assert.equal(snapshot(), undefined);
            return Response.json({ labels: [] });
          }
          assert.equal(pathname, '/v2/shipments/shipment-1');
          return Response.json({ ...pendingShipment, packages: [{}, {}] });
        }, { nowMs: () => NOW_MS + elapsed }));
        assert.equal(response.status, 200);
        return await response.json() as CommerceDocumentData;
      };
      const live = await check(119_999);
      assert.equal(live.purchaseUnknown, true);
      assert.equal(live.canConfirmLabel, undefined);
      assert.equal(scans, 0);
      const expired = await check(120_001);
      const released = phase === 'preparing';
      assert.equal(scans, released ? 1 : 0);
      assert.equal(expired.purchaseUnknown, released ? undefined : true);
      assert.equal(expired.canConfirmLabel, !released && path === FULFILLMENT_SHIPSTATION_LABEL_PATH ? true : undefined);
      assert.equal(snapshot() === undefined, released);
      assert.equal(charges.length, 0);
    }
  }
});

test('preparation cleanup cannot erase a submission committed after it read the order', async t => {
  const { order, loseAcknowledgement, purchase, snapshot, charges } = purchaseDispatch(t);
  loseAcknowledgement('preparing', true);
  assert.equal((await purchase()).ok, false);
  order.beforeWrite = undefined;
  order.afterRead = async () => {
    order.afterRead = undefined;
    await order.patch({ 'shipstation.labelPurchase.phase': 'submitting' });
  };
  assert.equal((await purchase({ nowMs: NOW_MS + 120_001 })).status, 409);
  assert.equal(snapshot()?.phase, 'submitting');
  assert.equal(charges.length, 0);
});

async function previousWorkerStatusCheck(order: ReturnType<typeof purchaseOrder>) {
  await order.repository.run(NOW_MS + 120_000, unit => unit.update(order.key, {
    'shipstation.labelPurchase.status': 'unknown',
    'shipstation.labelPurchase.checkedBy': OWNER,
    'shipstation.labelPurchase.checkedAt': commerceFieldValue.serverTimestamp(),
    'shipstation.rateQuotes': commerceFieldValue.delete(),
  }));
  return (await order.repository.get(order.key))!.version;
}

async function checkedPreparation(t: TestContext) {
  const fixture = purchaseDispatch(t);
  const { order, purchase, loseAcknowledgement, snapshot } = fixture;
  loseAcknowledgement('preparing', true);
  assert.equal((await purchase()).ok, false);
  order.beforeWrite = undefined;
  const orderVersion = await previousWorkerStatusCheck(order);
  const original = snapshot()!;
  assert.partialDeepStrictEqual(original, { status: 'unknown', phase: 'preparing', checkedAt: NOW_MS + 120_000 });
  const nowMs = NOW_MS + 120_001;
  const lookup = async (confirm = false) => {
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const confirmLabel = confirm ? { labelId: 'other', shipmentId: 'shipment-1', orderVersion } : undefined;
    const req = request(path, { dropId: 'card_nft_2', deliveryId: 7, confirmLabel });
    req.headers.set('X-Mons-Order-Tracking', '2');
    const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
      assert.equal(new URL(String(input)).pathname, '/v2/labels');
      return Response.json({ labels: [] });
    }, { nowMs: () => nowMs }));
    return response;
  };
  return { ...fixture, lookup, original, nowMs };
}

test('a preparation checked by the previous Worker can refresh quotes and retry only after release', async t => {
  for (const first of ['lookup', 'rates', 'purchase']) {
    const { order, purchase, lookup, nowMs, snapshot, original, charges } = await checkedPreparation(t);
    assert.equal((await lookup(true)).status, 409);
    assert.deepEqual(snapshot(), original);
    if (first === 'lookup') {
      const response = await lookup();
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), {
        deliveryId: 7, shipmentId: 'shipment-1', fulfillmentTrackingCode: null,
        fulfillmentTrackingVersion: (await order.repository.get(order.key))!.version,
      });
    } else if (first === 'purchase') {
      const response = await purchase({ nowMs });
      assert.equal(response.status, 409);
      assert.match(await response.text(), /Refresh rates/);
    }
    const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
    const req = request(path, { dropId: 'card_nft_2', deliveryId: 7, package: { length: 12, width: 9, height: 2, weight: 4 } });
    const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      assert.equal(snapshot(), undefined);
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/shipments/shipment-1') return Response.json(pendingShipment);
      if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      assert.equal(pathname, '/v2/rates');
      return Response.json({ shipment_id: 'shipment-1', rate_request_id: 'fresh', status: 'completed', rates: [SHIPSTATION_RATE] });
    }, { nowMs: () => nowMs }));
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { rates: [{ rateId: 'rate-1' }] });
    assert.equal(snapshot(), undefined);
    assert.equal((await lookup(true)).status, 409);
    assert.equal(charges.length, 0);
    assert.equal((await purchase({ nowMs })).status, 200);
    assert.equal(charges.length, 1);
    assert.notEqual(charges[0].attemptId, original.attemptId);
  }
});

test('an older status check never releases a submitted purchase or enables another charge', async t => {
  const { order, state, invoke } = await lostPurchase(t, []);
  const orderVersion = await previousWorkerStatusCheck(order);
  state.nowMs += 120_001;
  const original = purchaseState(order);
  assert.partialDeepStrictEqual(original, { status: 'unknown', phase: 'submitting' });
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  assert.partialDeepStrictEqual(await (await invoke(path)).response.json(), { purchaseUnknown: true, canConfirmLabel: true });
  assert.partialDeepStrictEqual(await (await invoke(FULFILLMENT_SHIPSTATION_RATES_PATH)).response.json(), { purchaseUnknown: true, rates: [] });
  assert.equal((await invoke(FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH)).response.status, 409);
  assert.deepEqual(purchaseState(order), original);
  assert.equal((await invoke(path, { shipmentId: 'shipment-1', labelId: 'paid', orderVersion })).response.status, 200);
  assert.equal(state.charges, 1);
});

test('unknown purchases require the complete previous Worker check before preparation cleanup', async t => {
  const { order, original, snapshot, nowMs, purchase, charges } = await checkedPreparation(t);
  const legacy = { ...original };
  delete legacy.phase;
  delete legacy.attemptId;
  for (const change of [
    legacy, { ...original, attemptId: 'invalid' }, { ...original, checkedAt: NOW_MS + 119_999 },
    { ...original, checkedBy: '' }, { ...original, checkedAt: nowMs + 1 }, { ...original, lastError: 'uncertain' },
    { ...original, acceptedLabel: null }, { ...original, requestId: 'invalid' },
  ]) {
    await order.patch({ 'shipstation.labelPurchase': change });
    assert.equal((await purchase({ nowMs })).status, 409);
    assert.deepEqual(snapshot(), change);
  }
  await order.patch({ 'shipstation.labelPurchase': original, 'shipstation.rateQuotes': [
    { rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal },
  ] });
  assert.equal((await purchase({ nowMs })).status, 409);
  assert.deepEqual(snapshot(), original);
  assert.equal(charges.length, 0);
});

test('a concurrent confirmation by an older Worker wins over stale preparation cleanup', async t => {
  const { order, lookup, snapshot, charges } = await checkedPreparation(t);
  const label = { shipmentId: 'shipment-1', labelId: 'confirmed', status: 'completed' };
  order.beforeWrite = async () => {
    order.beforeWrite = undefined;
    await order.repository.run(NOW_MS + 120_001, unit => unit.update(order.key, {
      'shipstation.label': label, 'shipstation.labelPurchase': commerceFieldValue.delete(),
    }));
  };
  assert.equal((await lookup()).status, 409);
  assert.equal(snapshot(), undefined);
  assert.deepEqual(order.station().label, label);
  assert.equal(charges.length, 0);
});
