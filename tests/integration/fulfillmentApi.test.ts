import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { commerceKeys } from '../../cloud/workers/api/src/commerceRepository.ts';
import {
  LABEL_PURCHASE_BODY, LABEL_VOID_BODY, NOW_MS, OWNER, SHIP_FROM, SHIPSTATION_RATE,
} from '../../cloud/workers/api/test/profileWriteTestSupport.ts';
import type { FulfillmentTrackingResponse } from '../../shared/contracts.ts';
import { canAddShipStationShipment } from '../../shared/fulfillmentTracking.ts';
import { ShipStationPurchaseError } from '../../src/api/fulfillment.ts';
import { ProfileApiError } from '../../src/api/transport.ts';
import { loadAllFulfillmentOrders } from '../../src/fulfillment/orderPages.ts';
import { statusTracking } from '../../src/fulfillment/orderTracking.ts';
import { canEditFulfillmentOrderAddress } from '../../src/lib/fulfillmentOrderVisibility.ts';
import { fulfillmentClient } from '../helpers/fulfillmentClient.ts';

const { deliveryId, dropId } = LABEL_PURCHASE_BODY;
const full = 'Test Recipient\n100 Main St\nPittsburgh, PA 15222\nUnited States';

function tracking({ fulfillmentTrackingCode, fulfillmentTrackingVersion }: FulfillmentTrackingResponse) {
  return { fulfillmentTrackingCode, fulfillmentTrackingVersion };
}

test('fulfillment clients read and update the same order through the Worker', async t => {
  const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'));
  const saved = await client.updateFulfillmentAddress(deliveryId, `  ${full}\n`, dropId);
  assert.equal(saved.address.full, full);
  const updated = await client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, '');
  assert.equal(updated.fulfillmentStatus, 'Preparing');
  assert.equal(updated.fulfillmentTrackingCode, null);
  assert.deepEqual(tracking(updated), await client.storedTracking());
  const { orders } = await client.listFulfillmentOrders({ dropId });
  assert.equal(orders.length, 1);
  assert.equal(orders[0].deliveryId, deliveryId);
  assert.equal(orders[0].fulfillmentStatus, updated.fulfillmentStatus);
  assert.equal(orders[0].fulfillmentTrackingVersion, updated.fulfillmentTrackingVersion);
  assert.equal(orders[0].address.full, full);
  assert.deepEqual(await client.getFulfillmentManualReviewCount([dropId]), { dropIds: [dropId], count: 0 });
  assert.deepEqual(await client.listFulfillmentManualReviewCheckouts({ dropId }), { checkouts: [], nextCursor: null });
});

test('complete fulfillment reads skip excluded undated orders before paging', async t => {
  const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'));
  await client.fixture.repository.run(NOW_MS, async unit => {
    for (const id of [8, 9]) {
      await unit.create(commerceKeys.deliveryOrder(dropId, String(id)), {
        ...client.fixture.read(), deliveryId: id, fulfillmentStatus: 'Shipped',
      });
    }
  });
  const progress: number[] = [];
  const orders = await loadAllFulfillmentOrders({
    dropIds: [dropId], orderVisibilityFilter: 'not_shipped', isCurrentScope: () => true,
    onProgress: count => progress.push(count),
  }, request => client.listFulfillmentOrders({ ...request, limit: 2 }));
  assert.deepEqual(progress, [1]);
  assert.deepEqual(orders.map(order => order.deliveryId), [deliveryId]);
});

test('staff can buy a valid quote beyond the first 100 while overlong rate IDs are excluded', async t => {
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const last = { ...SHIPSTATION_RATE, rate_id: 'r'.repeat(64) };
  const rates = Array.from({ length: 100 }, (_, i) => ({ ...SHIPSTATION_RATE, rate_id: `rate-${i}` }));
  const charges: string[] = [];
  const client = fulfillmentClient(t, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    if (pathname === '/v2/shipments/shipment-1') return Response.json({
      shipment_id: shipmentId, shipment_status: 'pending', ship_to: SHIP_FROM,
      packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
    });
    if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
    if (pathname === '/v2/rates') return Response.json({
      shipment_id: shipmentId, rate_request_id: 'request-1', status: 'completed',
      rates: [...rates, last, { ...last, rate_id: 'r'.repeat(65) }],
    });
    if (pathname === `/v2/rates/${last.rate_id}`) return Response.json(last);
    if (pathname === `/v2/labels/rates/${last.rate_id}`) {
      charges.push(pathname);
      return Response.json({ label_id: 'paid', shipment_id: shipmentId, status: 'completed' });
    }
    assert.fail(`Unexpected call to ${pathname}`);
  }, { shipstation: { shipmentId } });
  const result = await client.getFulfillmentShipStationRates(deliveryId, dropId);
  assert.equal(result.rates.length, 101);
  assert.equal(result.invalidRates.length, 1);
  assert.equal(result.rates[100].rateId, last.rate_id);
  const purchase = await client.purchaseFulfillmentShipStationLabel({ ...LABEL_PURCHASE_BODY, rateId: result.rates[100].rateId });
  assert.equal(purchase.label.rateId, last.rate_id);
  assert.deepEqual(charges, [`/v2/labels/rates/${last.rate_id}`]);
});

async function assertRateRejection(
  t: TestContext, payload: unknown, status: number, action: ShipStationPurchaseError['action'],
  discardQuote = action === 'refresh-rates', workerStatus = status === 429 ? 429 : 409,
) {
  const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const rateQuotes = [{ shipmentId, rateId, totalAmount: expectedTotal }];
  const calls: string[] = [];
  const client = fulfillmentClient(t, async (input, init) => {
    const { pathname } = new URL(String(input));
    calls.push(`${init?.method} ${pathname}`);
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    return Response.json(payload, { status });
  }, { shipstation: { shipmentId, rateQuotes } });
  await assert.rejects(client.purchaseFulfillmentShipStationLabel(LABEL_PURCHASE_BODY), error => {
    assert.ok(error instanceof ShipStationPurchaseError);
    assert.equal(error.action, action, JSON.stringify(payload));
    assert.ok(error.cause instanceof ProfileApiError);
    assert.equal(error.cause.status, workerStatus);
    assert.equal(error.cause.code, workerStatus === 429 ? 'resource-exhausted' : workerStatus === 502 ? 'unavailable' : 'failed-precondition');
    return true;
  });
  assert.deepEqual(calls, ['GET /v2/labels', 'GET /v2/rates/rate-1']);
  assert.deepEqual(client.fixture.station().rateQuotes, discardQuote ? undefined : rateQuotes, JSON.stringify(payload));
  if (discardQuote) {
    await assert.rejects(client.purchaseFulfillmentShipStationLabel({
      ...LABEL_PURCHASE_BODY, requestId: crypto.randomUUID(),
    }), error => error instanceof ShipStationPurchaseError && error.action === 'refresh-rates');
    assert.deepEqual(calls, ['GET /v2/labels', 'GET /v2/rates/rate-1', 'GET /v2/labels']);
  }
}

test('the fulfillment client distinguishes purchase actions for rejected and malformed selected rates', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { expectedTotal } = LABEL_PURCHASE_BODY;
  const errors = [{ error_code: 'insufficient_funds' }];
  const mixed = { error_code: 'unspecified', message: 'The rate has expired. Insufficient funds.' };
  const repriced = { ...SHIPSTATION_RATE, shipping_amount: { ...expectedTotal, amount: 11 } };
  for (const [payload, status, action, discardQuote, workerStatus] of [
    [{ errors: [{ error_code: 'invalid_status' }] }, 400, 'check-status'],
    [{ errors: [{ error_code: 'invalid_status' }] }, 200, 'check-status'],
    [{ ...SHIPSTATION_RATE, errors: [{ error_code: 'invalid_status' }] }, 200, 'check-status'],
    [{ rate: { ...SHIPSTATION_RATE, errors: [{ error_code: 'invalid_status' }] } }, 200, 'check-status'],
    [{ errors }, 400, 'review'],
    [{ rate: SHIPSTATION_RATE, errors }, 200, 'review'],
    [{ ...SHIPSTATION_RATE, rate: { errors } }, 200, 'review'],
    [{ ...SHIPSTATION_RATE, ship_date: '2026-08-17', rate: { errors } }, 200, 'refresh-rates'],
    [{ ...repriced, rate: { errors } }, 200, 'refresh-rates'],
    [{ shipment_id: 'other', rate: { ...SHIPSTATION_RATE, shipment_id: undefined }, errors }, 200, 'refresh-rates'],
    [{ shipment_id: 'other', rate: SHIPSTATION_RATE, errors }, 200, 'refresh-rates'],
    [{ errors: [mixed] }, 200, 'refresh-rates'],
    [{ errors: [mixed, { error_code: 'invalid_status' }] }, 200, 'check-status', true],
    [{ rate: { ...SHIPSTATION_RATE, validation_status: 'invalid' }, errors }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate_id: 'other', errors }, 200, 'refresh-rates'],
    [{ rate: { ...SHIPSTATION_RATE, ship_date: '2026-08-17', errors } }, 200, 'refresh-rates'],
    [{ ...repriced, errors }, 200, 'refresh-rates'],
    [{ rate: repriced, errors: [{ error_code: 'invalid_status' }] }, 200, 'check-status', true],
    [{ errors: [{ error_code: 'rate_expired' }] }, 400, 'refresh-rates'],
    [{}, 404, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate_id: 'other' }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate: { other_amount: { currency: 'usd', amount: 99 } } }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate: { carrier_code: 'dhl_express' } }, 200, 'refresh-rates'],
    [{ service_code: 'usps_ground_advantage', rate: SHIPSTATION_RATE }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate: { carrier_id: 2 } }, 200, 'refresh-rates'],
    [{ service_code: 123, rate: SHIPSTATION_RATE }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate: { ship_date: '2026-2-01' } }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate: { ship_date: '2026-02-29' } }, 200, 'refresh-rates'],
    [{ carrier_id: 'carrier-2', rate: SHIPSTATION_RATE }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, rate: { ...SHIPSTATION_RATE, carrier_id: 'carrier-2' } }, 200, 'refresh-rates'],
    [{ ...SHIPSTATION_RATE, ship_date: '2026-08-17', errors: 'malformed' }, 200, 'check-status', true, 502],
    [{ ...SHIPSTATION_RATE, has_errors: 'true' }, 200, 'check-status', false, 502],
    [{ ...SHIPSTATION_RATE, rate: { has_errors: 1 } }, 200, 'check-status', false, 502],
    [{ ...SHIPSTATION_RATE, rate: [{ errors }] }, 200, 'check-status', false, 502],
    [{ rate: repriced, has_errors: 'true' }, 200, 'check-status', true, 502],
    [{ rate: repriced, errors: {} }, 200, 'check-status', true, 502],
    [{ ...SHIPSTATION_RATE, rate: { other_amount: { currency: 'usd', amount: 99 }, errors: [null] } }, 200, 'check-status', true, 502],
    [{ ...SHIPSTATION_RATE, rate: { error_messages: [{}] } }, 200, 'check-status', false, 502],
    [{ ...SHIPSTATION_RATE, errors: [{ error_code: 'rate_expired' }], rate: { errors: {} } }, 200, 'check-status', true, 502],
    [{ ...SHIPSTATION_RATE, errors: {}, rate: { errors: [{ error_code: 'rate_expired' }] } }, 200, 'check-status', true, 502],
    [{ ...SHIPSTATION_RATE, rate: { errors: 'malformed' } }, 200, 'check-status', false, 502],
  ] as const) {
    await assertRateRejection(t, payload, status, action, discardQuote, workerStatus);
  }
});

for (const status of [400, 429] as const) {
  test(`a selected-rate HTTP ${status} preserves the quote checks and recovery action`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const errors = [{ error_code: 'insufficient_funds' }];
    const expired = { ...SHIPSTATION_RATE, ship_date: '2026-08-17' };
    const repriced = { ...SHIPSTATION_RATE, shipping_amount: { currency: 'usd', amount: 12 } };
    for (const [payload, action, discard] of [
      [{ errors }, 'review', false],
      [{ rate: SHIPSTATION_RATE, errors }, 'review', false],
      [{ rate: expired, errors }, 'refresh-rates', true],
      [{ ...repriced, rate: { errors } }, 'refresh-rates', true],
      [{ rate: repriced, errors: [{ error_code: 'invalid_status' }] }, 'check-status', true],
      [{ ...SHIPSTATION_RATE, errors: {} }, 'check-status', false],
      [{ rate: expired, errors: { error_code: 'invalid_status' } }, 'check-status', true],
      [{ ...repriced, rate: { errors: 'malformed' } }, 'check-status', true],
      [{ ...SHIPSTATION_RATE, errors: [{ error_code: 'rate_expired' }], rate: { errors: {} } }, 'check-status', true],
    ] as const) {
      await assertRateRejection(t, payload, status, action, discard);
    }
  });
}

const postagePath = '/v2/labels/rates/rate-1';

async function assertPurchaseRejection(
  t: TestContext, endpoint: string, rejection: Response, action: ShipStationPurchaseError['action'], discard: boolean,
) {
  const { status } = rejection;
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
  const rateQuotes = [{ shipmentId, rateId, totalAmount: expectedTotal }];
  const submissions: string[] = [];
  const client = fulfillmentClient(t, async (input, init) => {
    const { pathname } = new URL(String(input));
    if (init?.method === 'POST') submissions.push(pathname);
    if (pathname === endpoint) return rejection;
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
    if (pathname === '/v2/shipments/shipment-1') return Response.json({
      shipment_id: shipmentId, shipment_status: 'pending', ship_to: SHIP_FROM, packages: [{}],
    });
    assert.fail(`Unexpected call to ${pathname}`);
  }, { shipstation: { shipmentId, rateQuotes } });
  await assert.rejects(client.purchaseFulfillmentShipStationLabel(LABEL_PURCHASE_BODY), error => {
    assert.ok(error instanceof ShipStationPurchaseError);
    assert.equal(error.action, action, endpoint);
    assert.ok(error.cause instanceof ProfileApiError);
    assert.equal(error.cause.status, status === 429 ? 429 : 409);
    assert.equal(error.cause.code, status === 429 ? 'resource-exhausted' : 'failed-precondition');
    return true;
  });
  assert.deepEqual(submissions, endpoint === postagePath ? [postagePath] : []);
  assert.deepEqual(client.fixture.station().rateQuotes, discard ? undefined : rateQuotes);
}

for (const status of [400, 429] as const) {
  test(`malformed HTTP ${status} errors require a status check throughout label purchase`, async t => {
    t.mock.method(console, 'error', () => undefined);
    for (const endpoint of ['/v2/labels', '/v2/rates/rate-1', '/v2/shipments/shipment-1', postagePath]) {
      for (const body of [null, '{"errors":[', 'null', '"unavailable"', '[]', '{"has_errors":1}', '{"errors":{"error_code":"invalid_status"}}']) {
        await assertPurchaseRejection(t, endpoint, new Response(body, { status }), 'check-status', false);
      }
      await assertPurchaseRejection(t, endpoint, Response.json({}, { status }), 'review', false);
    }
    const mixed = Response.json({ errors: [null, { error_code: 'rate_expired' }] }, { status });
    await assertPurchaseRejection(t, postagePath, mixed, 'check-status', true);
  });
}

for (const [codes, action] of [
  [['rate_limit', 'invalid_status'], 'check-status'],
  [['rate_limit', 'rate_expired'], 'refresh-rates'],
  [['rate_limit', 'invalid_status', 'rate_expired'], 'check-status'],
  [['rate_limit'], 'review'],
] as const) {
  test(`the fulfillment client preserves HTTP 429 and selects ${action} for ${codes.join(' and ')}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const errors = codes.map(error_code => ({ error_code }));
    const rejection = Response.json({ errors }, { status: 429 });
    await assertPurchaseRejection(t, postagePath, rejection, action, codes.some(code => code === 'rate_expired'));
  });
}

for (const scan of [1, 2]) {
  for (const [first, second, action] of [
    ['invalid_status', 'rate_limit', 'check-status'],
    ['invalid_status', 'rate_expired', 'check-status'],
    ['rate_expired', 'invalid_status', 'check-status'],
    ['rate_expired', 'rate_limit', 'refresh-rates'],
  ] as const) {
    test(`purchase scan ${scan} selects ${action} after separate ${first} and ${second} lookups`, async t => {
      t.mock.method(console, 'error', () => undefined);
      const shipmentId = SHIPSTATION_RATE.shipment_id;
      const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
      const selected = { shipmentId, rateId, totalAmount: expectedTotal };
      const other = { ...selected, rateId: 'rate-2' };
      const limited = second === 'rate_limit';
      const labels = (limited ? ['a', 'b', 'c'] : ['a', 'b']).map(label_id => ({
        label_id, shipment_id: shipmentId, status: 'completed',
      }));
      const calls: string[] = [];
      let scans = 0;
      const client = fulfillmentClient(t, async (input, init) => {
        const { pathname } = new URL(String(input));
        calls.push(`${init?.method} ${pathname}`);
        if (pathname === '/v2/labels') return Response.json({ labels: ++scans === scan ? labels : [] });
        if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
        const error_code = pathname === '/v2/labels/a' ? first : second;
        return Response.json({ errors: [{ error_code }] }, { status: error_code === 'rate_limit' ? 429 : 400 });
      }, { shipstation: { shipmentId, rateQuotes: [selected, other] } });
      await assert.rejects(client.purchaseFulfillmentShipStationLabel(LABEL_PURCHASE_BODY), error => {
        assert.ok(error instanceof ShipStationPurchaseError);
        assert.ok(error.cause instanceof ProfileApiError);
        assert.equal(error.cause.status, limited ? 429 : 409);
        assert.equal(error.cause.code, limited ? 'resource-exhausted' : 'failed-precondition');
        assert.equal(error.action, action);
        return true;
      });
      assert.deepEqual(calls, [
        ...(scan === 2 ? ['GET /v2/labels', 'GET /v2/rates/rate-1'] : []),
        'GET /v2/labels', 'GET /v2/labels/a', 'GET /v2/labels/b',
      ]);
      if ([first, second].includes('rate_expired')) {
        assert.deepEqual(client.fixture.station().rateQuotes, scan === 2 ? [other] : [selected, other]);
      }
    });
  }
}

const retryPurchase = {
  ...LABEL_PURCHASE_BODY, reviewedError: { shipmentId: SHIPSTATION_RATE.shipment_id, labelId: 'failed' },
};

function clientWithErroredLabel(t: TestContext, providerFetch: typeof fetch) {
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
  return fulfillmentClient(t, providerFetch, { shipstation: {
    shipmentId, label: { labelId: 'failed', shipmentId, status: 'error' },
    rateQuotes: [{ shipmentId, rateId, totalAmount: expectedTotal }],
  } });
}

for (const [status, error_code] of [[429, 'rate_limit'], [400, 'rate_expired']] as const) {
  test(`a missing errored label requires a status check when replacement discovery returns ${error_code}`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const calls: string[] = [];
    const client = clientWithErroredLabel(t, async (input, init) => {
      const { pathname } = new URL(String(input));
      calls.push(`${init?.method} ${pathname}`);
      if (pathname === '/v2/labels/failed') return Response.json({}, { status: 404 });
      return Response.json({ errors: [{ error_code }] }, { status });
    });
    await assert.rejects(client.purchaseFulfillmentShipStationLabel(retryPurchase), error => {
      assert.ok(error instanceof ShipStationPurchaseError);
      assert.ok(error.cause instanceof ProfileApiError);
      assert.equal(error.cause.status, status === 429 ? 429 : 409);
      assert.equal(error.action, 'check-status');
      return true;
    });
    assert.deepEqual(calls, ['GET /v2/labels/failed', 'GET /v2/labels']);
  });
}

test('a purchase adopts a verified replacement when the stored errored label is missing', async t => {
  const replacement = { label_id: 'replacement', shipment_id: SHIPSTATION_RATE.shipment_id, status: 'completed' };
  const calls: string[] = [];
  const client = clientWithErroredLabel(t, async (input, init) => {
    const { pathname } = new URL(String(input));
    calls.push(`${init?.method} ${pathname}`);
    if (pathname === '/v2/labels/failed') return Response.json({}, { status: 404 });
    if (pathname === '/v2/labels') return Response.json({ labels: [replacement] });
    return Response.json({ ...replacement, tracking_number: 'VERIFIED' });
  });
  const result = await client.purchaseFulfillmentShipStationLabel(retryPurchase);
  assert.equal(result.alreadyPurchased, true);
  assert.equal(result.label.labelId, replacement.label_id);
  assert.equal(result.label.trackingNumber, 'VERIFIED');
  assert.deepEqual(calls, ['GET /v2/labels/failed', 'GET /v2/labels', 'GET /v2/labels/replacement']);
});

for (const [ship_date, action] of [['2026-08-17', 'refresh-rates'], ['2026-08-18', 'review']] as const) {
  test(`a pending shipment dated ${ship_date} selects ${action} when the rate lookup is limited`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const shipment_id = SHIPSTATION_RATE.shipment_id;
    let submissions = 0;
    const client = clientWithErroredLabel(t, async (input, init) => {
      const { pathname } = new URL(String(input));
      if (init?.method === 'POST') submissions++;
      if (pathname === '/v2/labels/failed') return Response.json({ label_id: 'failed', shipment_id, status: 'error' });
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/shipments/shipment-1') return Response.json({
        shipment_id, shipment_status: 'pending', ship_date, ship_to: SHIP_FROM, packages: [{}],
      });
      assert.equal(pathname, '/v2/rates/rate-1');
      return Response.json({}, { status: 429 });
    });
    await assert.rejects(client.purchaseFulfillmentShipStationLabel(retryPurchase), error => {
      assert.ok(error instanceof ShipStationPurchaseError);
      assert.equal(error.action, action);
      return true;
    });
    assert.equal(submissions, 0);
  });
}

for (const previousError of [false, true]) {
  test(`refresh repairs an invalid pending ship date ${previousError ? 'with' : 'without'} a previous label error`, async t => {
    t.mock.method(console, 'error', () => undefined);
    const shipmentId = SHIPSTATION_RATE.shipment_id;
    const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
    const shipment = {
      shipment_id: shipmentId, shipment_status: 'pending', ship_date: '2026-2-01', ship_to: SHIP_FROM,
      packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
    };
    const writes: string[] = [];
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (init?.method !== 'GET') writes.push(`${init?.method} ${pathname}`);
      if (pathname === '/v2/labels/failed') return Response.json({ label_id: 'failed', shipment_id: shipmentId, status: 'error' });
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/rates/rate-1') return Response.json(SHIPSTATION_RATE);
      if (pathname === '/v2/shipments/shipment-1') {
        if (init?.method === 'PUT') shipment.ship_date = JSON.parse(String(init.body)).ship_date;
        return Response.json(shipment);
      }
      if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      if (pathname === '/v2/rates') return Response.json({
        shipment_id: shipmentId, rate_request_id: 'request-2', status: 'completed',
        rates: [{ ...SHIPSTATION_RATE, rate_id: 'rate-2', ship_date: shipment.ship_date }],
      });
      assert.fail(`Unexpected call to ${pathname}`);
    };
    const client = previousError ? clientWithErroredLabel(t, providerFetch) : fulfillmentClient(t, providerFetch, {
      shipstation: { shipmentId, rateQuotes: [{ shipmentId, rateId, totalAmount: expectedTotal }] },
    });
    await assert.rejects(client.purchaseFulfillmentShipStationLabel(previousError ? retryPurchase : LABEL_PURCHASE_BODY),
      error => error instanceof ShipStationPurchaseError && error.action === 'refresh-rates');
    if (previousError) assert.equal((await client.getFulfillmentShipStationLabel(deliveryId, dropId)).canRetryLabel, true);
    assert.deepEqual(writes, []);
    const result = await client.getFulfillmentShipStationRates(deliveryId, dropId);
    assert.deepEqual(writes, ['PUT /v2/shipments/shipment-1', 'POST /v2/rates']);
    assert.equal(shipment.ship_date, '2026-08-18T00:00:00Z');
    assert.equal(result.rates[0].rateId, 'rate-2');
    assert.deepEqual(client.fixture.station().rateQuotes, [{ shipmentId, rateId: 'rate-2', totalAmount: expectedTotal }]);
  });
}

test('a rate refresh in another tab invalidates the reviewed quote while label discovery is pending', async t => {
  t.mock.method(console, 'error', () => undefined);
  const { rateId, expectedTotal } = LABEL_PURCHASE_BODY;
  const shipmentId = SHIPSTATION_RATE.shipment_id;
  const shipment = {
    shipment_id: shipmentId, shipment_status: 'pending', ship_to: SHIP_FROM,
    packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
  };
  const pending = Promise.withResolvers<Response>();
  const started = Promise.withResolvers<void>();
  let submissions = 0;
  let scans = 0;
  const client = fulfillmentClient(t, async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels' && ++scans === 1) {
      started.resolve();
      return pending.promise;
    }
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    if (pathname === '/v2/shipments/shipment-1') return Response.json(shipment);
    if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
    if (pathname === '/v2/rates') return Response.json({
      shipment_id: shipmentId, rate_request_id: 'request-2', status: 'completed', rates: [{ ...SHIPSTATION_RATE, rate_id: 'rate-2' }],
    });
    submissions++;
    assert.fail(`Unexpected call to ${pathname}`);
  }, { shipstation: { shipmentId, rateQuotes: [{ shipmentId, rateId, totalAmount: expectedTotal }] } });
  const purchase = client.purchaseFulfillmentShipStationLabel(LABEL_PURCHASE_BODY);
  await started.promise;
  const quote = await client.getFulfillmentShipStationRates(deliveryId, dropId);
  pending.resolve(Response.json({ errors: [{ error_code: 'rate_limit' }] }, { status: 429 }));
  await assert.rejects(purchase, error => {
    assert.ok(error instanceof ShipStationPurchaseError);
    assert.equal(error.action, 'refresh-rates');
    assert.ok(error.cause instanceof ProfileApiError);
    assert.equal(error.cause.status, 429);
    return true;
  });
  assert.equal(quote.rates[0].rateId, 'rate-2');
  assert.equal(submissions, 0);
});

test('an expired purchase requires staff confirmation against the latest order before exposing the paid label', async t => {
  const shipmentId = 'shipment-1';
  const labelId = 'paid-1';
  const calls: string[] = [];
  const client = fulfillmentClient(t, async (input, init) => {
    calls.push(`${init?.method ?? 'GET'} ${new URL(String(input)).pathname}`);
    return Response.json({
      label_id: labelId, shipment_id: shipmentId, status: 'completed', rate_id: LABEL_PURCHASE_BODY.rateId,
      tracking_number: 'PAID', label_download: { pdf: 'https://labels.example/paid.pdf' },
    });
  }, {
    shipstation: { shipmentId, labelPurchase: {
      status: 'purchasing', requestId: LABEL_PURCHASE_BODY.requestId, rateId: LABEL_PURCHASE_BODY.rateId, claimedAt: 1,
    } },
  });
  const check = async () => {
    const result = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
    assert.equal(result.purchaseUnknown, true);
    assert.equal(result.canConfirmLabel, true);
    assert.equal(result.label, undefined);
    assert.equal(result.labelDownloadUrl, undefined);
    assert.deepEqual(tracking(result), await client.storedTracking());
    assert.ok(result.fulfillmentTrackingVersion);
    return { labelId, shipmentId, orderVersion: result.fulfillmentTrackingVersion };
  };
  const stale = await check();
  await client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, '');
  await assert.rejects(client.getFulfillmentShipStationLabel(deliveryId, dropId, stale), /check purchase status/i);
  const fresh = await check();
  assert.deepEqual(calls, []);
  const result = await client.getFulfillmentShipStationLabel(deliveryId, dropId, fresh);
  assert.deepEqual(calls, ['GET /v2/labels/paid-1']);
  assert.equal(result.label?.labelId, labelId);
  assert.equal(result.labelDownloadUrl, 'https://labels.example/paid.pdf');
  assert.deepEqual(tracking(result), await client.storedTracking());
  const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
  assert.equal(order.shipstationLabel?.labelId, labelId);
  assert.equal(order.shipstationPurchaseUnknown, undefined);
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

for (const status of ['completed', 'processing', 'error']) {
  test(`retired unlinked ${status} label hides tracking and keeps staff controls consistent with writes`, async t => {
    const label = { labelId: 'old', shipmentId: 'shipment-1', status, carrierCode: 'usps', trackingNumber: 'OLD' };
    const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
      shipstation: { label, voidedLabelIds: [label.labelId] },
      fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD',
    });
    const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
    assert.equal(order.fulfillmentTrackingCode, undefined);
    assert.equal(order.shipstationLabel, undefined);
    assert.equal(canAddShipStationShipment(order), false);
    await assert.rejects(client.addFulfillmentOrderToShipStation(deliveryId, dropId), /check the label/i);
    assert.equal(canEditFulfillmentOrderAddress(order, { showFullAddress: true, hasAddressAccess: true }), status === 'error');
    const edit = client.updateFulfillmentAddress(deliveryId, full, dropId);
    if (status === 'error') assert.equal((await edit).address.full, full);
    else await assert.rejects(edit, /void it before changing/i);
  });
}

test('adopting the shipment of an unlinked voided label returns the same visible tracking as retry and reload', async t => {
  const label = { labelId: 'old', shipmentId: 'shipment-1', status: 'voided', carrierCode: 'usps', trackingNumber: 'OLD' };
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const other = 'https://tracking.example/manual';
  for (const [code, manual, expected] of [[url, false, null], ['OLD', false, null], [url, true, url], [other, false, other]] as const) {
    const calls: string[] = [];
    const client = fulfillmentClient(t, async input => {
      calls.push(new URL(String(input)).pathname);
      return Response.json({ shipment: { shipment_id: label.shipmentId, shipment_status: 'pending', packages: [] } });
    }, {
      shipstation: { label }, fulfillmentTrackingCode: code,
      ...(manual ? { fulfillmentTrackingOwnership: { mode: 'manual', code, status: null, numberedLabelId: null } } : {}),
    });
    const adopted = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
    const retry = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
    const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
    assert.deepEqual(calls, ['/v2/shipments/external_shipment_id/mons-card_nft_2-7']);
    assert.equal(adopted.alreadyAdded, true);
    assert.equal(adopted.fulfillmentTrackingVersion, (await client.storedTracking()).fulfillmentTrackingVersion);
    assert.equal(adopted.fulfillmentTrackingCode, expected);
    assert.deepEqual(tracking(retry), tracking(adopted));
    assert.equal(order.fulfillmentTrackingVersion, adopted.fulfillmentTrackingVersion);
    assert.equal(order.fulfillmentTrackingCode, expected ?? undefined);
    assert.equal(client.fixture.read().fulfillmentTrackingCode, code);
  }
});

test('active label tracking agrees across shipment lookup, status saves and staff reloads', async t => {
  const label = { labelId: 'label-1', shipmentId: 'shipment-1', status: 'completed', carrierCode: 'usps', trackingNumber: 'OLD' };
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const [status, code, manual, expected] of [
    ['Preparing', 'OLD', false, url],
    ['Preparing', undefined, false, url],
    ['Preparing', 'OLD', true, 'OLD'],
    ['Shipped', 'OLD', false, url],
    ['Shipped', undefined, false, null],
  ] as const) {
    const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
      fulfillmentStatus: status, shipstation: { shipmentId: label.shipmentId, label },
      ...(code ? { fulfillmentTrackingCode: code } : {}),
      ...(manual ? { fulfillmentTrackingOwnership: { mode: 'manual', code, status, numberedLabelId: label.labelId } } : {}),
    });
    const check = async (visible: string | null) => {
      const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
      const shipment = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
      assert.equal(order.fulfillmentTrackingCode, visible ?? undefined);
      assert.deepEqual(tracking(shipment), { fulfillmentTrackingCode: visible, fulfillmentTrackingVersion: order.fulfillmentTrackingVersion });
      return tracking(shipment);
    };
    await check(expected);
    assert.equal(client.fixture.read().fulfillmentTrackingCode, code);
    const saved = await client.updateFulfillmentStatus(deliveryId, status === 'Shipped' ? 'Preparing' : '', dropId, status);
    assert.deepEqual(tracking(saved), await check(manual ? 'OLD' : url));
    if (!code) assert.equal(client.fixture.read().fulfillmentTrackingCode, undefined);
  }
});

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
    const preparing = await client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, 'Shipped');
    assert.equal(preparing.fulfillmentTrackingCode, null);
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
    const existing = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
    assert.equal(existing.fulfillmentTrackingCode, null);
    assert.equal(existing.fulfillmentTrackingVersion, orders[0].fulfillmentTrackingVersion);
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

test('pending label and rate checks use the staff view of retired, mismatched and manually saved tracking', async t => {
  const shipmentId = 'shipment-1';
  const label = { labelId: 'new', shipmentId, status: 'completed', carrierCode: 'usps', trackingNumber: 'NEW' };
  const retired = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const [storedLabel, code, manual, expected] of [
    [label, retired, false, null],
    [label, retired, true, retired],
    [{ ...label, shipmentId: 'elsewhere' }, 'NEW', true, null],
    [{ ...label, shipmentId: 'elsewhere' }, 'independent', true, 'independent'],
  ] as const) {
    const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: code,
      fulfillmentTrackingOwnership: { mode: 'manual', status: 'Shipped', code: manual ? code : 'stale', numberedLabelId: label.labelId },
      fulfillmentLabelTracking: [{ labelId: 'old', carrierCode: 'usps', trackingNumber: 'OLD' }],
      shipstation: {
        shipmentId, label: storedLabel, voidedLabelIds: ['old'],
        labelPurchase: { status: 'purchasing', claimedAt: NOW_MS },
      },
    });
    const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
    assert.equal(order.shipstationPurchaseUnknown, true);
    assert.equal(order.fulfillmentTrackingCode, expected ?? undefined);
    assert.deepEqual(order.shipstationLabel, storedLabel.shipmentId === shipmentId ? label : undefined);
    for (const response of [
      await client.getFulfillmentShipStationLabel(deliveryId, dropId),
      await client.getFulfillmentShipStationRates(deliveryId, dropId),
    ]) {
      assert.equal(response.purchaseUnknown, true);
      assert.deepEqual(response.label, order.shipstationLabel);
      assert.deepEqual(tracking(response), { fulfillmentTrackingCode: expected, fulfillmentTrackingVersion: order.fulfillmentTrackingVersion });
    }
    const buyer = await client.fixture.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    assert.equal(buyer.orders[0].fulfillmentTrackingCode, code === 'independent' ? code : undefined);
  }
});

test('terminal label IDs suppress automatic tracking on reads and status saves while preserving explicit manual links', async t => {
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  for (const status of ['completed', 'error', 'voided']) {
    const label = { labelId: 'old', shipmentId: 'shipment-1', status, carrierCode: 'usps', trackingNumber: 'OLD' };
    for (const manual of [false, true]) {
      const client = fulfillmentClient(t, async () => assert.fail('Unexpected provider call'), {
        fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: url,
        ...(manual ? { fulfillmentTrackingOwnership: { mode: 'manual', code: url, status: 'Shipped', numberedLabelId: null } } : {}),
        shipstation: {
          shipmentId: label.shipmentId, label, voidedLabelIds: status === 'voided' ? [] : [label.labelId],
          labelPurchase: { status: 'purchasing', claimedAt: NOW_MS },
        },
      });
      const expected = manual ? url : undefined;
      const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
      assert.equal(order.shipstationLabel?.status, 'voided');
      assert.equal(order.fulfillmentTrackingCode, expected);
      assert.equal(statusTracking(order).canSelectCarrier, false);
      assert.equal(statusTracking(order).input, expected ?? '');
      const history = await client.fixture.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
      assert.equal(history.orders[0].fulfillmentTrackingCode, undefined);
      for (const response of [
        await client.getFulfillmentShipStationLabel(deliveryId, dropId),
        await client.getFulfillmentShipStationRates(deliveryId, dropId),
      ]) {
        assert.equal(response.label?.status, 'voided');
        assert.equal(response.fulfillmentTrackingCode, expected ?? null);
      }
      assert.equal(client.fixture.read().fulfillmentTrackingCode, url);
      if (!manual) await assert.rejects(client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', url), /voided/i);
      const saved = await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', manual ? ` ${url} ` : undefined);
      assert.equal(saved.fulfillmentTrackingCode, expected ?? null);
      assert.deepEqual(tracking(saved), await client.storedTracking());
      assert.deepEqual(client.fixture.read().fulfillmentTrackingOwnership, {
        mode: manual ? 'manual' : 'automatic', status: 'Shipped', numberedLabelId: null, code: expected ?? null,
      });
    }
  }
});

test('after leaving Shipped a corrected label restores automatic tracking and keeps manual links', async t => {
  const label = {
    labelId: 'label-2', shipmentId: 'shipment-2', status: 'completed', carrierCode: 'stamps_com', trackingNumber: 'TRACK2',
  };
  const url = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=TRACK2';
  const manual = 'https://tracking.example/manual';
  for (const status of ['Preparing', ''] as const) {
    for (const fulfillmentTrackingCode of [label.trackingNumber, url, manual]) {
      const client = fulfillmentClient(t, async input => {
        assert.equal(new URL(String(input)).pathname, '/v2/labels/label-2');
        return Response.json({
          label_id: label.labelId, shipment_id: 'shipment-1', status: 'completed', carrier_code: 'usps', tracking_number: 'NEW',
        });
      }, {
        fulfillmentStatus: 'Shipped', fulfillmentTrackingCode, shipstation: { shipmentId: 'shipment-1', label },
        addressSnapshot: { email: 'buyer@example.com' },
      });
      const expected = fulfillmentTrackingCode === manual ? manual : undefined;
      const updated = await client.updateFulfillmentStatus(deliveryId, status, dropId, 'Shipped');
      assert.equal(updated.fulfillmentTrackingCode, expected ?? null);
      assert.deepEqual(tracking(updated), await client.storedTracking());
      const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
      assert.equal(order.fulfillmentTrackingCode, expected);
      const shipped = await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, status, {
        mode: 'preserve', value: order.fulfillmentTrackingCode ?? '',
      });
      assert.equal(shipped.fulfillmentTrackingCode, expected ?? null);
      assert.deepEqual(tracking(shipped), await client.storedTracking());
      assert.equal(shipped.buyerOrderShippedEmailState, expected ? 'pending' : undefined);
      const checked = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
      assert.equal(checked.fulfillmentTrackingCode, expected ?? 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
      assert.deepEqual(tracking(checked), await client.storedTracking());
      const outbox = await client.fixture.repository.notificationOutbox.get(client.fixture.key.path, 'shipped');
      assert.equal(outbox?.state, expected ? 'pending' : undefined);
    }
  }
});

test('manual tracking stays manual when it later matches a label, until staff restore carrier tracking', async t => {
  const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;
  for (const manual of ['MATCH', url('MATCH')]) {
    let number = 'MATCH';
    const client = fulfillmentClient(t, async input => {
      assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
      return Response.json({
        label_id: 'label-1', shipment_id: 'shipment-1', status: 'completed', carrier_code: 'usps', tracking_number: number,
      });
    }, {
      fulfillmentStatus: 'Shipped',
      shipstation: {
        shipmentId: 'shipment-1',
        label: { labelId: 'label-1', shipmentId: 'shipment-1', status: 'processing', carrierCode: 'usps' },
      },
    });
    const check = () => client.getFulfillmentShipStationLabel(deliveryId, dropId);
    await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', manual);
    const checked = await check();
    const { orders: [staff] } = await client.listFulfillmentOrders({ dropId });
    assert.deepEqual(tracking(staff), tracking(checked));
    const { orders: [buyer] } = await client.fixture.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 });
    for (const response of [checked, staff, buyer]) {
      assert.equal(response.fulfillmentTrackingCode, manual);
      assert.equal(Object.hasOwn(response, 'fulfillmentTrackingOwnership'), false);
    }
    await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', { mode: 'preserve', value: manual });
    number = 'NEXT';
    assert.equal((await check()).fulfillmentTrackingCode, manual);
    const restored = await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', {
      mode: 'carrier', value: url(number),
    });
    assert.equal(restored.fulfillmentTrackingCode, url(number));
    number = 'LAST';
    assert.equal((await check()).fulfillmentTrackingCode, url(number));
  }
});

test('switching a matching manual URL to carrier tracking follows the next number after a legacy refresh', async t => {
  const label = { labelId: 'label-1', shipmentId: 'shipment-1', carrierCode: 'usps' };
  const saved = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=MATCH';
  const client = fulfillmentClient(t, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
    return Response.json({
      label_id: label.labelId, shipment_id: label.shipmentId, carrier_code: label.carrierCode,
      status: 'completed', tracking_number: 'NEXT',
    });
  }, {
    fulfillmentStatus: 'Shipped',
    shipstation: { shipmentId: label.shipmentId, label: { ...label, status: 'processing' } },
  });
  await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', saved);
  await client.fixture.patch({ 'shipstation.label': { ...label, status: 'completed', trackingNumber: 'MATCH' } });
  const { orders: [matched] } = await client.listFulfillmentOrders({ dropId });
  assert.equal(matched.fulfillmentTrackingCode, saved);
  const restored = await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', {
    mode: 'carrier', value: saved,
  });
  assert.equal(restored.fulfillmentTrackingCode, saved);
  assert.equal(restored.fulfillmentTrackingVersion, matched.fulfillmentTrackingVersion! + 1);
  const checked = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
  assert.equal(checked.fulfillmentTrackingCode, saved.replace('MATCH', 'NEXT'));
  assert.deepEqual(tracking(checked), await client.storedTracking());
});

test('checking an unidentified purchase retires a corrected void without selecting a replacement', async t => {
  const calls: string[] = [];
  const client = fulfillmentClient(t, async input => {
    const path = new URL(String(input)).pathname;
    calls.push(path);
    if (path === '/v2/labels/old') return Response.json({
      label_id: 'old', shipment_id: 'current', status: 'voided', tracking_number: 'OLD',
    });
    assert.equal(path, '/v2/labels/fresh');
    return Response.json({
      label_id: 'fresh', shipment_id: 'current', status: 'completed', tracking_number: 'NEW', carrier_code: 'usps',
    });
  }, {
    fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD',
    shipstation: {
      shipmentId: 'current', labelPurchase: { status: 'unknown' },
      label: { labelId: 'old', shipmentId: 'previous', status: 'processing', carrierCode: 'usps' },
    },
  });
  const checked = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
  assert.deepEqual(calls, ['/v2/labels/old']);
  assert.equal(checked.canConfirmLabel, true);
  assert.equal(checked.fulfillmentTrackingCode, null);
  assert.ok(checked.fulfillmentTrackingVersion);
  assert.deepEqual(tracking(checked), await client.storedTracking());
  assert.deepEqual(client.fixture.station().voidedLabelIds, ['old']);
  const result = await client.getFulfillmentShipStationLabel(deliveryId, dropId, {
    shipmentId: checked.shipmentId, labelId: 'fresh', orderVersion: checked.fulfillmentTrackingVersion,
  });
  assert.equal(result.label?.labelId, 'fresh');
  assert.equal(result.fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
  assert.deepEqual(calls, ['/v2/labels/old', '/v2/labels/fresh']);
});

test('a replacement supersedes tracking identified only by a corrected void, even across failed discovery', async t => {
  const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;
  const manual = 'https://tracking.example/manual';
  for (const [code, retry] of [['OLD', false], [url('OLD'), false], [url('OLD'), true], [manual, true]] as const) {
    let checks = 0;
    const replacement = { label_id: 'fresh', shipment_id: 'current', status: 'completed', tracking_number: 'NEW', carrier_code: 'usps' };
    const client = fulfillmentClient(t, async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/old') {
        checks++;
        return Response.json({
          label_id: 'old', shipment_id: 'current', status: 'voided',
          ...(checks === 1 ? { tracking_number: 'OLD' } : {}),
        });
      }
      if (pathname === '/v2/labels/fresh') return Response.json(replacement);
      assert.equal(pathname, '/v2/labels');
      if (retry && checks === 1) return Response.json({}, { status: 503 });
      return Response.json({ labels: [replacement] });
    }, {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: code,
      shipstation: {
        shipmentId: 'current', labelPurchase: { status: 'failed' },
        label: { labelId: 'old', shipmentId: 'previous', status: 'processing', carrierCode: 'usps' },
      },
    });
    const check = () => client.getFulfillmentShipStationLabel(deliveryId, dropId);
    const buyer = async () => (await client.fixture.repository.queryShipmentHistoryPage({ owner: OWNER, limit: 1 })).orders[0];
    if (retry) {
      await assert.rejects(check());
      assert.equal((await buyer()).fulfillmentTrackingCode, code === manual ? manual : undefined);
      assert.deepEqual(client.fixture.station().labelPurchase, { status: 'failed' });
    }
    const response = await check();
    assert.equal(response.label?.labelId, 'fresh');
    const expected = code === manual ? manual : url('NEW');
    assert.equal(response.fulfillmentTrackingCode, expected);
    assert.deepEqual(tracking(response), await client.storedTracking());
    assert.equal((await buyer()).fulfillmentTrackingCode, expected);
  }
});

test('label checks synchronize saved tracking after a provider void even when discovery needs a retry', async t => {
  const oldUrl = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD';
  const newUrl = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW';
  const replacement = { label_id: 'new', shipment_id: 'current', status: 'completed', tracking_number: 'NEW', carrier_code: 'usps' };
  const manual = 'https://tracking.example/independent';
  for (const mode of ['clear', 'replace', 'manual', 'retry']) {
    let voidLookups = 0;
    let scans = 0;
    const client = fulfillmentClient(t, async input => {
      const { pathname, searchParams } = new URL(String(input));
      if (pathname === '/v2/labels/old') {
        voidLookups++;
        return Response.json({
          label_id: 'old', shipment_id: 'previous', status: 'voided', tracking_number: 'OLD', carrier_code: 'usps',
        });
      }
      if (pathname === '/v2/labels/new') return Response.json(replacement);
      assert.equal(pathname, '/v2/labels');
      assert.equal(searchParams.get('shipment_id'), 'current');
      if (++scans === 1 && mode === 'retry') return Response.json({}, { status: 503 });
      return Response.json({ labels: mode === 'clear' || mode === 'retry' ? [] : [replacement] });
    }, {
      shipstation: { shipmentId: 'current', label: { labelId: 'old', shipmentId: 'previous', status: 'processing' } },
      fulfillmentTrackingCode: mode === 'manual' ? manual : oldUrl,
    });
    if (mode === 'retry') await assert.rejects(client.getFulfillmentShipStationLabel(deliveryId, dropId));
    const checked = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
    const expected = mode === 'manual' ? manual : mode === 'replace' ? newUrl : null;
    assert.equal(checked.fulfillmentTrackingCode, expected, mode);
    assert.deepEqual(tracking(checked), await client.storedTracking());
    const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
    assert.equal(order.fulfillmentTrackingCode ?? null, expected);
    assert.equal(voidLookups, 1);
  }
});

for (const scenario of ['clear', 'legacy clear', 'later clear', 'automatic', 'manual', 'first number', 'resume', 'replacement']) {
  test(`a shipment correction can temporarily lose a tracking number (${scenario})`, async t => {
    const url = (number: string) => `https://tools.usps.com/go/TrackConfirmAction?tLabels=${number}`;
    const manual = 'https://tracking.example/manual';
    const label = { labelId: 'same', shipmentId: 'previous', status: 'processing', carrierCode: 'usps' };
    const provider = { label_id: 'same', shipment_id: 'current', carrier_code: 'usps' };
    const replacement = { ...provider, label_id: 'replacement', status: 'completed', tracking_number: 'NEW' };
    let numbered = false;
    const client = fulfillmentClient(t, async input => {
      const { pathname } = new URL(String(input));
      if (scenario === 'replacement' && numbered) {
        if (pathname === '/v2/labels') return Response.json({ labels: [replacement] });
        if (pathname === '/v2/labels/replacement') return Response.json(replacement);
        assert.equal(pathname, '/v2/labels/same');
        return Response.json({ ...provider, status: 'voided' });
      }
      assert.equal(pathname, '/v2/labels/same');
      return Response.json(numbered
        ? { ...provider, status: 'completed', tracking_number: scenario === 'clear' ? 'OLD' : 'NEW' }
        : { ...provider, status: 'processing' });
    }, {
      fulfillmentStatus: 'Shipped',
      ...(scenario === 'legacy clear' || scenario === 'first number' ? {} : {
        fulfillmentTrackingCode: scenario === 'automatic' ? url('OLD') : manual,
      }),
      shipstation: { shipmentId: 'current', label: scenario === 'first number' ? label : { ...label, trackingNumber: 'OLD' } },
    });
    const check = () => client.getFulfillmentShipStationLabel(deliveryId, dropId);
    const clear = () => client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', '');
    if (['clear', 'replacement', 'resume'].includes(scenario)) await clear();
    const pending = await check();
    assert.equal(pending.label?.trackingNumber, undefined);
    assert.equal(pending.fulfillmentTrackingCode, ['manual', 'later clear'].includes(scenario) ? manual : null);
    assert.deepEqual(tracking(pending), await client.storedTracking());
    if (scenario === 'later clear') await clear();
    if (scenario === 'resume') await client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, 'Shipped');
    const repeated = await check();
    const { orders: [waiting] } = await client.listFulfillmentOrders({ dropId });
    assert.ok(waiting.shipstationLabel);
    assert.equal(waiting.shipstationLabel.trackingNumber, undefined);
    assert.equal(Object.hasOwn(waiting.shipstationLabel, 'trackingHistory'), false);
    assert.equal(repeated.fulfillmentTrackingCode, scenario === 'manual' ? manual : null);
    numbered = true;
    const completed = await check();
    const expected = scenario === 'manual' ? manual : scenario.includes('clear') ? null : url('NEW');
    assert.equal(completed.fulfillmentTrackingCode, expected);
    assert.deepEqual(tracking(completed), await client.storedTracking());
    const { orders: [updated] } = await client.listFulfillmentOrders({ dropId });
    assert.equal(updated.fulfillmentTrackingCode ?? null, expected);
    assert.equal(updated.shipstationLabel?.trackingNumber, scenario === 'clear' ? 'OLD' : 'NEW');
    assert.equal(Object.hasOwn(client.fixture.station().label as object, 'trackingHistory'), false);
  });
}

for (const first of ['clear', 'correction']) {
  test(`concurrent tracking clear and numberless correction preserve the clear (${first} commits first)`, async t => {
    const label = { labelId: 'same', shipmentId: 'previous', status: 'processing', carrierCode: 'usps', trackingNumber: 'OLD' };
    let numbered = false;
    const client = fulfillmentClient(t, async input => {
      assert.equal(new URL(String(input)).pathname, '/v2/labels/same');
      return Response.json({
        label_id: 'same', shipment_id: 'current', carrier_code: 'usps',
        ...(numbered ? { status: 'completed', tracking_number: 'NEW' } : { status: 'processing' }),
      });
    }, {
      fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: 'https://tracking.example/manual',
      shipstation: { shipmentId: 'current', label },
    });
    const clear = () => client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', '');
    const check = () => client.getFulfillmentShipStationLabel(deliveryId, dropId);
    client.fixture.beforeWrite = async () => {
      client.fixture.beforeWrite = undefined;
      await (first === 'clear' ? clear() : check());
    };
    const last = await (first === 'clear' ? check() : clear());
    assert.equal(last.fulfillmentTrackingCode, null);
    assert.deepEqual(tracking(last), await client.storedTracking());
    numbered = true;
    const completed = await check();
    assert.equal(completed.label?.trackingNumber, 'NEW');
    assert.equal(completed.fulfillmentTrackingCode, null);
    assert.deepEqual(tracking(completed), await client.storedTracking());
  });
}

test('an empty label check returns the tracking saved during discovery without advancing its version', async t => {
  const manual = 'https://tracking.example/manual';
  const client = fulfillmentClient(t, async input => {
    assert.equal(new URL(String(input)).pathname, '/v2/labels');
    await client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, '', manual);
    return Response.json({ labels: [] });
  }, { shipstation: { shipmentId: 'shipment-1' } });
  const before = await client.storedTracking();
  const checked = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
  assert.equal(checked.label, undefined);
  assert.equal(checked.fulfillmentTrackingCode, manual);
  assert.equal(checked.fulfillmentTrackingVersion, before.fulfillmentTrackingVersion + 1);
  assert.deepEqual(tracking(checked), await client.storedTracking());
});

for (const lastWrite of ['status', 'label']) {
  for (const [edit, saved] of [
    ['clear while the first number arrives', ''],
    ['paste the old carrier URL', 'https://tools.usps.com/go/TrackConfirmAction?tLabels=OLD'],
  ]) {
    test(`overlapping tracking writes retain their committed values and versions (${edit}, ${lastWrite} last)`, async t => {
      const original = 'https://tracking.example/original';
      const newUrl = 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW';
      const client = fulfillmentClient(t, async input => {
        assert.equal(new URL(String(input)).pathname, '/v2/labels/label-1');
        return Response.json({
          label_id: 'label-1', shipment_id: 'shipment-1', status: 'completed', tracking_number: 'NEW', carrier_code: 'usps',
        });
      }, {
        fulfillmentStatus: 'Shipped', fulfillmentTrackingCode: original,
        shipstation: {
          shipmentId: 'shipment-1',
          label: {
            labelId: 'label-1', shipmentId: 'shipment-1', status: 'processing', carrierCode: 'usps',
            ...(saved ? { trackingNumber: 'OLD' } : {}),
          },
        },
      });
      const save = () => client.updateFulfillmentStatus(deliveryId, 'Shipped', dropId, 'Shipped', saved);
      const check = () => client.getFulfillmentShipStationLabel(deliveryId, dropId);
      const commits: Awaited<ReturnType<typeof client.storedTracking>>[] = [];
      client.fixture.afterWrite = async () => { commits.push(await client.storedTracking()); };
      let first: FulfillmentTrackingResponse | undefined;
      client.fixture.beforeWrite = async () => {
        client.fixture.beforeWrite = undefined;
        first = await (lastWrite === 'status' ? check() : save());
      };
      const last = await (lastWrite === 'status' ? save() : check());
      assert.ok(first);
      assert.deepEqual([tracking(first), tracking(last)], commits);
      assert.equal(first.fulfillmentTrackingCode, lastWrite === 'status' ? original : saved || null);
      assert.equal(last.fulfillmentTrackingCode, lastWrite === 'status' ? saved || null : newUrl);
      assert.equal(commits[1].fulfillmentTrackingVersion, commits[0].fulfillmentTrackingVersion + 1);
      const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
      assert.equal(order.shipstationLabel?.trackingNumber, 'NEW');
      assert.equal(order.fulfillmentTrackingCode ?? null, last.fulfillmentTrackingCode);
    });
  }
}

test('a new shipment supports rates, purchase, lookup and void after reloading an order with an old voided label', async t => {
  const shipment = {
    shipment_id: 'shipment-1', shipment_status: 'pending', ship_to: SHIP_FROM,
    packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
  };
  const label = {
    label_id: 'label-1', shipment_id: shipment.shipment_id, status: 'completed', trackable: true,
    tracking_number: 'NEW', carrier_code: 'usps',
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
  assert.deepEqual(tracking(added), await client.storedTracking());
  const retry = await client.addFulfillmentOrderToShipStation(deliveryId, dropId);
  assert.equal(retry.alreadyAdded, true);
  assert.deepEqual(tracking(retry), tracking(added));
  assert.deepEqual(tracking(retry), await client.storedTracking());
  const { orders: [order] } = await client.listFulfillmentOrders({ dropId });
  assert.equal(order.shipstationShipmentId, shipment.shipment_id);
  assert.equal(order.shipstationPurchaseUnknown, undefined);
  assert.equal(order.fulfillmentTrackingCode, undefined);
  const quote = await client.getFulfillmentShipStationRates(deliveryId, dropId);
  assert.equal(quote.fulfillmentTrackingCode, null);
  assert.deepEqual(tracking(quote), await client.storedTracking());
  const { rates } = quote;
  assert.equal(rates[0].shipmentId, added.shipmentId);
  const purchase = await client.purchaseFulfillmentShipStationLabel({
    ...LABEL_PURCHASE_BODY, rateId: rates[0].rateId, expectedTotal: rates[0].totalAmount,
  });
  assert.equal(purchase.alreadyPurchased, false);
  assert.equal(purchase.label.trackable, true);
  assert.equal(purchase.fulfillmentTrackingCode, 'https://tools.usps.com/go/TrackConfirmAction?tLabels=NEW');
  assert.deepEqual(tracking(purchase), await client.storedTracking());
  const { orders } = await client.listFulfillmentOrders({ dropId });
  assert.equal(orders[0].shipstationLabel?.labelId, purchase.label.labelId);
  const refreshed = await client.getFulfillmentShipStationLabel(deliveryId, dropId);
  assert.equal(refreshed.label?.labelId, purchase.label.labelId);
  assert.equal(refreshed.fulfillmentTrackingCode, purchase.fulfillmentTrackingCode);
  assert.deepEqual(tracking(refreshed), await client.storedTracking());
  assert.equal(refreshed.labelDownloadUrl, label.label_download.pdf);
  const voidRequest = { ...LABEL_VOID_BODY, labelId: purchase.label.labelId };
  const voided = await client.voidFulfillmentShipStationLabel(voidRequest);
  assert.equal(voided.label.status, 'voided');
  assert.equal(voided.fulfillmentTrackingCode, null);
  assert.deepEqual(tracking(voided), await client.storedTracking());
  const alreadyVoided = await client.voidFulfillmentShipStationLabel(voidRequest);
  assert.deepEqual(tracking(alreadyVoided), tracking(voided));
  assert.deepEqual(tracking(alreadyVoided), await client.storedTracking());
});
