import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { type ProfileProviderFetch } from '../src/boundedResponse.ts';
import { commerceFieldValue, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import { fulfillmentOrderSummaryFromDocument } from '../src/deliveryOrderProfileViews.ts';
import {
  FULFILLMENT_ORDER_STATUS_PATH,
  FULFILLMENT_SHIPSTATION_LABEL_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH, FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH,
  FULFILLMENT_SHIPSTATION_RATES_PATH, LABEL_PURCHASE_BODY, LABEL_VOID_BODY, NOW_MS, OWNER, SHIP_FROM, SHIP_TO,
  SHIPSTATION_RATE, d1Dependencies, orderFixture, request,
} from './profileWriteTestSupport.ts';

const storedLabel = {
  labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed', purchasedAt: NOW_MS - 1000,
};
const providerLabel = { label_id: 'label-1', shipment_id: 'shipment-1', status: 'completed' };
function voidedPurchase(labelId: string) {
  return {
    status: 'unknown', requestId: 'unresolved',
    acceptedLabel: { labelId, shipmentId: 'shipment-1', status: 'voided' },
  };
}

const lookupBody = { dropId: 'card_nft_2', deliveryId: 7 };
const rateQuotes = [{ rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: LABEL_PURCHASE_BODY.expectedTotal }];

function labelOrder(t: TestContext, station: CommerceDocumentData, fields: CommerceDocumentData = {}) {
  return orderFixture(t, { ...fields, shipstation: { shipmentId: 'shipment-1', ...station } });
}

type Order = ReturnType<typeof labelOrder>;

function lookup(order: Order, fetch: ProfileProviderFetch, env = order.env, overrides: Parameters<typeof d1Dependencies>[1] = {}) {
  return handleProfileWriteRequest(request(FULFILLMENT_SHIPSTATION_LABEL_PATH, lookupBody),
    env, FULFILLMENT_SHIPSTATION_LABEL_PATH, {}, d1Dependencies(fetch, overrides));
}

function lookupWithTracking(order: Order, fetch: ProfileProviderFetch) {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const req = request(path, lookupBody);
  req.headers.set('X-Mons-Tracking', 'label');
  req.headers.set('X-Mons-Order-Tracking', '1');
  return handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(fetch));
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
    labelPurchase: { status: 'failed' }, rateQuotes: [{ rateId: 'rate-1' }],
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
  assert.equal(Object.hasOwn(payload.label, 'providerCreatedAt'), false);
  assert.deepEqual(order.station(), {
    ...claim, shipmentId: 'shipment-1', label: { ...payload.label, recordedBy: OWNER, providerCreatedAt: payload.label.purchasedAt },
  });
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

test('a paid ID that resolves to a return label cannot resolve a purchase', async t => {
  const purchase = { status: 'unknown', requestId: 'unresolved', acceptedLabel: storedLabel };
  const order = labelOrder(t, { labelPurchase: purchase });
  const { response } = await lookup(order, async input => {
    const { pathname } = new URL(String(input));
    assert.equal(pathname, '/v2/labels/label-1');
    return Response.json({ label: { ...providerLabel, is_return_label: true, tracking_number: 'RETURN' } });
  });
  assert.equal(response.status, 502);
  assert.deepEqual(order.station(), { shipmentId: 'shipment-1', labelPurchase: purchase });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
});

test('a delayed purchase recovery requires fresh tracking after immediate and subsequent provider errors', async t => {
  for (const when of ['immediate', 'subsequent']) {
    const order = labelOrder(t, { rateQuotes }, { fulfillmentStatus: 'Shipped' });
    const provider = pendingShipmentProvider([]);
    let charges = 0;
    let direct = () => Response.json({ ...providerLabel, status: 'error', tracking_number: 'DIAGNOSTIC' });
    const fetch: ProfileProviderFetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/rates/rate-1') {
        charges++;
        order.beforeWrite = () => {
          order.beforeWrite = undefined;
          throw new Error('D1 unavailable');
        };
        return Response.json({ ...providerLabel, carrier_code: 'usps', tracking_number: 'OLD' });
      }
      if (pathname === '/v2/labels/label-1') return direct();
      return provider(input, init);
    };
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const failed = direct;
    if (when === 'subsequent') direct = () => Response.json({}, { status: 503 });
    const first = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(fetch));
    assert.equal(first.response.status, 409);
    if (when === 'subsequent') {
      direct = failed;
      assert.equal((await lookup(order, fetch)).response.status, 409);
    }
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    direct = () => Response.json(providerLabel);
    const recovered = await lookupWithTracking(order, fetch);
    assert.equal(recovered.response.status, 200);
    const body = await recovered.response.json() as CommerceDocumentData;
    assert.partialDeepStrictEqual(body, {
      fulfillmentTrackingCode: null, label: { labelId: 'label-1', status: 'completed', rateId: 'rate-1', purchasedBy: OWNER },
    });
    assert.doesNotMatch(JSON.stringify(body), /DIAGNOSTIC|OLD/);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.equal(order.station().labelPurchase, undefined);
    direct = () => Response.json({ ...providerLabel, tracking_number: 'FRESH' });
    const refreshed = await lookupWithTracking(order, fetch);
    assert.partialDeepStrictEqual(await refreshed.response.json(), {
      fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=FRESH',
      label: { trackingNumber: 'FRESH' },
    });
    assert.equal(charges, 1);
  }
});

test('tracking from a listed error cannot become buyer tracking when an active lookup omits details', async t => {
  const order = labelOrder(t, { voidedLabelIds: ['retired'] }, { fulfillmentStatus: 'Shipped' });
  const listed = {
    ...providerLabel, status: 'error', tracking_number: 'LISTED', carrier_code: 'usps', service_code: 'globalpost_priority',
  };
  const buyer = async () => (await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 })).orders[0];
  const first = await lookupWithTracking(order, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels');
    return Response.json({ labels: [{ ...providerLabel, label_id: 'retired' }, listed] });
  });
  assert.equal(first.response.status, 200);
  assert.partialDeepStrictEqual(await first.response.json(), { label: { status: 'error' }, fulfillmentTrackingCode: null });
  for (const [details, expected] of [
    [{}, null], [{ tracking_number: 'VERIFIED' }, 'VERIFIED'], [{}, 'VERIFIED'],
    [{ carrier_code: 'usps' }, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=VERIFIED'],
  ] as const) {
    const { response } = await lookupWithTracking(order, async input => {
      assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
      return Response.json({ ...providerLabel, ...details });
    });
    assert.equal(response.status, 200);
    const result = await response.json() as { label: CommerceDocumentData; fulfillmentTrackingCode: string | null };
    assert.equal(result.label.status, 'completed');
    assert.equal(result.label.trackingNumber, expected ? 'VERIFIED' : undefined);
    assert.equal(result.fulfillmentTrackingCode, expected);
    assert.equal(order.read().fulfillmentTrackingCode, expected ?? undefined);
    assert.equal((await buyer()).fulfillmentTrackingCode, expected ?? undefined);
  }
});

test('a confirmed external void retires a conflicting label and checks the current shipment', async t => {
  const old = { ...storedLabel, shipmentId: 'previous', carrierCode: 'usps', trackingNumber: 'OLD' };
  const replacement = { ...providerLabel, label_id: 'replacement', carrier_code: 'usps', tracking_number: 'NEW' };
  for (const status of ['completed', 'processing', 'error']) {
    const order = labelOrder(t, { label: { ...old, status }, voidedLabelIds: ['earlier'] }, { fulfillmentTrackingCode: 'OLD' });
    const { response } = await lookup(order, async input => {
      const url = new URL(String(input));
      if (url.pathname === '/v2/labels/label-1') {
        return Response.json({ ...providerLabel, shipment_id: old.shipmentId, voided: true });
      }
      if (url.pathname === '/v2/labels/replacement') return Response.json(replacement);
      assert.equal(url.pathname, '/v2/labels');
      assert.equal(url.searchParams.get('shipment_id'), 'shipment-1');
      assert.equal(order.station().label, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      return Response.json({ labels: [providerLabel, { ...replacement, tracking_number: 'STALE' }] });
    });
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { label: { labelId: 'replacement', shipmentId: 'shipment-1' } });
    assert.deepEqual(order.station().voidedLabelIds, ['earlier', old.labelId]);
    assert.equal(order.read().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
  }
});

test('the purchase recheck skips retired labels and adopts a newly listed replacement before charging', async t => {
  for (const status of ['voided', 'completed']) {
    for (const adopt of [true, false]) {
      const order = labelOrder(t, {
        label: { ...storedLabel, status, shipmentId: 'previous' }, voidedLabelIds: ['earlier'],
        rateQuotes,
      });
      const replacement = { ...providerLabel, label_id: 'replacement', tracking_number: 'VERIFIED' };
      let scans = 0;
      let purchases = 0;
      const fetch: ProfileProviderFetch = async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels/label-1') {
          assert.equal(status, 'completed');
          return Response.json({ ...providerLabel, shipment_id: 'previous', voided: true });
        }
        if (pathname === '/v2/labels') {
          const retired = [{ ...providerLabel, label_id: 'earlier' }, providerLabel];
          if (++scans === 1 || !adopt) return Response.json({ labels: retired });
          const listed = { ...replacement, tracking_number: 'STALE' };
          return Response.json({ labels: status === 'voided' ? [listed, ...retired] : [listed] });
        }
        if (pathname === '/v2/labels/replacement') return Response.json(replacement);
        if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
        if (pathname === '/v2/shipments/shipment-1') return Response.json({
          shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}],
        });
        assert.equal(pathname, '/v2/labels/rates/rate-1');
        purchases++;
        return Response.json(replacement);
      };
      const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
      const { response } = await handleProfileWriteRequest(
        request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(fetch),
      );
      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(await response.json(), {
        alreadyPurchased: adopt, label: { labelId: 'replacement', trackingNumber: 'VERIFIED' },
      });
      assert.equal(scans, 2);
      assert.equal(purchases, adopt ? 0 : 1);
      assert.deepEqual(order.station().voidedLabelIds, ['earlier', storedLabel.labelId]);
      assert.equal(order.station().labelPurchase, undefined);
    }
  }
});

test('a failed verification on either purchase scan cannot adopt a stale PDF or trigger a charge', async t => {
  const candidate = {
    ...providerLabel, label_id: 'candidate', tracking_number: 'STALE', label_download: { pdf: 'https://labels.example/stale.pdf' },
  };
  for (const scan of [1, 2]) {
    const order = labelOrder(t, { voidedLabelIds: [storedLabel.labelId], rateQuotes });
    const calls: string[] = [];
    let scans = 0;
    const fetch: ProfileProviderFetch = async input => {
      const { pathname } = new URL(String(input));
      calls.push(pathname);
      if (pathname === '/v2/labels') {
        return Response.json({ labels: ++scans === scan ? [candidate, { ...providerLabel, status: 'processing' }] : [] });
      }
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      assert.equal(pathname, '/v2/labels/candidate');
      return Response.json({}, { status: 404 });
    };
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const { response } = await handleProfileWriteRequest(
      request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(fetch),
    );
    assert.equal(response.status, 409);
    assert.deepEqual(calls, [
      '/v2/labels', ...(scan === 2 ? ['/v2/rates/rate-1', '/v2/labels'] : []), '/v2/labels/candidate',
    ]);
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
  }
});

test('retired labels cannot hide a new error during either purchase scan', async t => {
  for (const scan of [1, 2]) {
    for (const [tracked, sameShipment] of [[false, false], [true, false], [false, true], [true, true]]) {
      const order = labelOrder(t, {
        label: sameShipment ? { ...storedLabel, status: 'voided' } : { ...storedLabel, shipmentId: 'previous' },
        voidedLabelIds: ['earlier'],
        rateQuotes,
      });
      const failed = { ...providerLabel, label_id: 'failed', status: 'error', ...(tracked ? { tracking_number: 'NEW' } : {}) };
      let scans = 0;
      let purchases = 0;
      const fetch: ProfileProviderFetch = async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, shipment_id: 'previous', voided: true });
        if (pathname === '/v2/labels') {
          const stale = [providerLabel, { ...providerLabel, label_id: 'earlier' }];
          return Response.json({ labels: ++scans === scan ? [...stale, failed] : stale });
        }
        if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
        if (pathname === '/v2/shipments/shipment-1') return Response.json({
          shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_TO, packages: [{}],
        });
        assert.equal(pathname, '/v2/labels/rates/rate-1');
        purchases++;
        return Response.json({ ...providerLabel, label_id: 'purchased' });
      };
      const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
      const { response } = await handleProfileWriteRequest(
        request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(fetch),
      );
      assert.equal(purchases, 0);
      assert.equal(scans, scan);
      assert.equal(response.status, 200);
      const label = { labelId: 'failed', status: 'error', ...(tracked ? { trackingNumber: 'NEW' } : {}) };
      assert.partialDeepStrictEqual(await response.json(), { alreadyPurchased: false, label });
      assert.partialDeepStrictEqual(order.station().label, label);
      assert.equal(order.station().labelPurchase, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
    }
  }
});

function datedLabels() {
  const daysAgo = (days: number) => new Date(NOW_MS - days * 86_400_000).toISOString();
  const current = { ...providerLabel, status: 'voided', created_at: daysAgo(3) };
  const older = { ...providerLabel, label_id: 'older', status: 'error', created_at: daysAgo(2) };
  const candidate = { ...providerLabel, label_id: 'candidate', created_at: daysAgo(1) };
  const recent = { ...older, label_id: 'recent', created_at: new Date(NOW_MS - 2000).toISOString() };
  return { current, older, candidate, recent };
}

function pendingShipmentProvider(labels: readonly (typeof providerLabel & { created_at: string })[]): ProfileProviderFetch {
  return async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels });
    const label = labels.find(entry => pathname === `/v2/labels/${entry.label_id}`);
    if (label) return Response.json(label);
    if (pathname === '/v2/shipments/shipment-1') return Response.json({
      shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_FROM,
      packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
    });
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
    assert.equal(pathname, '/v2/rates');
    return Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed', rates: [SHIPSTATION_RATE] });
  };
}

async function refreshRates(order: Order, fetch: ProfileProviderFetch) {
  const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
  const { response } = await handleProfileWriteRequest(request(path, lookupBody), order.env, path, {}, d1Dependencies(fetch));
  assert.equal(response.status, 200);
  return await response.json() as CommerceDocumentData;
}

for (const dates of ['undated', 'mixed']) {
  test(`repeated ${dates} errors keep the checked label stable and block postage until a verified replacement`, async t => {
    const first = { ...providerLabel, status: 'error' };
    const second = { ...first, label_id: 'second', ...(dates === 'mixed' ? { created_at: new Date(NOW_MS - 5000).toISOString() } : {}) };
    const replacement = { ...providerLabel, label_id: 'replacement', tracking_number: 'VERIFIED' };
    const order = labelOrder(t, { rateQuotes });
    const writes: string[] = [];
    const verified: string[] = [];
    const listed: Array<typeof providerLabel & { tracking_number?: string }> = [first, second];
    const pending = pendingShipmentProvider([]);
    const provider: ProfileProviderFetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (init?.method !== 'GET') writes.push(pathname);
      if (pathname === '/v2/labels') return Response.json({ labels: listed });
      const label = [first, second, replacement].find(entry => pathname === `/v2/labels/${entry.label_id}`);
      if (label) {
        verified.push(label.label_id);
        return Response.json(label);
      }
      return pending(input, init);
    };
    const initial = await refreshRates(order, provider);
    assert.deepEqual(initial.rates, []);
    assert.equal(initial.canRetryLabel, undefined);
    const current = initial.label as CommerceDocumentData;
    assert.equal(current.status, 'error');
    assert.ok(current.labelId === first.label_id || current.labelId === second.label_id);
    const rates = FULFILLMENT_SHIPSTATION_RATES_PATH;
    const purchase = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    for (const path of [rates, purchase, rates, purchase] as const) {
      listed.reverse();
      if (path === purchase) await order.patch({ 'shipstation.rateQuotes': rateQuotes });
      const { response } = await handleProfileWriteRequest(
        request(path, path === rates ? lookupBody : LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(provider),
      );
      assert.equal(response.status, 409);
      assert.match((await response.json() as { error: { message: string } }).error.message, /ShipStation/i);
      assert.partialDeepStrictEqual(order.station().label, { labelId: current.labelId, status: 'error' });
      assert.equal(order.station().ratesClaimId, undefined);
      assert.equal(order.station().labelPurchase, undefined);
    }
    assert.ok(verified.includes(current.labelId));
    listed.push({ ...replacement, tracking_number: 'LISTED' });
    const recovered = await refreshRates(order, provider);
    assert.partialDeepStrictEqual(recovered.label, { labelId: 'replacement', status: 'completed', trackingNumber: 'VERIFIED' });
    assert.equal(order.read().fulfillmentTrackingCode, 'VERIFIED');
    assert.deepEqual(writes, []);
  });
}

test('an earlier void cannot make refreshes alternate between errors dated only in the listing', async t => {
  const { current, older, recent } = datedLabels();
  const order = labelOrder(t, {
    latestVoidedLabel: { shipmentId: current.shipment_id, createdAt: Date.parse(current.created_at) },
    voidedLabelIds: [current.label_id],
  });
  const errors = [recent, older];
  const fetch = pendingShipmentProvider(errors);
  const provider: ProfileProviderFetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    const error = errors.find(entry => pathname === `/v2/labels/${entry.label_id}`);
    if (error) return Response.json({ ...error, created_at: undefined });
    return fetch(input, init);
  };
  const label = { labelId: recent.label_id, status: 'error' };
  const first = await refreshRates(order, provider);
  assert.partialDeepStrictEqual(first.label, label);
  assert.equal(first.canRetryLabel, undefined);
  assert.deepEqual(first.rates, []);
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.partialDeepStrictEqual(await refreshRates(order, provider), {
      label, canRetryLabel: true, rates: [{ rateId: 'rate-1' }],
    });
    const { response } = await lookup(order, provider);
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { label, canRetryLabel: true });
  }
  const newer = { ...recent, label_id: 'newer', created_at: new Date(NOW_MS - 1000).toISOString() };
  errors.unshift(newer);
  const blocked = await refreshRates(order, provider);
  assert.partialDeepStrictEqual(blocked.label, { labelId: newer.label_id, status: 'error' });
  assert.equal(blocked.canRetryLabel, undefined);
  assert.deepEqual(blocked.rates, []);
  assert.equal(order.station().rateQuotes, undefined);
});

test('voiding a verified replacement keeps intermediate errors out of later rate refreshes', async t => {
  const { current, older, candidate, recent } = datedLabels();
  const previous = { ...current, label_id: 'previous' };
  const replacement = { ...candidate, label_id: storedLabel.labelId };
  const order = labelOrder(t, { label: { ...storedLabel, labelId: previous.label_id, purchasedAt: Date.parse(previous.created_at) } });
  const adopted = await lookup(order, pendingShipmentProvider([replacement, older, previous]));
  assert.equal(adopted.response.status, 200);
  assert.partialDeepStrictEqual(await adopted.response.json(), {
    label: { labelId: replacement.label_id, status: 'completed', purchasedAt: Date.parse(replacement.created_at) },
  });
  const reprint = await lookup(order, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
    return Response.json(providerLabel);
  });
  assert.equal(reprint.response.status, 200);
  const voided = await voidLabel(order, async (input, init) => {
    assert.equal(init?.method, 'PUT');
    assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1/void');
    return Response.json({ approved: true });
  });
  assert.equal(voided.response.status, 200);
  const label = { labelId: replacement.label_id, status: 'voided' };
  const listed = [{ ...replacement, status: 'voided' }, older, previous];
  for (const labels of [listed, [older, previous]]) {
    const result = await refreshRates(order, pendingShipmentProvider(labels));
    assert.partialDeepStrictEqual(result, { label, rates: [{ rateId: 'rate-1' }] });
    assert.partialDeepStrictEqual(order.station().label, label);
    assert.deepEqual(order.station().rateQuotes, rateQuotes);
  }
  const blocked = await refreshRates(order, pendingShipmentProvider([recent, ...listed]));
  assert.partialDeepStrictEqual(blocked.label, { labelId: recent.label_id, status: 'error' });
  assert.deepEqual(blocked.rates, []);
  assert.equal(order.station().rateQuotes, undefined);
});

test('an approved void cannot use the local purchase time to hide an earlier provider error', async t => {
  const { recent } = datedLabels();
  const order = labelOrder(t, {});
  const adopted = await lookup(order, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel] });
    assert.equal(pathname, '/v2/labels/label-1');
    return Response.json(providerLabel);
  });
  assert.equal(adopted.response.status, 200);
  assert.partialDeepStrictEqual(await adopted.response.json(), { label: { purchasedAt: NOW_MS } });
  const voided = await voidLabel(order, async () => Response.json({ approved: true }));
  assert.equal(voided.response.status, 200);
  const blocked = await refreshRates(order, pendingShipmentProvider([recent]));
  assert.partialDeepStrictEqual(blocked.label, { labelId: recent.label_id, status: 'error' });
  assert.deepEqual(blocked.rates, []);
});

type ProviderLabelError = typeof providerLabel & { created_at?: string; tracking_number?: string };

function retryPurchaseBody(reviewed: ProviderLabelError) {
  return {
    ...LABEL_PURCHASE_BODY,
    reviewedError: { shipmentId: reviewed.shipment_id, labelId: reviewed.label_id, trackingNumber: reviewed.tracking_number },
  };
}

function errorProvider(direct: ProviderLabelError[], list: () => readonly ProviderLabelError[]): ProfileProviderFetch {
  const pending = pendingShipmentProvider([]);
  return async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: list() });
    const error = direct.find(row => pathname === `/v2/labels/${row.label_id}`);
    return error ? Response.json(error) : pending(input, init);
  };
}

async function checkLabel(order: Order, fetch: ProfileProviderFetch) {
  const { response } = await lookup(order, fetch);
  assert.equal(response.status, 200);
  return await response.json() as CommerceDocumentData;
}

async function assertErrorBlocksPurchase(
  order: Order, fetch: ProfileProviderFetch, changed: ProviderLabelError, scan: number,
  { reviewed, listed = [changed] }: { reviewed?: ProviderLabelError; listed?: readonly ProviderLabelError[] },
) {
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const body = reviewed ? retryPurchaseBody(reviewed) : LABEL_PURCHASE_BODY;
  let scans = 0;
  let charges = 0;
  const { response } = await handleProfileWriteRequest(
    request(path, body), order.env, path, {}, d1Dependencies(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels' && ++scans === scan) return Response.json({ labels: listed });
      if (pathname === '/v2/labels/rates/rate-1') {
        charges++;
        return Response.json(providerLabel);
      }
      return fetch(input, init);
    }),
  );
  assert.equal(charges, 0);
  assert.equal(scans, scan);
  assert.equal(response.status, 200);
  const label = {
    labelId: changed.label_id, status: 'error',
    ...(changed.tracking_number ? { trackingNumber: changed.tracking_number } : {}),
  };
  const payload = await response.json() as CommerceDocumentData;
  assert.partialDeepStrictEqual(payload, { alreadyPurchased: false, label });
  assert.equal(payload.labelDownloadUrl, undefined);
  assert.partialDeepStrictEqual(order.station().label, label);
  assert.equal(order.station().labelPurchase, undefined);
  assert.equal(order.station().rateQuotes, undefined);
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
}

for (const scan of [1, 2]) {
  test(`an undated listed void cannot hide a tracked error on purchase scan ${scan} in either order`, async t => {
    const voided = { ...providerLabel, status: 'voided' };
    const failed = { ...datedLabels().recent, tracking_number: 'NEW' };
    for (const listed of [[voided, failed], [failed, voided]]) {
      const order = labelOrder(t, { rateQuotes });
      await assertErrorBlocksPurchase(order, pendingShipmentProvider([]), failed, scan, { listed });
      assert.equal(order.station().latestVoidedLabel, undefined);
    }
  });

  for (const status of ['processing', 'completed', 'error']) {
    const tied = status !== 'processing';
    const change = tied ? 'changed tracking on a tied error' : 'a newer error';
    test(`whole-second dates cannot hide ${change} listed as ${status} on purchase scan ${scan}`, async t => {
      const { recent } = datedLabels();
      const timestamp = (ms: number) => new Date(Date.parse(recent.created_at) + ms).toISOString();
      const current = { ...recent, label_id: 'first', created_at: timestamp(800) };
      const second = { ...recent, label_id: 'second', created_at: timestamp(tied ? 800 : 900), tracking_number: 'OLD' };
      const order = labelOrder(t, {});
      const initial = pendingShipmentProvider(tied ? [current, second] : [current]);
      await refreshRates(order, initial);
      assert.partialDeepStrictEqual(await refreshRates(order, initial), {
        label: { labelId: current.label_id }, canRetryLabel: true, rates: [{ rateId: 'rate-1' }],
      });
      const changed = { ...second, created_at: recent.created_at, tracking_number: 'CHANGED' };
      const listed = status === 'error' ? changed : {
        ...second, status, tracking_number: 'STALE', label_download: { pdf: 'https://labels.example/stale.pdf' },
      };
      const fetch = errorProvider([{ ...current, created_at: recent.created_at }, changed], () => []);
      await assertErrorBlocksPurchase(order, fetch, changed, scan, { reviewed: current, listed: [listed] });
      assert.partialDeepStrictEqual(order.station().label, { errorCreatedAt: Date.parse(second.created_at) });
    });
  }
}

test('a genuinely older processing label confirmed as an error at whole-second precision allows one purchase', async t => {
  const { recent } = datedLabels();
  const timestamp = (ms: number) => new Date(Date.parse(recent.created_at) + ms).toISOString();
  const current = { ...recent, label_id: 'current', created_at: timestamp(800) };
  const older = { ...recent, label_id: 'older', created_at: timestamp(400), status: 'processing' };
  const order = labelOrder(t, {});
  const initial = pendingShipmentProvider([current]);
  await refreshRates(order, initial);
  await refreshRates(order, initial);
  const fetch = errorProvider([
    { ...current, created_at: recent.created_at }, { ...older, status: 'error', created_at: recent.created_at },
  ], () => [older]);
  let charges = 0;
  let checks = 0;
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(
    request(path, retryPurchaseBody(current)), order.env, path, {}, d1Dependencies(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/older') checks++;
      if (pathname === '/v2/labels/rates/rate-1') {
        charges++;
        return Response.json(providerLabel);
      }
      return fetch(input, init);
    }),
  );
  assert.equal(checks, 2);
  assert.equal(charges, 1);
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), {
    alreadyPurchased: false, label: { labelId: providerLabel.label_id, status: 'completed' },
  });
  assert.equal(order.station().labelPurchase, undefined);
});

for (const tied of [false, true]) {
  test(`whole-second lookups preserve ${tied ? 'tied' : 'distinct'} subsecond error dates across partial listings`, async t => {
    const { recent } = datedLabels();
    const timestamp = (ms: number) => new Date(Date.parse(recent.created_at) + ms).toISOString();
    const first = { ...recent, label_id: 'first', created_at: timestamp(800) };
    const second = { ...recent, label_id: 'second', created_at: timestamp(tied ? 800 : 400) };
    const errors = [first, second];
    const order = labelOrder(t, {});
    const rounded = errors.map(row => ({ ...row, created_at: recent.created_at }));
    const undated = errors.map(row => ({ ...row, created_at: undefined }));
    const provider = errorProvider(rounded, () => errors);
    const label = { labelId: first.label_id, status: 'error', purchasedAt: Date.parse(first.created_at) };
    const initial = await refreshRates(order, provider);
    assert.partialDeepStrictEqual(initial, { label, rates: [] });
    assert.equal(Object.hasOwn(initial.label as object, 'errorCreatedAt'), false);
    assert.partialDeepStrictEqual(order.station().label, { errorCreatedAt: label.purchasedAt });
    for (const [listed, direct] of [
      [errors, rounded], [[second, first], rounded], [[second], rounded], [[second], undated], [[], undated], [errors, rounded],
    ] as const) {
      assert.partialDeepStrictEqual(await checkLabel(order, errorProvider(direct, () => listed)), { label, canRetryLabel: true });
      let scans = 0;
      const rates = await refreshRates(order, errorProvider(direct, () => ++scans === 2 ? [second] : listed));
      assert.equal(scans, 2);
      assert.partialDeepStrictEqual(rates, { label, canRetryLabel: true, rates: [{ rateId: 'rate-1' }] });
      assert.partialDeepStrictEqual(order.station().label, label);
    }
    await assertErrorBlocksPurchase(order, provider, { ...recent, label_id: 'newer', created_at: timestamp(900) }, tied ? 1 : 2,
      { reviewed: first });
  });
}

for (const check of [checkLabel, refreshRates]) {
  test(`${check.name} retains a more precise date first learned during a later scan`, async t => {
    const { recent } = datedLabels();
    const timestamp = (ms: number) => new Date(Date.parse(recent.created_at) + ms).toISOString();
    const current = { ...recent, label_id: 'current', created_at: timestamp(800) };
    const older = { ...recent, label_id: 'other', created_at: timestamp(400) };
    const direct = [{ ...current, created_at: timestamp(0) }];
    const order = labelOrder(t, {});
    const label = { labelId: current.label_id, status: 'error' };
    assert.partialDeepStrictEqual(await refreshRates(order, errorProvider(direct, () => direct)), { label, rates: [] });
    for (const rows of [[current, older], [older], [older, current]]) {
      const result = await check(order, errorProvider(direct, () => rows));
      assert.partialDeepStrictEqual(result, { label, canRetryLabel: true });
    }
  });
}

for (const method of ['lookup', 'rates']) {
  test(`tied errors with tracking only on direct lookup stay retryable during repeated ${method} requests`, async t => {
    const { recent } = datedLabels();
    const first = { ...recent, label_id: 'first' };
    const second = { ...recent, label_id: 'second' };
    const errors = [first, second];
    const order = labelOrder(t, {});
    const initial = await refreshRates(order, pendingShipmentProvider([first]));
    assert.partialDeepStrictEqual(initial, { label: { labelId: first.label_id }, rates: [] });
    const direct = errors.map(row => ({ ...row, tracking_number: `DIRECT-${row.label_id}` }));
    const provider = errorProvider(direct, () => errors);
    const check = method === 'lookup' ? checkLabel : refreshRates;
    const label = { labelId: second.label_id, status: 'error', trackingNumber: 'DIRECT-second' };
    if (method === 'rates') assert.partialDeepStrictEqual(await check(order, provider), {
      label: { labelId: first.label_id, trackingNumber: 'DIRECT-first' }, rates: [],
    });
    const changed = await check(order, provider);
    assert.partialDeepStrictEqual(changed, { label: { labelId: second.label_id } });
    assert.equal(changed.canRetryLabel, undefined);
    if (method === 'rates') assert.partialDeepStrictEqual(await check(order, provider), { label, rates: [] });
    for (const listed of [errors, [second, first], [first], [], errors]) {
      const result = await check(order, errorProvider(direct, () => listed));
      assert.partialDeepStrictEqual(result, { label, canRetryLabel: true });
      if (method === 'rates') assert.partialDeepStrictEqual(result.rates, [{ rateId: 'rate-1' }]);
      assert.partialDeepStrictEqual(order.station().label, label);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
    }
    assert.partialDeepStrictEqual(await refreshRates(order, provider), { label, canRetryLabel: true, rates: [{ rateId: 'rate-1' }] });
    await assertErrorBlocksPurchase(order, provider, { ...first, tracking_number: 'CHANGED' }, method === 'lookup' ? 1 : 2,
      { reviewed: direct[1] });
  });
}

async function quoteAfterTiedErrors(t: TestContext, tracked = false) {
  const { recent } = datedLabels();
  const errors = ['first', 'second'].map(label_id => ({
    ...recent, label_id, ...(tracked ? { tracking_number: `OLD-${label_id}` } : {}),
  }));
  const order = labelOrder(t, {});
  const fetch = pendingShipmentProvider(errors);
  const initial = await lookup(order, fetch);
  assert.equal(initial.response.status, 200);
  const { label, canRetryLabel } = await initial.response.json() as {
    label: { labelId: string; status: string }; canRetryLabel?: boolean;
  };
  assert.equal(label.status, 'error');
  assert.equal(Object.hasOwn(label, 'errorPeers'), false);
  assert.equal(canRetryLabel, undefined);
  const current = errors.find(entry => entry.label_id === label.labelId);
  const other = errors.find(entry => entry.label_id !== label.labelId);
  assert.ok(current && other);
  for (const labels of [errors, [...errors].reverse(), errors]) {
    const { response } = await lookup(order, pendingShipmentProvider(labels));
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { label, canRetryLabel: true });
  }
  assert.partialDeepStrictEqual(await refreshRates(order, fetch), { label, canRetryLabel: true, rates: [{ rateId: 'rate-1' }] });
  return { order, fetch, current, other, recent };
}

test('tied label errors settle on one retryable error even if the listing changes order', async t => {
  for (const scan of [1, 2]) await t.test(`a new tied error blocks purchase scan ${scan}`, async t => {
    const { order, fetch, current, other, recent } = await quoteAfterTiedErrors(t);
    const changed = pendingShipmentProvider(scan === 1 ? [recent, current, other] : [other, current, recent]);
    let scans = 0;
    let charges = 0;
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const { response } = await handleProfileWriteRequest(
      request(path, retryPurchaseBody(current)), order.env, path, {}, d1Dependencies(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') scans++;
        if (pathname === '/v2/labels/rates/rate-1') charges++;
        return (scans >= scan ? changed : fetch)(input, init);
      }),
    );
    assert.equal(charges, 0);
    assert.equal(response.status, 200);
    assert.equal(scans, scan);
    const latest = { labelId: recent.label_id, status: 'error' };
    assert.partialDeepStrictEqual(await response.json(), {
      alreadyPurchased: false, label: latest,
    });
    assert.equal(order.station().rateQuotes, undefined);
    assert.equal(order.station().labelPurchase, undefined);
    const checked = await lookup(order, changed);
    assert.equal(checked.response.status, 200);
    assert.partialDeepStrictEqual(await checked.response.json(), { label: latest, canRetryLabel: true });
  });
});

test('partial lists retain previously seen errors at the same timestamp when the current error changes', async t => {
  const { order, current, other, recent } = await quoteAfterTiedErrors(t);
  const fetch = pendingShipmentProvider([current, other, recent]);
  const check = async (listed: typeof recent) => {
    const { response } = await lookup(order, async (input, init) =>
      new URL(String(input)).pathname === '/v2/labels' ? Response.json({ labels: [listed] }) : fetch(input, init));
    assert.equal(response.status, 200);
    return await response.json() as CommerceDocumentData;
  };
  const changed = await check(recent);
  const label = { labelId: recent.label_id, status: 'error' };
  assert.partialDeepStrictEqual(changed, { label });
  assert.equal(changed.canRetryLabel, undefined);
  for (const listed of [other, current, recent]) {
    assert.partialDeepStrictEqual(await check(listed), { label, canRetryLabel: true });
  }
});

test('a previously seen tied error can gain tracking or become an active label before purchase', async t => {
  for (const active of [false, true]) await t.test(active ? 'verified active label' : 'new tracking', async t => {
    const { order, current, other } = await quoteAfterTiedErrors(t, true);
    const listed = { ...other, status: active ? 'completed' : 'error', tracking_number: 'LISTED' };
    const fetch = pendingShipmentProvider([current, listed]);
    let verified = false;
    let charges = 0;
    const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const { response } = await handleProfileWriteRequest(
      request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (active && pathname === `/v2/labels/${other.label_id}`) {
          verified = true;
          return Response.json({ ...listed, tracking_number: 'VERIFIED' });
        }
        if (pathname === '/v2/labels/rates/rate-1') charges++;
        return fetch(input, init);
      }),
    );
    assert.equal(charges, 0);
    assert.equal(response.status, 200);
    assert.equal(verified, active);
    const label = { labelId: other.label_id, status: listed.status, trackingNumber: active ? 'VERIFIED' : 'LISTED' };
    assert.partialDeepStrictEqual(await response.json(), { alreadyPurchased: active, label });
    assert.partialDeepStrictEqual(order.station().label, label);
    assert.equal(order.read().fulfillmentTrackingCode, active ? 'VERIFIED' : undefined);
    assert.equal(order.station().rateQuotes, undefined);
    assert.equal(order.station().labelPurchase, undefined);
  });
});

test('a second scan listing only a known tied error keeps the checked label retryable', async t => {
  const { order, current, other, fetch } = await quoteAfterTiedErrors(t);
  let scans = 0;
  let charges = 0;
  const provider: ProfileProviderFetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels' && ++scans === 2) return Response.json({ labels: [other] });
    if (pathname === '/v2/labels/rates/rate-1') {
      assert.equal(init?.method, 'POST');
      charges++;
      return Response.json(providerLabel);
    }
    return fetch(input, init);
  };
  const quote = await refreshRates(order, provider);
  assert.equal(scans, 2);
  assert.equal(charges, 0);
  assert.partialDeepStrictEqual(quote, { label: { labelId: current.label_id }, canRetryLabel: true, rates: [{ rateId: 'rate-1' }] });
  scans = 0;
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(
    request(path, retryPurchaseBody(current)), order.env, path, {}, d1Dependencies(provider),
  );
  assert.equal(response.status, 200);
  assert.equal(scans, 2);
  assert.equal(charges, 1);
  assert.partialDeepStrictEqual(await response.json(), {
    alreadyPurchased: false, label: { labelId: providerLabel.label_id, status: 'completed' },
  });
});

test('a verified candidate void keeps historical errors from replacing the stored void or clearing fresh quotes', async t => {
  const { current, older, candidate } = datedLabels();
  const label = { ...storedLabel, status: 'voided', purchasedAt: Date.parse(current.created_at) };
  const order = labelOrder(t, { label, rateQuotes, ratesUpdatedAt: NOW_MS });
  let verifications = 0;
  const listed = [candidate, older, current];
  for (const labels of [listed, listed, [older, current]]) {
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json(current);
      if (pathname === '/v2/labels') return Response.json({ labels });
      assert.equal(pathname, '/v2/labels/candidate');
      verifications++;
      return Response.json({ ...candidate, voided: true });
    });
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { label });
    assert.deepEqual(order.station().label, label);
    assert.deepEqual(order.station().rateQuotes, rateQuotes);
    assert.equal(verifications, 1);
  }
  await order.patch({ 'shipstation.shipmentId': 'shipment-2', 'shipstation.label': commerceFieldValue.delete() });
  const { response } = await lookup(order, async () => Response.json({ labels: [{ ...older, shipment_id: 'shipment-2' }] }));
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), { label: { labelId: 'older', shipmentId: 'shipment-2', status: 'error' } });
});

test('a concurrent confirmed void prevents a late historical error from clearing the quote', async t => {
  const { candidate, older } = datedLabels();
  const order = labelOrder(t, { rateQuotes });
  const late = await lookup(order, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels');
    const checked = await lookup(order, async nested => {
      const { pathname } = new URL(String(nested));
      if (pathname === '/v2/labels') return Response.json({ labels: [candidate] });
      assert.equal(pathname, '/v2/labels/candidate');
      return Response.json({ ...candidate, voided: true });
    });
    assert.equal(checked.response.status, 200);
    return Response.json({ labels: [older] });
  });
  assert.equal(late.response.status, 409);
  assert.deepEqual(order.station().voidedLabelIds, ['candidate']);
  assert.equal(order.station().label, undefined);
  assert.deepEqual(order.station().rateQuotes, rateQuotes);
});

test('a candidate void cannot hide an error using only its listing date or the local observation time', async t => {
  const { current, candidate, recent } = datedLabels();
  for (const created_at of [undefined, candidate.created_at]) {
    const order = labelOrder(t, { label: { ...storedLabel, status: 'voided', purchasedAt: Date.parse(current.created_at) } });
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json(current);
      if (pathname === '/v2/labels') {
        return Response.json({ labels: [{ ...candidate, created_at: new Date(NOW_MS).toISOString() }, recent, current] });
      }
      assert.equal(pathname, '/v2/labels/candidate');
      return Response.json({ ...candidate, created_at, voided: true });
    });
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { label: { labelId: 'recent', status: 'error' } });
  }
});

for (const discovered of [false, true]) {
  test(`rate and purchase scans ignore errors older than the ${discovered ? 'newly verified void' : 'current retired label'}`, async t => {
    const { current, older, candidate, recent } = datedLabels();
    const retired = discovered ? current : { ...current, created_at: candidate.created_at };
    const firstScan = discovered ? [candidate, older, current] : [retired, older];
    for (const path of [FULFILLMENT_SHIPSTATION_RATES_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH] as const) {
      const purchase = path === FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
      for (const recentOnScan of [0, 1, 2]) {
        const label = { ...storedLabel, status: 'voided', ...(discovered ? { purchasedAt: Date.parse(current.created_at) } : {}) };
        const order = labelOrder(t, { label, voidedLabelIds: discovered ? [] : [label.labelId], rateQuotes });
        let scans = 0;
        const actions: string[] = [];
        const fetch: ProfileProviderFetch = async input => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v2/labels') {
            scans++;
            return Response.json({ labels: [
              ...(scans === recentOnScan ? [recent] : []), ...(scans === 1 ? firstScan : [older]),
            ] });
          }
          if (pathname === '/v2/labels/candidate') return Response.json({ ...candidate, voided: true });
          if (pathname === '/v2/shipments/shipment-1') return Response.json({
            shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_FROM,
            packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
          });
          if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
          if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
          actions.push(pathname);
          if (purchase) return Response.json({ ...providerLabel, label_id: 'purchased' });
          return Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed', rates: [SHIPSTATION_RATE] });
        };
        const { response } = await handleProfileWriteRequest(
          request(path, purchase ? LABEL_PURCHASE_BODY : lookupBody), order.env, path, {}, d1Dependencies(fetch),
        );
        assert.equal(response.status, 200);
        assert.equal(scans, recentOnScan || 2);
        assert.deepEqual(actions, recentOnScan ? [] : [purchase ? '/v2/labels/rates/rate-1' : '/v2/rates']);
        const expected = recentOnScan ? { labelId: 'recent', status: 'error' } : purchase ? { labelId: 'purchased' } : label;
        assert.partialDeepStrictEqual(await response.json(), { label: expected });
        assert.partialDeepStrictEqual(order.station().label, expected);
        assert.equal(order.station().labelPurchase, undefined);
        assert.equal(order.station().ratesClaimId, undefined);
      }
    }
  });
}

for (const path of [FULFILLMENT_SHIPSTATION_RATES_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH] as const) {
  const purchase = path === FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  for (const scan of [1, 2]) {
    test(`${purchase ? 'purchase' : 'rate'} scan ${scan} checks later labels when the first verified error predates a void`, async t => {
      const { current, older, candidate, recent } = datedLabels();
      const stale = { ...older, status: 'completed' };
      const active = { ...providerLabel, label_id: 'active' };
      for (const mode of ['recent', 'undated', 'late void', 'listed void', 'current void', 'verified error', 'active']) await t.test(mode, async t => {
        const lateVoid = mode === 'late void' || mode === 'active';
        const retired = lateVoid ? current : candidate;
        const order = labelOrder(t, {
          rateQuotes, voidedLabelIds: [retired.label_id],
          ...(mode === 'current void' ? {
            label: { ...storedLabel, labelId: retired.label_id, status: 'voided', purchasedAt: Date.parse(retired.created_at) },
          } : {}),
          latestVoidedLabel: { shipmentId: 'shipment-1', createdAt: Date.parse(retired.created_at) },
        });
        const labels = [
          stale,
          ...(mode === 'listed void' ? [{ ...stale, label_id: 'listed', status: 'voided' }] : []),
          ...(mode === 'current void' ? [{ ...retired, status: 'voided', created_at: new Date(NOW_MS).toISOString() }] : []),
          { ...recent, ...(mode === 'undated' ? { created_at: undefined } : {}),
            ...(mode === 'verified error' ? { status: 'processing' } : {}) },
          ...(lateVoid ? [candidate] : []), ...(mode === 'active' ? [active] : []),
        ];
        let scans = 0;
        const unexpected: string[] = [];
        const fetch: ProfileProviderFetch = async input => {
          const { pathname } = new URL(String(input));
          if (pathname === '/v2/labels') return Response.json({ labels: ++scans === scan ? labels : [] });
          if (pathname === '/v2/labels/older') return Response.json(older);
          if (pathname === '/v2/labels/recent') return Response.json(recent);
          if (pathname === '/v2/labels/candidate') return Response.json({ ...candidate, voided: true });
          if (pathname === '/v2/labels/active') return Response.json({ ...active, tracking_number: 'VERIFIED' });
          if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
          if (pathname === '/v2/shipments/shipment-1') return Response.json({
            shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_FROM,
            packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
          });
          unexpected.push(pathname);
          return Response.json({}, { status: 500 });
        };
        const { response } = await handleProfileWriteRequest(
          request(path, purchase ? LABEL_PURCHASE_BODY : lookupBody), order.env, path, {}, d1Dependencies(fetch),
        );
        assert.deepEqual(unexpected, []);
        assert.equal(scans, scan);
        assert.equal(response.status, 200);
        const label = mode === 'active' ? { labelId: 'active', status: 'completed', trackingNumber: 'VERIFIED' }
          : { labelId: 'recent', status: 'error' };
        assert.partialDeepStrictEqual(await response.json(), { label });
        assert.partialDeepStrictEqual(order.station().label, label);
        assert.deepEqual(order.station().latestVoidedLabel, { shipmentId: 'shipment-1', createdAt: Date.parse(candidate.created_at) });
        assert.equal(order.station().ratesClaimId, undefined);
        assert.equal(order.station().labelPurchase, undefined);
      });
    });
  }
}

test('a retired label ahead of a new error cannot bypass verification of an older active label', async t => {
  const order = labelOrder(t, { voidedLabelIds: [storedLabel.labelId] });
  const failed = { ...providerLabel, label_id: 'failed', status: 'error' };
  const older = { ...providerLabel, label_id: 'older' };
  let verified = false;
  const { response } = await lookup(order, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel, failed, older] });
    assert.equal(pathname, '/v2/labels/older');
    verified = true;
    return Response.json({ ...older, voided: true });
  });
  assert.equal(response.status, 200);
  assert.equal(verified, true);
  assert.partialDeepStrictEqual(await response.json(), { label: { labelId: 'failed', status: 'error' } });
});

test('a retired label contradicted anywhere in the list requires verification before resolving an unknown purchase', async t => {
  const purchase = voidedPurchase(storedLabel.labelId);
  const candidates = ['first', 'second'].map(label_id => ({
    ...providerLabel, label_id, tracking_number: 'OLD', label_download: { pdf: 'https://labels.example/stale.pdf' },
  }));
  for (const status of ['completed', 'processing', 'error']) {
    for (const first of [true, false]) {
      const order = labelOrder(t, { voidedLabelIds: [storedLabel.labelId], labelPurchase: purchase });
      const retired = { ...providerLabel, status };
      const calls: string[] = [];
      const { response } = await lookupWithTracking(order, async input => {
        const { pathname } = new URL(String(input));
        calls.push(pathname);
        if (pathname === '/v2/labels') {
          return Response.json({ labels: first ? [retired, ...candidates] : [...candidates, retired] });
        }
        const label = candidates.find(candidate => pathname === `/v2/labels/${candidate.label_id}`);
        assert.ok(label);
        return Response.json({ ...label, voided: true });
      });
      assert.equal(response.status, 200);
      assert.deepEqual(calls, ['/v2/labels', '/v2/labels/first', '/v2/labels/second']);
      assert.deepEqual(await response.json(), {
        deliveryId: 7, shipmentId: 'shipment-1', purchaseUnknown: true, fulfillmentTrackingCode: null,
      });
      assert.deepEqual(order.station().labelPurchase, purchase);
      assert.deepEqual(order.station().voidedLabelIds, [storedLabel.labelId, 'first', 'second']);
      assert.equal(order.station().label, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
    }
  }
});

test('directly verified voids block stale lists across lookups and preserve the purchase and tracking snapshot', async t => {
  for (const failLater of [false, true]) {
    const purchase = voidedPurchase('retired');
    const order = labelOrder(t, {
      label: { ...storedLabel, shipmentId: 'previous' }, labelPurchase: purchase, voidedLabelIds: ['retired'],
    });
    const candidate = { ...providerLabel, label_id: 'candidate', tracking_number: 'VOID',
      label_download: { pdf: 'https://labels.example/stale.pdf' } };
    const manual = 'https://tracking.example/manual';
    let scans = 0;
    let verifications = 0;
    const fetch: ProfileProviderFetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, shipment_id: 'previous', voided: true });
      if (pathname === '/v2/labels') return Response.json({ labels: ++scans === 1
        ? [providerLabel, candidate, ...(failLater ? [{ ...candidate, label_id: 'unavailable' }] : [])]
        : [candidate] });
      if (pathname === '/v2/labels/unavailable') return Response.json({}, { status: 503 });
      assert.equal(pathname, '/v2/labels/candidate');
      verifications++;
      await order.patch({ fulfillmentTrackingCode: manual,
        shipstation: { ...order.station(), voidedLabelIds: ['retired', storedLabel.labelId, 'concurrent'] } });
      return Response.json({ ...candidate, voided: true });
    };
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    let version: number | undefined;
    for (let check = 1; check <= 2; check++) {
      const req = request(path, lookupBody);
      req.headers.set('X-Mons-Order-Tracking', '2');
      const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(fetch));
      version ??= (await order.repository.get(order.key))?.version;
      if (check === 1 && failLater) assert.equal(response.status, 502);
      else {
        assert.equal(response.status, 200);
        assert.deepEqual(await response.json(), {
          deliveryId: 7, shipmentId: 'shipment-1', purchaseUnknown: true, fulfillmentTrackingCode: manual,
          fulfillmentTrackingVersion: version,
        });
      }
      assert.deepEqual(order.station(), {
        shipmentId: 'shipment-1', labelPurchase: purchase, voidedLabelIds: ['retired', 'label-1', 'concurrent', 'candidate'],
      });
      assert.equal(order.read().fulfillmentTrackingCode, manual);
    }
    assert.equal(verifications, 1);
  }
});

test('disconnect during a further lookup retains the void already confirmed by ID', async t => {
  const purchase = voidedPurchase(storedLabel.labelId);
  const order = labelOrder(t, { voidedLabelIds: ['label-1'], labelPurchase: purchase });
  const client = new AbortController();
  const reason = new DOMException('Client disconnected', 'AbortError');
  const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
  const candidate = { ...providerLabel, label_id: 'candidate', tracking_number: 'VOID' };
  const req = new Request(request(path, lookupBody), { signal: client.signal });
  await assert.rejects(handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel, candidate, { ...candidate, label_id: 'later' }] });
    if (pathname === '/v2/labels/candidate') return Response.json({ ...candidate, voided: true });
    assert.equal(pathname, '/v2/labels/later');
    client.abort(reason);
    throw init?.signal?.reason ?? reason;
  })), error => error === reason);
  assert.deepEqual(order.station().voidedLabelIds, ['label-1', 'candidate']);
  const { response } = await lookup(order, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels');
    return Response.json({ labels: [candidate] });
  });
  assert.deepEqual(await response.json(), { deliveryId: 7, shipmentId: 'shipment-1', purchaseUnknown: true });
  assert.deepEqual(order.station().labelPurchase, purchase);
});

test('a discovered void survives a concurrent claim or label change only on the same shipment', async t => {
  const changes: CommerceDocumentData[] = [
    { shipmentId: 'replacement' },
    { label: { ...storedLabel, labelId: 'replacement' } },
    { labelPurchase: { status: 'purchasing', requestId: 'new', claimedAt: NOW_MS, claimedBy: OWNER } },
    { ratesClaimId: 'replacement', ratesClaimedBy: OWNER, ratesClaimedAt: NOW_MS },
  ];
  for (const change of changes) {
    const order = labelOrder(t, { voidedLabelIds: ['label-1'] });
    const candidate = { ...providerLabel, label_id: 'candidate' };
    const changed = { ...order.station(), ...change };
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel, candidate] });
      assert.equal(pathname, '/v2/labels/candidate');
      await order.patch({ shipstation: changed });
      return Response.json({ ...candidate, voided: true });
    });
    assert.equal(response.status, 409);
    assert.deepEqual(order.station(), change.shipmentId ? changed : { ...changed, voidedLabelIds: ['label-1', 'candidate'] });
  }
});

test('a direct void of the stored label survives a new claim or a replacement on its shipment', async t => {
  const label = { ...storedLabel, trackingNumber: 'OLD' };
  const replacement = { ...storedLabel, labelId: 'replacement', trackingNumber: 'NEW' };
  const changes: CommerceDocumentData[] = [
    { label: replacement },
    { labelPurchase: { status: 'purchasing', requestId: 'new', claimedAt: NOW_MS, claimedBy: OWNER } },
    { ratesClaimId: 'replacement', ratesClaimedBy: OWNER, ratesClaimedAt: NOW_MS },
  ];
  for (const change of changes) {
    const order = labelOrder(t, { label, voidedLabelIds: ['earlier'] }, { fulfillmentTrackingCode: 'OLD' });
    const changed = { ...order.station(), ...change };
    const { response } = await lookup(order, async input => {
      assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
      await order.patch({ shipstation: changed, fulfillmentTrackingCode: change.label ? 'NEW' : 'OLD' });
      return Response.json({ ...providerLabel, voided: true });
    });
    assert.equal(response.status, 409);
    if (change.label) {
      assert.deepEqual(order.station(), { ...changed, voidedLabelIds: ['earlier', 'label-1'] });
      assert.equal(order.read().fulfillmentTrackingCode, 'NEW');
    } else {
      assert.partialDeepStrictEqual(order.station(), { ...change, label: { ...label, status: 'voided' } });
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
    }
  }
});

test('a purchase sees a confirmed void while a lookup is still checking the next candidate', async t => {
  const order = labelOrder(t, { rateQuotes });
  const candidate = { ...providerLabel, tracking_number: 'STALE', label_download: { pdf: 'https://labels.example/stale.pdf' } };
  const later = { ...providerLabel, label_id: 'later' };
  const replacement = { ...providerLabel, label_id: 'replacement' };
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const calls: string[] = [];
  let scans = 0;
  const purchaseFetch: ProfileProviderFetch = async input => {
    const { pathname } = new URL(String(input));
    calls.push(pathname);
    if (pathname === '/v2/labels') return Response.json({ labels: ++scans === 1 ? [] : [candidate, replacement] });
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (pathname === '/v2/labels/label-1') return Response.json(candidate);
    assert.equal(pathname, '/v2/labels/replacement');
    return Response.json({ ...replacement, tracking_number: 'VERIFIED' });
  };
  let purchase: Response | undefined;
  const { response } = await lookup(order, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [candidate, later] });
    if (pathname === '/v2/labels/label-1') return Response.json({ ...candidate, voided: true });
    assert.equal(pathname, '/v2/labels/later');
    const result = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {}, d1Dependencies(purchaseFetch));
    purchase = result.response;
    return Response.json({ ...later, voided: true });
  });
  assert.equal(response.status, 409);
  assert.equal(purchase?.status, 200);
  assert.deepEqual(calls, ['/v2/labels', '/v2/rates/rate-1', '/v2/labels', '/v2/labels/replacement']);
  assert.deepEqual(await purchase.json(), {
    deliveryId: 7, shipmentId: 'shipment-1', alreadyPurchased: true,
    label: { ...storedLabel, labelId: 'replacement', trackingNumber: 'VERIFIED', purchasedAt: NOW_MS },
  });
  assert.deepEqual(order.station().voidedLabelIds, ['label-1', 'later']);
  assert.partialDeepStrictEqual(order.station().label, { labelId: 'replacement', status: 'completed' });
  assert.equal(order.read().fulfillmentTrackingCode, 'VERIFIED');
});

test('a void confirmed during the second rates or purchase scan defeats a stale active response by ID', async t => {
  const candidate = { ...providerLabel, label_id: 'candidate', tracking_number: 'STALE',
    label_download: { pdf: 'https://labels.example/stale.pdf' } };
  for (const path of [FULFILLMENT_SHIPSTATION_RATES_PATH, FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH] as const) {
    const purchase = path === FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
    const order = labelOrder(t, { rateQuotes });
    const requested = Promise.withResolvers<void>();
    const confirm = Promise.withResolvers<void>();
    const checking = lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [candidate] });
      assert.equal(pathname, '/v2/labels/candidate');
      requested.resolve();
      await confirm.promise;
      return Response.json({ ...candidate, voided: true });
    }).finally(requested.resolve);
    await requested.promise;

    let scans = 0;
    let claimed: CommerceDocumentData | undefined;
    let afterVoid: CommerceDocumentData | undefined;
    const calls: string[] = [];
    const fetch: ProfileProviderFetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      calls.push(`${init?.method} ${pathname}`);
      if (pathname === '/v2/labels') return Response.json({ labels: ++scans === 1 ? [] : [candidate] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') return Response.json({
        shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_FROM,
        packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
      });
      assert.equal(pathname, '/v2/labels/candidate');
      claimed = order.station();
      confirm.resolve();
      await checking;
      afterVoid = order.station();
      return Response.json(candidate);
    };
    const { response } = await handleProfileWriteRequest(
      request(path, purchase ? LABEL_PURCHASE_BODY : lookupBody), order.env, path, {}, d1Dependencies(fetch),
    ).finally(confirm.resolve);
    assert.equal((await checking).response.status, 409, path);
    assert.deepEqual(calls, ['GET /v2/labels',
      ...(purchase ? ['GET /v2/rates/rate-1'] : ['GET /v2/shipments/shipment-1', 'PUT /v2/shipments/shipment-1']),
      'GET /v2/labels', 'GET /v2/labels/candidate',
    ]);
    assert.ok(claimed);
    if (purchase) assert.partialDeepStrictEqual(claimed.labelPurchase, { status: 'purchasing', requestId: LABEL_PURCHASE_BODY.requestId });
    else assert.equal(typeof claimed.ratesClaimId, 'string');
    assert.deepEqual(afterVoid, { ...claimed, voidedLabelIds: ['candidate'] });
    assert.equal(response.status, 409, path);
    assert.doesNotMatch(await response.text(), /STALE|stale\.pdf/);
    assert.deepEqual(order.station().voidedLabelIds, ['candidate']);
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
  }
});

test('confirming a concurrent adoption was voided clears only its automatic tracking and preserves the claim', async t => {
  const candidate = { ...providerLabel, label_id: 'candidate', tracking_number: 'STALE' };
  const claim = { ratesClaimId: 'new', ratesClaimedAt: NOW_MS, ratesClaimedBy: OWNER };
  for (const tracking of ['STALE', 'manual']) {
    const order = labelOrder(t, {});
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [candidate] });
      assert.equal(pathname, '/v2/labels/candidate');
      await order.patch({
        fulfillmentTrackingCode: tracking,
        shipstation: { ...order.station(), ...claim, label: { ...storedLabel, labelId: 'candidate', trackingNumber: 'STALE' } },
      });
      return Response.json({ ...candidate, voided: true });
    });
    assert.equal(response.status, 409);
    const voided = { labelId: 'candidate', status: 'voided' };
    assert.partialDeepStrictEqual(order.station(), { ...claim, label: voided, voidedLabelIds: ['candidate'] });
    assert.equal(order.read().fulfillmentTrackingCode, tracking === 'STALE' ? undefined : tracking);
    const retry = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [candidate] });
      assert.equal(pathname, '/v2/labels/candidate');
      return Response.json(candidate);
    });
    assert.equal(retry.response.status, 200);
    assert.partialDeepStrictEqual(await retry.response.json(), { label: voided });
    assert.partialDeepStrictEqual(order.station(), { ...claim, label: voided });
    assert.equal(order.read().fulfillmentTrackingCode, tracking === 'STALE' ? undefined : tracking);
  }
});

test('retiring a provider-confirmed void cancels the pending email for the old shipment', async t => {
  const label = { ...storedLabel, carrierCode: 'usps', trackingNumber: 'OLD' };
  const order = labelOrder(t, { label }, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
  const outbox = () => order.repository.notificationOutbox.get(order.key.path, 'shipped');
  const req = request(FULFILLMENT_ORDER_STATUS_PATH, { ...lookupBody, status: 'Shipped' });
  req.headers.set('X-Mons-Expected-Status', 'Preparing');
  const shipped = await handleProfileWriteRequest(
    req, order.env, FULFILLMENT_ORDER_STATUS_PATH, {}, d1Dependencies(async () => assert.fail('Unexpected provider call')),
  );
  assert.equal(shipped.response.status, 200);
  assert.equal((await outbox())?.state, 'pending');
  await order.patch({ shipstation: { shipmentId: 'shipment-2', label } });
  const { response } = await lookup(order, async input => new URL(String(input)).pathname === '/v2/labels/label-1'
    ? Response.json({ ...providerLabel, status: 'voided' }) : Response.json({ labels: [] }));
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { deliveryId: 7, shipmentId: 'shipment-2' });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
  assert.equal((await outbox())?.state, 'cancelled');
});

test('a direct lookup can correct the shipment of an active label without copying stale details', async t => {
  const stale = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const manual = 'https://tracking.example/manual';
  for (const [status, confirmed, tracking, saved] of [
    ['completed', 'processing', undefined, null],
    ['processing', 'completed', 'NEW', 'NEW'],
    ['error', 'completed', 'NEW', manual],
  ] as const) {
    const label = {
      ...storedLabel, status, shipmentId: 'previous', trackingNumber: 'OLD', carrierCode: 'usps',
      rateId: 'old-rate', trackable: false, totalCost: { amount: 9, currency: 'usd' }, purchasedBy: OWNER,
    };
    const order = labelOrder(t, { label, labelPurchase: voidedPurchase('earlier'), voidedLabelIds: ['earlier'] },
      { fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: stale });
    const { response } = await lookupWithTracking(order, async input => {
      assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
      if (saved === manual) await order.patch({ fulfillmentTrackingCode: manual });
      return Response.json({ ...providerLabel, status: confirmed, tracking_number: tracking });
    });
    assert.equal(response.status, 200);
    const corrected = {
      ...storedLabel, status: confirmed, purchasedAt: NOW_MS, ...(tracking ? { trackingNumber: tracking } : {}),
    };
    assert.deepEqual(await response.json(), {
      deliveryId: 7, shipmentId: 'shipment-1', label: corrected, fulfillmentTrackingCode: saved,
    });
    assert.deepEqual(order.station(), {
      shipmentId: 'shipment-1',
      label: { ...corrected, recordedBy: OWNER },
      voidedLabelIds: ['earlier'],
    });
    assert.equal(order.read().fulfillmentTrackingCode, saved ?? undefined);
  }
});

test('an active shipment correction uses the verified carrier to retire only the old tracking number', async t => {
  const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;
  const label = { ...storedLabel, shipmentId: 'previous', status: 'processing', trackingNumber: 'OLD' };
  for (const [saved, firstNumber, firstCode, finalCode] of [
    [url('OLD'), undefined, null, url('FINAL')],
    [url('OLD'), 'NEW', url('NEW'), url('FINAL')],
    [url('NEW'), 'NEW', url('NEW'), url('NEW')],
    [url('MANUAL'), undefined, url('MANUAL'), url('MANUAL')],
  ] as const) {
    const order = labelOrder(t, { label }, { fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: saved });
    const check = async (number: string | undefined, expected: string | null) => {
      const { response } = await lookupWithTracking(order, async () => Response.json({
        ...providerLabel, status: number ? 'completed' : 'processing', carrier_code: 'usps', tracking_number: number,
      }));
      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(await response.json(), { fulfillmentTrackingCode: expected });
      assert.equal((order.station().label as CommerceDocumentData).trackingNumber, number);
      assert.equal(order.read().fulfillmentTrackingCode, expected ?? undefined);
      const { orders: [buyer] } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
      assert.equal(buyer.fulfillmentTrackingCode, expected ?? undefined);
    };
    await check(firstNumber, firstCode);
    await check('FINAL', finalCode);
  }
});

test('an inactive label reported on the current shipment cannot retire a mismatched label without a verified replacement', async t => {
  const label = { ...storedLabel, shipmentId: 'previous', status: 'processing', trackingNumber: 'OLD' };
  const purchase = voidedPurchase('earlier');
  const replacement = { ...providerLabel, label_id: 'replacement' };
  for (const status of ['error', 'voided']) {
    for (const mode of ['empty', 'same-id', 'wrong-shipment', 'inactive', 'active']) {
      const order = labelOrder(t, { label, labelPurchase: purchase, voidedLabelIds: ['earlier'] }, { fulfillmentTrackingCode: 'OLD' });
      const calls: string[] = [];
      const { response } = await lookupWithTracking(order, async input => {
        const { pathname, searchParams } = new URL(String(input));
        calls.push(pathname);
        if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, status });
        assert.deepEqual(order.station().label, label);
        assert.equal(order.read().fulfillmentTrackingCode, 'OLD');
        if (pathname === '/v2/labels') {
          assert.equal(searchParams.get('shipment_id'), 'shipment-1');
          const stale = { ...replacement, tracking_number: 'STALE', label_download: { pdf: 'https://labels.example/stale.pdf' } };
          return Response.json({ labels: mode === 'empty' ? [] : mode === 'same-id' ? [providerLabel] : [providerLabel, stale] });
        }
        assert.equal(pathname, '/v2/labels/replacement');
        return Response.json({
          ...replacement, shipment_id: mode === 'wrong-shipment' ? 'previous' : 'shipment-1',
          status: mode === 'inactive' ? 'error' : 'completed', tracking_number: 'NEW',
          label_download: { pdf: 'https://labels.example/verified.pdf' },
        });
      });
      const context = `${status} / ${mode}`;
      assert.deepEqual(calls, ['/v2/labels/label-1', '/v2/labels',
        ...(mode === 'empty' || mode === 'same-id' ? [] : ['/v2/labels/replacement']),
      ], context);
      assert.deepEqual(order.station().voidedLabelIds, status === 'voided' ? ['earlier', label.labelId] : ['earlier'], context);
      if (mode !== 'active') {
        assert.equal(response.status, 409, context);
        assert.deepEqual(order.station().label, label);
        assert.deepEqual(order.station().labelPurchase, purchase);
        assert.equal(order.read().fulfillmentTrackingCode, 'OLD');
        continue;
      }
      assert.equal(response.status, 200, context);
      const verified = { labelId: 'replacement', shipmentId: 'shipment-1', status: 'completed', trackingNumber: 'NEW', purchasedAt: NOW_MS };
      assert.deepEqual(await response.json(), {
        deliveryId: 7, shipmentId: 'shipment-1', label: verified,
        labelDownloadUrl: 'https://labels.example/verified.pdf', fulfillmentTrackingCode: 'NEW',
      });
      assert.deepEqual(order.station().label, { ...verified, recordedBy: OWNER });
      assert.equal(order.station().labelPurchase, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, 'NEW');
    }
  }
});

test('a corrected error identifies obsolete tracking before discovery fails and keeps unrelated manual links', async t => {
  const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;
  const manual = 'https://tracking.example/manual';
  for (const [stored, observed, code] of [
    [{ carrierCode: 'usps' }, { tracking_number: 'OLD' }, url('OLD')],
    [{ trackingNumber: 'OLD' }, { carrier_code: 'usps' }, url('OLD')],
    [{ carrierCode: 'usps' }, { tracking_number: 'OLD' }, manual],
  ] as const) {
    const label = { ...storedLabel, shipmentId: 'previous', status: 'processing', ...stored };
    const labelPurchase = { status: 'failed', requestId: 'original' };
    const order = labelOrder(t, { label, labelPurchase }, { fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: code });
    const replacement = { ...providerLabel, label_id: 'replacement', tracking_number: 'NEW', carrier_code: 'usps' };
    let checks = 0;
    const check = () => lookupWithTracking(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') {
        return Response.json({ ...providerLabel, status: 'error', ...(checks++ ? {} : observed) });
      }
      if (pathname === '/v2/labels/replacement') return Response.json(replacement);
      assert.equal(pathname, '/v2/labels');
      return checks === 1 ? Response.json({}, { status: 503 }) : Response.json({ labels: [replacement] });
    });
    const buyer = async () => (await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 })).orders[0];
    assert.equal((await check()).response.status, 502);
    assert.deepEqual(order.station().label, label);
    assert.deepEqual(order.station().labelPurchase, labelPurchase);
    assert.equal(order.read().fulfillmentTrackingCode, code === manual ? manual : undefined);
    assert.equal((await buyer()).fulfillmentTrackingCode, code === manual ? manual : undefined);
    const { response } = await check();
    const expected = code === manual ? manual : url('NEW');
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { label: { labelId: 'replacement' }, fulfillmentTrackingCode: expected });
    assert.equal((await buyer()).fulfillmentTrackingCode, expected);
    assert.equal(order.station().labelPurchase, undefined);
    assert.equal(order.station().voidedLabelIds, undefined);
  }
});

test('a conflicting void can later be confirmed on the original shipment without reviving the ID', async t => {
  const old = { ...storedLabel, shipmentId: 'previous', trackingNumber: 'OLD' };
  const order = labelOrder(t, { label: old }, { fulfillmentTrackingCode: 'OLD' });
  for (const [details, expectedStatus] of [
    [{ ...providerLabel, voided: true }, 409],
    [providerLabel, 409],
    [{ ...providerLabel, shipment_id: old.shipmentId, voided: true }, 200],
  ] as const) {
    const { response } = await lookupWithTracking(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json(details);
      assert.equal(pathname, '/v2/labels');
      return Response.json({ labels: [providerLabel] });
    });
    assert.equal(response.status, expectedStatus);
    assert.deepEqual(order.station().voidedLabelIds, [old.labelId]);
    assert.deepEqual(order.station().label, expectedStatus === 200 ? undefined : old);
    assert.equal(order.read().fulfillmentTrackingCode, expectedStatus === 200 ? undefined : 'OLD');
  }
});

test('a conflicting label requires confirmation of the exact previous label and shipment to retire it', async t => {
  const old = { ...storedLabel, shipmentId: 'previous', trackingNumber: 'OLD' };
  const confirmed = { ...providerLabel, shipment_id: old.shipmentId, voided: true };
  for (const [details, expectedStatus] of [
    [{ ...confirmed, voided: false }, 409],
    [{ ...confirmed, shipment_id: 'other' }, 409],
    [{ ...confirmed, label_id: 'other' }, 502],
    [{ ...providerLabel, label_id: 'other' }, 502],
    [{ ...providerLabel, shipment_id: 'other' }, 409],
    [{ ...providerLabel, shipment_id: old.shipmentId, status: 'error' }, 409],
  ] as const) {
    const order = labelOrder(t, { label: old }, { fulfillmentTrackingCode: 'OLD' });
    const before = order.read();
    const { response } = await lookup(order, async () => Response.json(details));
    assert.equal(response.status, expectedStatus);
    assert.deepEqual(order.read(), before);
  }
});

test('a void or shipment correction cannot overwrite a label or shipment changed during the lookup', async t => {
  const old = { ...storedLabel, shipmentId: 'previous', trackingNumber: 'OLD' };
  for (const station of [
    { shipmentId: 'shipment-2', label: old },
    { shipmentId: 'shipment-1', label: { ...old, labelId: 'replacement' } },
    { shipmentId: 'shipment-1', label: { ...old, shipmentId: 'other' } },
    { shipmentId: 'shipment-1', label: { ...old, trackingNumber: 'updated' } },
  ]) {
    for (const details of [providerLabel, { ...providerLabel, shipment_id: old.shipmentId, voided: true }]) {
      const order = labelOrder(t, { label: old }, { fulfillmentTrackingCode: 'OLD' });
      const { response } = await lookup(order, async () => {
        await order.patch({ shipstation: station });
        return Response.json(details);
      });
      assert.equal(response.status, 409);
      assert.deepEqual(order.station(), station);
      assert.equal(order.read().fulfillmentTrackingCode, 'OLD');
    }
  }
});

test('only opted-in label checks return saved tracking and concurrent manual edits win', async t => {
  const manual = 'https://tracking.example/manual';
  for (const optIn of [false, true]) {
    const order = labelOrder(t, { label: { ...storedLabel, shipmentId: 'previous', trackingNumber: 'OLD' } }, {
      fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD',
    });
    const path = FULFILLMENT_SHIPSTATION_LABEL_PATH;
    const req = request(path, lookupBody);
    req.headers.set('X-Mons-Tracking', 'label');
    if (optIn) req.headers.set('X-Mons-Order-Tracking', '1');
    const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') {
        await order.patch({ fulfillmentTrackingCode: manual });
        return Response.json({ ...providerLabel, shipment_id: 'previous', carrier_code: 'usps', voided: true });
      }
      assert.equal(pathname, '/v2/labels');
      return Response.json({ labels: [] });
    }));
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {
      deliveryId: lookupBody.deliveryId, shipmentId: 'shipment-1', ...(optIn ? { fulfillmentTrackingCode: manual } : {}),
    });
    assert.equal(order.read().fulfillmentTrackingCode, manual);
  }
});

test('empty label scans return the tracking saved during discovery, including after retirement', async t => {
  for (const retire of [false, true]) {
    for (const tracking of ['https://tracking.example/manual', null]) {
      const order = labelOrder(t, retire ? {
        label: { ...storedLabel, shipmentId: 'previous', trackingNumber: 'OLD' },
      } : {}, { fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'OLD' });
      const { response } = await lookupWithTracking(order, async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels/label-1') {
          return Response.json({ ...providerLabel, shipment_id: 'previous', voided: true });
        }
        assert.equal(pathname, '/v2/labels');
        await order.patch({ fulfillmentTrackingCode: tracking ?? commerceFieldValue.delete() });
        return Response.json({ labels: [] });
      });
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { deliveryId: 7, shipmentId: 'shipment-1', fulfillmentTrackingCode: tracking });
      assert.equal(order.read().fulfillmentTrackingCode, tracking ?? undefined);
    }
  }
});

test('read-only label responses retain saved tracking and hide conflicting carrier tracking during a purchase', async t => {
  for (const mode of ['error-404', 'voided', 'purchasing', 'purchasing-conflict']) {
    const locked = mode.startsWith('purchasing');
    const conflict = mode === 'purchasing-conflict';
    const label = {
      ...storedLabel, status: mode === 'voided' ? 'voided' : 'error', trackingNumber: 'OLD',
      ...(conflict ? { shipmentId: 'previous' } : {}),
    };
    const order = labelOrder(t, {
      label, ...(locked ? { labelPurchase: { status: 'purchasing', claimedAt: NOW_MS } } : {}),
    }, {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'OLD',
      ...(mode === 'voided' ? {
        fulfillmentTrackingOwnership: { mode: 'manual', code: 'OLD', status: 'Shipped', numberedLabelId: null },
      } : {}),
    });
    const before = order.read();
    const { response } = await lookupWithTracking(order, async input => {
      assert.equal(locked, false);
      if (new URL(String(input)).pathname === '/v2/labels/label-1') {
        return mode === 'error-404' ? Response.json({}, { status: 404 }) : Response.json(providerLabel);
      }
      return Response.json({ labels: [] });
    });
    assert.equal(response.status, 200, mode);
    assert.deepEqual(await response.json(), {
      deliveryId: 7, shipmentId: 'shipment-1', fulfillmentTrackingCode: conflict ? null : 'OLD',
      ...(!conflict ? { label } : {}), ...(locked ? { purchaseUnknown: true } : {}),
    }, mode);
    assert.deepEqual(order.read(), before);
  }
});

test('empty discovery cannot return a stale shipment, label or purchase state', async t => {
  const changes: CommerceDocumentData[] = [
    { shipmentId: 'shipment-2' },
    { shipmentId: 'shipment-1', label: storedLabel },
    { shipmentId: 'shipment-1', labelPurchase: { status: 'purchasing', requestId: 'new', claimedAt: NOW_MS } },
  ];
  for (const change of changes) {
    const order = labelOrder(t, {});
    const { response } = await lookupWithTracking(order, async () => {
      await order.patch({ shipstation: change });
      return Response.json({ labels: [] });
    });
    assert.equal(response.status, 409);
    assert.deepEqual(order.station(), change);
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
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') {
        assert.equal(mode, 'adopt');
        return Response.json({ labels: [providerLabel] });
      }
      assert.equal(pathname, '/v2/labels/label-1');
      return Response.json(label);
    });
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
  const candidate = { ...providerLabel, label_id: 'adopted-label' };
  const adopted = await lookup(adoptedOrder, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [{ ...candidate, tracking_number: 'STALE' }] });
    assert.equal(pathname, '/v2/labels/adopted-label');
    return Response.json({ ...candidate, tracking_number: 'adopted-tracking' });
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

test('confirming an unchanged void clears only automatic tracking once and preserves fresh quotes', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const [code, mode, clear] of [
    ['OLD', undefined, true], [url, undefined, true], [url, 'automatic', true], ['OLD', 'manual', false], [url, 'manual', false],
    ['https://tracking.example/manual', undefined, false], [undefined, undefined, false],
  ] as const) {
    const label = {
      labelId: 'label-1', shipmentId: 'shipment-1', status: 'voided', carrierCode: 'usps', trackingNumber: 'OLD',
      ...(code ? { purchasedAt: storedLabel.purchasedAt } : {}),
    };
    const order = labelOrder(t, { label, rateQuotes }, {
      fulfillmentStatus: 'Shipped',
      ...(code ? { fulfillmentTrackingCode: code } : {}),
      ...(mode ? { fulfillmentTrackingOwnership: { mode, code, status: 'Shipped', numberedLabelId: null } } : {}),
    });
    const before = order.read();
    const initial = await order.repository.get(order.key);
    assert.ok(initial);
    for (let check = 0; check < 2; check++) {
      const req = request(FULFILLMENT_SHIPSTATION_LABEL_PATH, lookupBody);
      req.headers.set('X-Mons-Order-Tracking', '2');
      const { response } = await handleProfileWriteRequest(
        req, order.env, FULFILLMENT_SHIPSTATION_LABEL_PATH, {}, d1Dependencies(async input =>
          new URL(String(input)).pathname === '/v2/labels'
            ? Response.json({ labels: [] }) : Response.json({ ...providerLabel, voided: true })),
      );
      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(await response.json(), {
        label, fulfillmentTrackingCode: clear ? null : code ?? null, fulfillmentTrackingVersion: initial.version + Number(clear),
      });
      assert.deepEqual(order.station(), before.shipstation);
      if (!clear) assert.deepEqual(order.read(), before);
      else assert.equal(order.read().fulfillmentTrackingCode, undefined);
    }
  }
});

test('a fresh void retires a legacy URL even when only the provider has the tracking number', async t => {
  const code = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const label = { ...storedLabel, status: 'processing', carrierCode: 'usps' };
  for (const manual of [false, true]) {
    const order = labelOrder(t, { label }, {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: code,
      ...(manual ? { fulfillmentTrackingOwnership: { status: 'Shipped', mode: 'manual', numberedLabelId: null, code } } : {}),
    });
    const { response } = await lookupWithTracking(order, async input => new URL(String(input)).pathname === '/v2/labels'
      ? Response.json({ labels: [] })
      : Response.json({ ...providerLabel, status: 'voided', tracking_number: 'OLD' }));
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { fulfillmentTrackingCode: manual ? code : null });
    assert.equal(order.read().fulfillmentTrackingCode, manual ? code : undefined);
  }
});

test('a fresh void clears legacy tracking from a previous number on the same label', async t => {
  const label = { ...storedLabel, carrierCode: 'usps', trackingNumber: 'NEW' };
  const order = labelOrder(t, { label }, {
    fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD',
    fulfillmentLabelTracking: [{ labelId: label.labelId, trackingNumber: 'OLD', carrierCode: 'usps' }],
  });
  const { response } = await lookupWithTracking(order, async input => new URL(String(input)).pathname === '/v2/labels'
    ? Response.json({ labels: [] }) : Response.json({ ...providerLabel, status: 'voided' }));
  assert.equal(response.status, 200);
  assert.partialDeepStrictEqual(await response.json(), { fulfillmentTrackingCode: null });
  assert.partialDeepStrictEqual(order.read().fulfillmentTrackingOwnership, { mode: 'automatic', code: null });
  const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
  assert.equal(orders[0].fulfillmentTrackingCode, undefined);
});

test('new tracking cannot reuse a voided label through manual edits or carrier selection', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const path = FULFILLMENT_ORDER_STATUS_PATH;
  for (const status of ['voided', 'completed', 'error']) {
    const label = { ...storedLabel, status, trackingNumber: 'OLD', carrierCode: 'usps' };
    const order = labelOrder(t, { label, voidedLabelIds: status === 'voided' ? [] : [label.labelId] }, {
      fulfillmentStatus: 'Preparing', fulfillmentTrackingCode: 'https://tracking.example/manual',
      addressSnapshot: { email: 'buyer@example.com' },
    });
    const before = order.read();
    for (const [trackingCode, carrier] of [[url, false], [' OLD ', false], [url, true]] as const) {
      const req = request(path, { ...lookupBody, status: 'Shipped', trackingCode });
      req.headers.set('X-Mons-Expected-Status', 'Preparing');
      if (carrier) req.headers.set('X-Mons-Tracking', 'carrier');
      const { response } = await handleProfileWriteRequest(req, order.env, path, {},
        d1Dependencies(async () => assert.fail('Unexpected provider call')));
      assert.equal(response.status, 409);
      assert.match(await response.text(), /voided/i);
      assert.deepEqual(order.read(), before);
      assert.equal(await order.repository.notificationOutbox.get(order.key.path, 'shipped'), null);
    }
  }
});

async function editTracking(order: Order, trackingCode: string) {
  const path = FULFILLMENT_ORDER_STATUS_PATH;
  const req = request(path, { ...lookupBody, status: 'Shipped', trackingCode });
  req.headers.set('X-Mons-Expected-Status', 'Preparing');
  const { response } = await handleProfileWriteRequest(req, order.env, path, {},
    d1Dependencies(async () => assert.fail('Unexpected provider call')));
  return response;
}

test('replacement labels cannot make an earlier voided number or carrier link editable again', async t => {
  const old = { ...storedLabel, trackingNumber: 'OLD', carrierCode: 'usps' };
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const replacement = { ...providerLabel, label_id: 'new', carrier_code: 'usps', tracking_number: 'NEW' };
  for (const mode of ['reported', 'legacy', 'error', 'moved', 'discovered', 'accepted']) {
    const station: CommerceDocumentData = mode === 'discovered' ? {} : mode === 'accepted'
      ? { labelPurchase: { status: 'unknown', acceptedLabel: old } }
      : { label: { ...old, ...(mode === 'legacy' && { status: 'voided' }), ...(mode === 'moved' && { shipmentId: 'previous' }) } };
    const order = labelOrder(t, station, { fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' } });
    if (mode === 'error') {
      const result = await lookup(order, async input => new URL(String(input)).pathname === '/v2/labels'
        ? Response.json({ labels: [] }) : Response.json({ ...providerLabel, status: 'error' }));
      assert.equal(result.response.status, 200);
    }
    const provider: ProfileProviderFetch = async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel, replacement] });
      if (pathname === '/v2/labels/new') return Response.json(replacement);
      assert.equal(pathname, '/v2/labels/label-1');
      return Response.json({ ...providerLabel, status: 'voided',
        ...(mode === 'discovered' && { tracking_number: 'OLD', carrier_code: 'usps' }),
        ...(mode === 'moved' && { shipment_id: 'previous' }) });
    };
    if (mode === 'accepted') assert.equal((await lookup(order, provider)).response.status, 409);
    const result = await lookupWithTracking(order, provider);
    assert.equal(result.response.status, 200, mode);
    assert.doesNotMatch(await result.response.text(), /OLD|fulfillmentLabelTracking/);
    const before = order.read();
    assert.partialDeepStrictEqual(order.station().label, { labelId: 'new', trackingNumber: 'NEW' });
    assert.deepEqual(before.fulfillmentLabelTracking, [{ labelId: old.labelId, trackingNumber: 'OLD', carrierCode: 'usps' }], mode);
    for (const trackingCode of [url, '  OLD  ']) {
      const response = await editTracking(order, trackingCode);
      assert.equal(response.status, 409, mode);
      assert.match(await response.text(), /voided/i);
      assert.deepEqual(order.read(), before);
      assert.equal(await order.repository.notificationOutbox.get(order.key.path, 'shipped'), null);
    }
  }
});

async function recoverAfterFailedLabelWrite(order: Order, observed: CommerceDocumentData) {
  const rest = pendingShipmentProvider([]);
  let charges = 0;
  const path = FULFILLMENT_SHIPSTATION_LABEL_PURCHASE_PATH;
  const { response } = await handleProfileWriteRequest(request(path, LABEL_PURCHASE_BODY), order.env, path, {},
    d1Dependencies(async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/rates/rate-1') {
        charges++;
        order.beforeWrite = () => {
          order.beforeWrite = undefined;
          throw new Error('D1 unavailable');
        };
        return Response.json({ ...providerLabel, carrier_code: 'usps', tracking_number: 'OLD' });
      }
      if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, ...observed });
      return rest(input, init);
    }));
  assert.equal(charges, 1);
  return response;
}

for (const [failure, expected] of [[401, 409], [403, 409], [429, 429], [503, 502]]) {
  test(`an incomplete scan (${failure}) keeps verified tracking across a rate claim without adopting a label`, async t => {
    const order = labelOrder(t, {}, { fulfillmentStatus: 'Preparing' });
    const other = { ...providerLabel, label_id: 'other' };
    const first = await lookupWithTracking(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [other, providerLabel] });
      if (pathname === '/v2/labels/other') {
        await order.patch({ 'shipstation.ratesClaimId': 'new', 'shipstation.ratesClaimedBy': OWNER });
        return Response.json({}, { status: failure });
      }
      return Response.json({ ...providerLabel, tracking_number: 'OLD', carrier_code: 'usps' });
    });
    assert.equal(first.response.status, expected);
    assert.deepEqual(order.station(), { shipmentId: 'shipment-1', ratesClaimId: 'new', ratesClaimedBy: OWNER });
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    const second = await lookupWithTracking(order, async input => new URL(String(input)).pathname === '/v2/labels'
      ? Response.json({ labels: [providerLabel] }) : Response.json({ ...providerLabel, status: 'voided' }));
    assert.equal(second.response.status, 200);
    assert.doesNotMatch(await second.response.text(), /OLD|fulfillmentLabelTracking/);
    assert.equal((await editTracking(order, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD')).status, 409);
  });
}

test('a later void retires the paid number even when immediate recovery supplied another number', async t => {
  const order = labelOrder(t, { rateQuotes }, { fulfillmentStatus: 'Preparing' });
  const purchase = await recoverAfterFailedLabelWrite(order, { tracking_number: 'NEW' });
  assert.equal(purchase.status, 200);
  assert.partialDeepStrictEqual(await purchase.json(), { label: { trackingNumber: 'NEW' } });
  const { response } = await lookup(order, async input => new URL(String(input)).pathname === '/v2/labels'
    ? Response.json({ labels: [] }) : Response.json({ ...providerLabel, status: 'voided' }));
  assert.equal(response.status, 200);
  for (const code of ['https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD', 'OLD', 'NEW']) {
    const edit = await editTracking(order, code);
    assert.equal(edit.status, 409, code);
    assert.match(await edit.text(), /voided/i);
  }
});

test('recovery retires both paid and void tracking even if the purchase never reached storage', async t => {
  const usps = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const [voidDetails, additionalCodes] of [
    [{}, []],
    [{ tracking_number: 'SECOND' }, ['SECOND', 'https://tools.usps.com/go/TrackConfirmAction?tLabels=SECOND']],
    [{ carrier_code: 'dhl_express' }, ['https://www.dhl.com/us-en/home/tracking.html?tracking-id=OLD&submit=1']],
    [{ carrier_code: 'dhl_express', tracking_number: 'SECOND' },
      ['SECOND', 'https://www.dhl.com/us-en/home/tracking.html?tracking-id=SECOND&submit=1']],
  ] as const) {
    const order = labelOrder(t, { rateQuotes }, { fulfillmentStatus: 'Preparing' });
    const purchase = await recoverAfterFailedLabelWrite(order, { status: 'voided', ...voidDetails });
    assert.equal(purchase.status, 409);
    assert.doesNotMatch(await purchase.text(), /OLD|SECOND/);
    assert.equal(order.station().label, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.deepEqual(order.station().voidedLabelIds, [storedLabel.labelId]);
    assert.partialDeepStrictEqual(order.read().fulfillmentLabelTracking, [
      { labelId: storedLabel.labelId, trackingNumber: 'OLD', carrierCode: 'usps' },
    ]);
    const next = { ...providerLabel, label_id: 'replacement', carrier_code: 'usps', tracking_number: 'NEW' };
    const result = await lookupWithTracking(order, async input => new URL(String(input)).pathname === '/v2/labels'
      ? Response.json({ labels: [next] }) : Response.json(next));
    assert.equal(result.response.status, 200);
    assert.doesNotMatch(await result.response.text(), /OLD|SECOND|fulfillmentLabelTracking/);
    for (const code of ['OLD', usps, ...additionalCodes]) {
      assert.equal((await editTracking(order, code)).status, 409, code);
    }
    assert.equal(order.read().fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
  }
});

test('verified carrier and number can arrive on opposite sides of a label error', async t => {
  for (const [prior, observed] of [
    [{ trackingNumber: 'OLD' }, { carrier_code: 'usps' }],
    [{ carrierCode: 'usps' }, { tracking_number: 'OLD' }],
  ]) {
    const order = labelOrder(t, { label: { ...storedLabel, ...prior } }, { fulfillmentStatus: 'Preparing' });
    const replacement = { ...providerLabel, label_id: 'new', tracking_number: 'NEW', carrier_code: 'usps' };
    for (const status of ['error', 'voided']) {
      const result = await lookupWithTracking(order, async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') return Response.json({ labels: status === 'error' ? [] : [replacement] });
        if (pathname === '/v2/labels/new') return Response.json(replacement);
        return Response.json({ ...providerLabel, status, ...(status === 'voided' && observed) });
      });
      assert.equal(result.response.status, 200);
    }
    const response = await editTracking(order, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD');
    assert.equal(response.status, 409);
  }
});

test('a sparse void does not turn a diagnostic number into buyer tracking evidence', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const prior = { labelId: storedLabel.labelId, carrierCode: 'usps' };
  for (const confirmed of [false, true]) {
    const order = labelOrder(t, {}, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, fulfillmentLabelTracking: [prior],
    });
    assert.equal((await editTracking(order, url)).status, 200);
    const error = { ...providerLabel, status: 'error', tracking_number: 'OLD' };
    assert.equal((await lookup(order, async () => Response.json({ labels: [error] }))).response.status, 200);
    const result = await lookup(order, async input => new URL(String(input)).pathname === '/v2/labels'
      ? Response.json({ labels: [] })
      : Response.json({ ...providerLabel, status: 'voided', ...(confirmed && { tracking_number: 'OLD' }) }));
    assert.equal(result.response.status, 200);
    assert.equal((order.station().label as CommerceDocumentData).trackingNumber, confirmed ? 'OLD' : undefined);
    const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.equal(orders[0].fulfillmentTrackingCode, confirmed ? undefined : url);
    assert.equal((await order.repository.notificationOutbox.get(order.key.path, 'shipped'))?.state, confirmed ? 'cancelled' : 'pending');
  }
});

test('a void can complete only one unambiguous, service-compatible tracking observation', async t => {
  const url = 'https://www.goglobalpost.com/track-detail/?t=OLD';
  for (const mode of ['compatible', 'conflicting', 'ambiguous']) {
    const label = { ...storedLabel, trackingNumber: 'OLD', serviceCode: mode === 'conflicting' ? 'usps_priority_mail' : 'gp_plus' };
    const order = labelOrder(t, { label }, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' },
      ...(mode === 'ambiguous' && { fulfillmentLabelTracking: [{ labelId: label.labelId, trackingNumber: 'OTHER' }] }),
    });
    assert.equal((await editTracking(order, url)).status, 200);
    for (const status of ['error', 'completed', 'voided']) {
      const result = await lookup(order, async input => new URL(String(input)).pathname === '/v2/labels'
        ? Response.json({ labels: [] })
        : Response.json({ ...providerLabel, status, ...(status !== 'error' && { service_code: 'GP_PLUS' }),
          ...(status === 'completed' && { carrier_code: 'usps' }) }));
      assert.equal(result.response.status, 200, mode);
    }
    const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.equal(orders[0].fulfillmentTrackingCode, mode === 'compatible' ? undefined : url, mode);
    const outbox = await order.repository.notificationOutbox.get(order.key.path, 'shipped');
    assert.equal(outbox?.state, mode === 'compatible' ? 'cancelled' : 'pending', mode);
  }
});

test('a void missing its service retires only an unambiguous GlobalPost link', async t => {
  const url = 'https://www.goglobalpost.com/track-detail/?t=OLD';
  const gp = { labelId: storedLabel.labelId, carrierCode: 'usps', serviceCode: 'gp_plus' };
  const numbered = { ...gp, trackingNumber: 'OTHER' };
  for (const [name, history, carrier, retire] of [
    ['matching carrier', [gp], 'usps', true],
    ['equivalent rows', [gp, { ...gp, serviceCode: 'GP_PLUS' }], undefined, true],
    ['fresh partial', [numbered], undefined, true],
    ['different number only', [numbered], undefined, false],
    ['different carrier', [gp], 'dhl_express', false],
    ['conflicting services', [gp, { ...gp, serviceCode: 'usps_priority_mail' }], 'usps', false],
  ] as const) await t.test(name, async t => {
    const order = labelOrder(t, {}, {
      fulfillmentStatus: 'Preparing', addressSnapshot: { email: 'buyer@example.com' }, fulfillmentLabelTracking: [...history],
    });
    assert.equal((await editTracking(order, url)).status, 200);
    if (name === 'fresh partial') {
      const first = await lookup(order, async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') return Response.json({ labels: [providerLabel, { ...providerLabel, label_id: 'other' }] });
        if (pathname === '/v2/labels/other') return Response.json({}, { status: 503 });
        return Response.json({ ...providerLabel, carrier_code: gp.carrierCode, service_code: gp.serviceCode });
      });
      assert.equal(first.response.status, 502);
    }
    const { response } = await lookup(order, async input => new URL(String(input)).pathname === '/v2/labels'
      ? Response.json({ labels: [providerLabel] })
      : Response.json({ ...providerLabel, status: 'voided', tracking_number: 'OLD', carrier_code: carrier }));
    assert.equal(response.status, 200);
    assert.deepEqual(order.station().voidedLabelIds, [gp.labelId]);
    const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.equal(orders[0].fulfillmentTrackingCode, retire ? undefined : url);
    assert.equal((await order.repository.notificationOutbox.get(order.key.path, 'shipped'))?.state, retire ? 'cancelled' : 'pending');
  });
});

test('retired carrier URLs require a usable matching replacement while raw tracking numbers can be reused', async t => {
  const usps = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const unrelated = 'https://tracking.example/manual';
  for (const [carrierCode, trackable, trackingCode, allowed] of [
    ['usps', true, usps, true], ['usps', false, usps, false], ['dhl_express', true, usps, false],
    ['dhl_express', true, 'OLD', true], ['usps', true, unrelated, true],
  ] as const) {
    const label = { ...storedLabel, labelId: 'new', trackingNumber: 'OLD', carrierCode, trackable };
    const order = labelOrder(t, { label, voidedLabelIds: ['old'] }, {
      fulfillmentStatus: 'Preparing',
      fulfillmentLabelTracking: [{ labelId: 'old', trackingNumber: 'OLD', carrierCode: 'usps' }],
    });
    const response = await editTracking(order, trackingCode);
    assert.equal(response.status, allowed ? 200 : 409);
  }
});

test('retired history stays private and only staff see an explicitly saved retired link', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const mode of ['legacy', 'automatic', 'manual']) {
    const label = { ...storedLabel, labelId: 'new', trackingNumber: 'NEW', carrierCode: 'usps' };
    const order = labelOrder(t, { label, voidedLabelIds: ['old'] }, {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: url,
      fulfillmentLabelTracking: [{ labelId: 'old', trackingNumber: 'OLD', carrierCode: 'usps' }],
      ...(mode !== 'legacy' && { fulfillmentTrackingOwnership: { mode, code: url, status: 'Shipped', numberedLabelId: 'new' } }),
    });
    const document = await order.repository.get(order.key);
    assert.ok(document);
    const staff = fulfillmentOrderSummaryFromDocument(document, {
      dropId: lookupBody.dropId, canViewSensitiveAddress: false, decryptAddress: () => null,
      chargebackSessionIds: new Set(), shippedOutbox: undefined,
    });
    const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.ok(staff);
    assert.equal(staff.fulfillmentTrackingCode, mode === 'manual' ? url : undefined);
    assert.equal(orders[0].fulfillmentTrackingCode, undefined);
    for (const view of [staff, orders[0]]) assert.equal(Object.hasOwn(view, 'fulfillmentLabelTracking'), false);
  }
});

test('a replacement retires a legacy voided carrier URL and keeps explicit manual ownership', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const label = { ...storedLabel, status: 'voided', trackingNumber: 'OLD', carrierCode: 'usps' };
  const next = { ...providerLabel, label_id: 'replacement', carrier_code: 'usps', tracking_number: 'NEW' };
  for (const [code, explicit] of [[url, false], [url, true], ['https://tracking.example/unrelated', false]] as const) {
    const order = labelOrder(t, { label }, {
      fulfillmentTrackingCode: code, fulfillmentStatus: 'Shipped',
      ...(explicit ? { fulfillmentTrackingOwnership: { status: 'Shipped', mode: 'manual', numberedLabelId: null, code } } : {}),
    });
    const { response } = await lookupWithTracking(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, status: 'voided' });
      return Response.json(pathname === '/v2/labels' ? { labels: [next] } : next);
    });
    const automatic = code === url && !explicit;
    const expected = automatic ? 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW' : code;
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { fulfillmentTrackingCode: expected, label: { labelId: 'replacement' } });
    assert.partialDeepStrictEqual(order.read().fulfillmentTrackingOwnership, { mode: automatic ? 'automatic' : 'manual', code: expected });
    const { orders } = await order.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.equal(orders[0].fulfillmentTrackingCode, expected === url ? undefined : expected);
  }
});

test('stored voids repair stale tracking even when the provider still reports an active label', async t => {
  const label = { ...storedLabel, status: 'voided', trackingNumber: 'OLD' };
  for (const [path, retired] of [
    [FULFILLMENT_SHIPSTATION_LABEL_PATH, false],
    [FULFILLMENT_SHIPSTATION_LABEL_PATH, true],
    [FULFILLMENT_SHIPSTATION_LABEL_VOID_PATH, true],
  ] as const) {
    const order = labelOrder(t, { label, rateQuotes, voidedLabelIds: retired ? [label.labelId] : [] }, {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'OLD',
    });
    const initial = await order.repository.get(order.key);
    assert.ok(initial);
    for (let check = 0; check < 2; check++) {
      const req = request(path, path === FULFILLMENT_SHIPSTATION_LABEL_PATH ? lookupBody : LABEL_VOID_BODY);
      req.headers.set('X-Mons-Order-Tracking', '2');
      const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels/label-1') {
          assert.equal(retired, false);
          return Response.json(providerLabel);
        }
        assert.equal(pathname, '/v2/labels');
        return Response.json({ labels: [providerLabel] });
      }));
      assert.equal(response.status, 200);
      assert.partialDeepStrictEqual(await response.json(), {
        label, fulfillmentTrackingCode: null, fulfillmentTrackingVersion: initial.version + 1,
      });
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      assert.deepEqual(order.station(), initial.data.shipstation);
    }
  }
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
  const labelPurchase = voidedPurchase(storedLabel.labelId);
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
  for (const [status, storedShipmentId, shipmentId] of [
    [200, 'shipment-1', 'shipment-1'], [200, 'shipment-1', 'other'],
    [404, 'shipment-1', 'shipment-1'], [404, 'shipment-1', 'other'],
    [404, 'previous', 'shipment-1'], [404, 'previous', 'previous'],
  ] as const) {
    const order = labelOrder(t, {
      label: { ...storedLabel, shipmentId: storedShipmentId, status: 'error' }, labelPurchase: { status: 'failed' },
    });
    const before = order.read();
    const replacement = { ...providerLabel, label_id: 'replacement' };
    const { response } = await lookup(order, async input => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json({ ...providerLabel, status: 'error' }, { status });
      if (pathname === '/v2/labels') {
        assert.equal(searchParams.get('shipment_id'), 'shipment-1');
        return Response.json({ labels: [providerLabel, replacement] });
      }
      assert.equal(pathname, '/v2/labels/replacement');
      return Response.json({
        ...replacement, shipment_id: shipmentId, tracking_number: 'verified',
        label_download: { pdf: 'https://labels.example/verified.pdf' },
      });
    });
    if (shipmentId !== 'shipment-1') {
      assert.equal(response.status, 409);
      assert.deepEqual(order.station().labelPurchase, { status: 'failed' });
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      if (status === 404) assert.deepEqual(order.read(), before);
      continue;
    }
    assert.equal(response.status, 200);
    const payload = await response.json() as { label: CommerceDocumentData; labelDownloadUrl: string };
    assert.equal(payload.label.labelId, 'replacement');
    assert.equal(payload.labelDownloadUrl, 'https://labels.example/verified.pdf');
    assert.equal(order.read().fulfillmentTrackingCode, 'verified');
    assert.equal(order.station().labelPurchase, undefined);
    assert.equal(order.station().voidedLabelIds, undefined);
  }
});

test('recovering a missing errored label from another shipment requires a verified replacement and unchanged order', async t => {
  const label = { ...storedLabel, status: 'error', shipmentId: 'previous', trackingNumber: 'OLD' };
  const replacement = { ...providerLabel, label_id: 'replacement' };
  for (const mode of ['empty', 'same-id', 'inactive', 'wrong-id', 'changed-label', 'changed-shipment']) {
    const order = labelOrder(t, { label }, { fulfillmentTrackingCode: 'OLD' });
    let expected = order.read();
    let verified = false;
    const { response } = await lookup(order, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/label-1') return Response.json({}, { status: 404 });
      if (pathname === '/v2/labels') {
        return Response.json({ labels: mode === 'empty' ? [] : [mode === 'same-id' ? providerLabel : replacement] });
      }
      assert.equal(pathname, '/v2/labels/replacement');
      verified = true;
      if (mode === 'inactive') {
        expected.shipstation = { ...order.station(), voidedLabelIds: ['replacement'] };
        return Response.json({ ...replacement, voided: true });
      }
      if (mode === 'wrong-id') return Response.json(providerLabel);
      if (mode === 'changed-label') await order.patch({ shipstation: { ...order.station(), label: storedLabel } });
      if (mode === 'changed-shipment') await order.patch({ shipstation: { ...order.station(), shipmentId: 'other' } });
      expected = order.read();
      return Response.json(replacement);
    });
    assert.equal(verified, mode !== 'empty' && mode !== 'same-id', mode);
    assert.equal(response.status, mode === 'wrong-id' ? 502 : 409, mode);
    assert.deepEqual(order.read(), expected, mode);
  }
});

test('ShipStation keeps a missing errored label blocked without a verified active replacement', async t => {
  const label = { ...storedLabel, status: 'error' };
  const replacement = { ...providerLabel, label_id: 'replacement' };
  for (const labels of [[], [replacement]]) {
    const order = labelOrder(t, { label, rateQuotes });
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
  for (const [shipmentId, status, httpStatus, expected] of [
    ['shipment-1', 'completed', 404, 409], ['shipment-1', 'error', 503, 502],
    ['previous', 'completed', 404, 409], ['previous', 'error', 503, 502],
  ] as const) {
    const order = labelOrder(t, { label: { ...storedLabel, shipmentId, status } });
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
    [undefined, [{ ...active, status: 'voided' }, failed], failed.label_id],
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
  const candidate = { ...providerLabel, label_id: 'adopted-label' };
  const result = await lookup(order, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [candidate] });
    assert.equal(pathname, '/v2/labels/adopted-label');
    await order.patch({ shipstation: { shipmentId: 'shipment-1', label: replacement } });
    order.beforeWrite = writeAfterReplacement;
    return Response.json(candidate);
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
  order.afterRead = async () => {
    order.afterRead = undefined;
    await order.patch({ shipstation: { shipmentId: 'shipment-2', labelPurchase: purchase } });
    order.beforeWrite = writeAfterReplacement;
  };
  const result = await lookup(order, async () => assert.fail('An expired claim cannot use shipment discovery'));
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

test('an approved void retries a failed local write without consulting a stale provider response', async t => {
  const label = { ...storedLabel, trackingNumber: 'OLD', providerCreatedAt: storedLabel.purchasedAt };
  const order = labelOrder(t, { label }, { fulfillmentTrackingCode: 'OLD' });
  let writes = 0;
  order.beforeWrite = () => {
    if (++writes === 1) throw new Error('D1 unavailable');
  };
  const calls: string[] = [];
  const { response } = await voidLabel(order, async (input, init) => {
    calls.push(`${init?.method} ${new URL(String(input)).pathname}`);
    return Response.json(init?.method === 'PUT' ? { approved: true } : providerLabel);
  });
  assert.equal(response.status, 200);
  assert.deepEqual(calls, ['PUT /v2/labels/label-1/void']);
  assert.equal(writes, 2);
  assert.partialDeepStrictEqual(order.station().label, { labelId: label.labelId, status: 'voided' });
  assert.deepEqual(order.station().latestVoidedLabel, { shipmentId: label.shipmentId, createdAt: label.providerCreatedAt });
  assert.equal(order.read().fulfillmentTrackingCode, undefined);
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

test('ShipStation records an approved void without overwriting a replacement label', async t => {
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
  assert.equal(writeAfterReplacement.mock.callCount(), 1);
  assert.deepEqual(order.station(), { shipmentId: 'shipment-1', label: replacement, voidedLabelIds: [storedLabel.labelId] });
  assert.match(logs.join('\n'), /fulfillment_shipstation_label_void_reconcile_failed/);
});
