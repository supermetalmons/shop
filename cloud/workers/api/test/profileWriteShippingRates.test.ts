import assert from 'node:assert/strict';
import test from 'node:test';
import { CommerceWriteConflict, type CommerceDocumentData } from '../src/commerceRepository.ts';
import { ProfileReadError } from '../src/dataAccess.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import { shipStationRateInputHash } from '../src/shipstation/rates.ts';
import {
  FULFILLMENT_SHIPSTATION_RATES_PATH, NOW_MS, OTHER, OWNER, SHIP_FROM, SHIP_TO, SHIPSTATION_RATE,
  d1Dependencies, encryptedAddress, orderFixture, request,
} from './profileWriteTestSupport.ts';

function assertClaimReleased(station: CommerceDocumentData) {
  for (const key of ['ratesClaimId', 'ratesClaimedAt', 'ratesClaimedBy', 'ratesClaimFenceId']) {
    assert.equal(Object.hasOwn(station, key), false, key);
  }
}

test('ShipStation refreshes an old ship date, preserves the corrected address and keeps only fresh rates', async t => {
  const shipStationCalls: Array<{ method: string; path: string; body?: Record<string, unknown> }> = [];
  const manuallyCorrectedShipTo = {
    ...SHIP_TO,
    name: 'Manually Corrected Recipient',
    address_line1: '200 Corrected Ave',
    address_line2: 'Suite 4',
    instructions: 'Side door',
  };
  const order = orderFixture(t, {
    addressSnapshot: {
      encrypted: 'stale-commerce-address',
      email: 'owner@example.com',
      phone: '+905551234567',
      countryCode: 'TR',
    },
    shipstation: {
      shipmentId: 'shipment-1',
      package: { length: 12, width: 9, height: 2, weight: 4 },
      packageCount: 1,
      rateQuotes: [{ rateId: 'old-rate', shipmentId: 'shipment-1', totalAmount: { amount: 9, currency: 'usd' } }],
      rateRequest: { requestId: 'old-request' },
      ratesClaimFenceId: 'old-fence',
    },
  });
  const writes: CommerceDocumentData[] = [];
  order.afterWrite = () => { writes.push(order.station()); };
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    const method = init?.method || 'GET';
    const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
    shipStationCalls.push({ method, path: `${url.pathname}${url.search}`, ...(body ? { body } : {}) });
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1' && method === 'GET') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_date: '2026-05-12T00:00:00Z',
        ship_to: {
          ...manuallyCorrectedShipTo,
          address_validation_status: 'verified',
        },
        packages: [{
          weight: { value: 4, unit: 'ounce' },
          dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
        }],
      });
    }
    if (url.pathname === '/v2/shipments/shipment-1' && method === 'PUT') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_to: manuallyCorrectedShipTo,
        packages: [{
          weight: { value: 8, unit: 'ounce' },
          dimensions: { length: 10, width: 8, height: 3, unit: 'inch' },
        }],
      });
    }
    if (url.pathname === '/v2/carriers') {
      return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com', send_rates: true }] });
    }
    if (url.pathname === '/v2/rates') {
      return Response.json({
        shipment_id: 'shipment-1',
        rate_request_id: 'request-1',
        status: 'completed',
        rates: [
          { ...SHIPSTATION_RATE, rate_id: 'stale', ship_date: '2026-08-17' },
          { ...SHIPSTATION_RATE, rate_id: 'inconsistent', total_amount: { currency: 'usd', amount: 14 } },
          { ...SHIPSTATION_RATE, rate_id: 'rejected', errors: [{ error_code: 'rate_expired' }] },
          {
            ...SHIPSTATION_RATE,
            ship_date: '2026-08-18',
            insurance_amount: { currency: 'usd', amount: 1 },
            other_amount: { currency: 'usd', amount: 0.5 },
          },
        ],
        invalid_rates: [],
        errors: [],
      });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, {
      dropId: 'card_nft_2',
      deliveryId: 7,
      package: { length: 10, width: 8, height: 3, weight: 8 },
    }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 200);
  const payload = await result.response.json() as {
    package: Record<string, number>;
    packageCount: number;
    rates: Array<{ rateId: string; totalAmount: { currency: string; amount: number } }>;
  };
  assert.deepEqual(payload.package, { length: 10, width: 8, height: 3, weight: 8 });
  assert.equal(payload.packageCount, 1);
  assert.deepEqual(payload.rates.map(rate => rate.rateId), ['rate-1']);
  assert.deepEqual(payload.rates[0].totalAmount, { currency: 'usd', amount: 11.5 });
  const shipmentUpdate = shipStationCalls.find((call) => call.method === 'PUT');
  assert.ok(shipmentUpdate);
  assert.ok(shipStationCalls.indexOf(shipmentUpdate) < shipStationCalls.findIndex((call) => call.path === '/v2/rates'));
  assert.deepEqual(shipmentUpdate.body, {
    ship_date: '2026-08-18T00:00:00Z',
    ship_to: manuallyCorrectedShipTo,
    ship_from: SHIP_FROM,
    packages: [{
      content_description: 'Printed collectible art card',
      weight: { value: 8, unit: 'ounce' },
      dimensions: { length: 10, width: 8, height: 3, unit: 'inch' },
      products: [{
        description: 'Printed collectible art card',
        quantity: 1,
        value: { amount: 14.67, currency: 'usd' },
        weight: { value: 0.2, unit: 'ounce' },
        harmonized_tariff_code: '4911.99',
        country_of_origin: 'US',
        sku: 'card-nft-2',
      }],
    }],
    customs: {
      contents: 'merchandise',
      non_delivery: 'return_to_sender',
      terms_of_trade_code: 'dap',
    },
  });
  assert.equal(writes.length, 3);
  assert.equal(typeof writes[0].ratesClaimId, 'string');
  assert.equal(writes[0].ratesClaimedAt, NOW_MS);
  assert.equal(writes[0].ratesClaimedBy, OWNER);
  assert.equal(writes[0].rateQuotes, undefined);
  assert.equal(writes[0].ratesClaimFenceId, undefined);
  const final = order.station();
  assert.deepEqual(final.rateQuotes, [{ rateId: 'rate-1', shipmentId: 'shipment-1', totalAmount: { amount: 11.5, currency: 'usd' } }]);
  assert.equal(final.ratesUpdatedBy, OWNER);
  assert.equal(final.rateRequest, undefined);
  assertClaimReleased(final);
});

const domesticShipment = {
  shipment_id: 'shipment-1', ship_to: SHIP_FROM,
  packages: [{ weight: { value: 4, unit: 'ounce' }, dimensions: { length: 12, width: 9, height: 2, unit: 'inch' } }],
};

test('a rate refresh remembers a verified void and checks a replacement after updating the shipment', async t => {
  for (const mode of ['repeat', 'omit', 'late', 'changed claim']) {
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1', voidedLabelIds: ['retired'] } });
    const candidate = { label_id: 'candidate', shipment_id: 'shipment-1', status: 'completed', tracking_number: 'STALE' };
    const replacement = { ...candidate, label_id: 'replacement' };
    let scans = 0;
    const verified: string[] = [];
    const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
    const req = request(path, { dropId: 'card_nft_2', deliveryId: 7 });
    req.headers.set('X-Mons-Order-Tracking', '2');
    const { response } = await handleProfileWriteRequest(req, order.env, path, {}, d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') {
        const retired = { ...candidate, label_id: 'retired' };
        if (++scans === 1) return Response.json({ labels: mode === 'late' || mode === 'changed claim' ? [retired] : [retired, candidate] });
        return Response.json({ labels: mode === 'omit' ? [replacement] : [candidate, replacement] });
      }
      if (pathname === '/v2/shipments/shipment-1') return Response.json(domesticShipment);
      verified.push(pathname);
      if (pathname === '/v2/labels/candidate') {
        if (mode === 'changed claim') await order.patch({ shipstation: { ...order.station(), ratesClaimId: 'replacement-claim' } });
        return Response.json({ ...candidate, voided: true });
      }
      assert.equal(pathname, '/v2/labels/replacement');
      return Response.json({ ...replacement, tracking_number: 'VERIFIED' });
    }));
    assert.deepEqual(order.station().voidedLabelIds, ['retired', 'candidate']);
    if (mode === 'changed claim') {
      assert.deepEqual(verified, ['/v2/labels/candidate']);
      assert.equal(response.status, 409);
      assert.equal(order.station().ratesClaimId, 'replacement-claim');
      assert.equal(order.station().label, undefined);
      assert.equal(order.read().fulfillmentTrackingCode, undefined);
      continue;
    }
    assert.deepEqual(verified, ['/v2/labels/candidate', '/v2/labels/replacement']);
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), {
      label: { labelId: 'replacement', trackingNumber: 'VERIFIED' }, fulfillmentTrackingCode: 'VERIFIED',
      fulfillmentTrackingVersion: (await order.repository.get(order.key))?.version,
    });
    assertClaimReleased(order.station());
  }
});

test('ShipStation rejects stale dates even when midnight passes during a request or the final commit', async t => {
  for (const mode of ['stale-shipment', 'malformed-update', 'stale-rate', 'midnight', 'midnight-at-commit', 'carrier-next-day']) {
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
    let now = Date.parse('2026-08-19T03:59:59Z');
    let requestedRates = false;
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/shipments/shipment-1') {
        if (init?.method === 'GET') return Response.json(domesticShipment);
        const shipDate = JSON.parse(String(init?.body)).ship_date;
        assert.equal(shipDate, '2026-08-18T00:00:00Z');
        if (mode === 'malformed-update') return Response.json({ shipment: { ...domesticShipment, ship_date: '2026-2-01' } });
        return Response.json({ ...domesticShipment, ship_date: mode === 'stale-shipment' ? '2026-08-17T00:00:00Z' : shipDate });
      }
      if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      assert.equal(pathname, '/v2/rates');
      requestedRates = true;
      if (mode === 'midnight') now += 1000;
      if (mode === 'midnight-at-commit') order.beforeWrite = () => { now += 1000; };
      return Response.json({
        shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed',
        rates: [{ ...SHIPSTATION_RATE, ship_date: mode === 'stale-rate' ? '2026-08-17' : '2026-08-19' }],
      });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, d1Dependencies(providerFetch, { nowMs: () => now }),
    );
    assert.equal(requestedRates, mode !== 'stale-shipment' && mode !== 'malformed-update', mode);
    const valid = mode === 'carrier-next-day';
    assert.equal(response.status, valid ? 200 : 409, mode);
    if (mode === 'midnight-at-commit') assert.match(await response.text(), /Refresh rates/);
    else assert.equal(Boolean(order.station().rateQuotes), valid, mode);
    assertClaimReleased(order.station());
  }
});

test('ShipStation confirms a repaired date once when the update omits it', async t => {
  for (const [status, date, valid, previousError] of [
    ['pending', '2026-08-18', true],
    ['pending', undefined, false],
    ['pending', '2026-2-01', false],
    ['pending', '2026-08-17', false],
    ['label_purchased', '2026-08-18', false],
    ['pending', '2026-08-18', true, true],
    ['pending', undefined, false, true],
  ] as const) {
    const order = orderFixture(t, { shipstation: {
      shipmentId: 'shipment-1',
      ...(previousError && { label: { labelId: 'failed', shipmentId: 'shipment-1', status: 'error' } }),
    } });
    const shipment = { ...domesticShipment, shipment_status: 'pending' };
    const calls: string[] = [];
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') return Response.json({ label_id: 'failed', shipment_id: 'shipment-1', status: 'error' });
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/shipments/shipment-1') {
        calls.push(init?.method ?? 'GET');
        if (calls.length === 1) return Response.json({ ...shipment, ship_date: '2026-2-01' });
        if (init?.method === 'PUT' || !calls.includes('PUT')) return Response.json(shipment);
        return Response.json({ ...shipment, shipment_status: status, ship_date: date });
      }
      calls.push(pathname);
      if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      return Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed', rates: [SHIPSTATION_RATE] });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(response.status, valid ? 200 : 409, `${status} ${date}`);
    const reads = previousError ? ['GET', 'GET'] : ['GET'];
    assert.deepEqual(calls, [...reads, 'PUT', 'GET', ...(valid ? ['/v2/carriers', '/v2/rates'] : [])]);
    assert.equal(Boolean(order.station().rateQuotes), valid);
    assertClaimReleased(order.station());
  }
});

test('date repair stops if either the update or its confirmation reports multiple packages', async t => {
  for (const stage of ['update', 'confirmation']) {
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1', packageCount: 1 } });
    const shipment = { ...domesticShipment, shipment_status: 'pending' };
    const multiple = { ...shipment, packages: [{}, {}] };
    const calls: string[] = [];
    const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
    const { response } = await handleProfileWriteRequest(request(path, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(async (input, init) => {
        const { pathname } = new URL(String(input));
        if (pathname === '/v2/labels') return Response.json({ labels: [] });
        assert.equal(pathname, '/v2/shipments/shipment-1');
        calls.push(init?.method ?? 'GET');
        if (calls.length === 1) return Response.json({ ...shipment, ship_date: '2026-2-01' });
        if (init?.method === 'PUT') return Response.json(stage === 'update' ? multiple : shipment);
        return Response.json({ ...(stage === 'confirmation' ? multiple : shipment), ship_date: '2026-08-18' });
      }));
    assert.deepEqual(calls, stage === 'update' ? ['GET', 'PUT'] : ['GET', 'PUT', 'GET']);
    assert.equal(response.status, 200);
    assert.partialDeepStrictEqual(await response.json(), { packageCount: 2, rates: [] });
    assert.deepEqual(order.station(), { shipmentId: 'shipment-1', packageCount: 2 });
  }
});

test('an interrupted date repair retires the old rate request and keeps its replacement resumable', async t => {
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
  let shipDate = '2026-08-18';
  let limited = false;
  let working = true;
  let posts = 0;
  const pendingAtUpdate: unknown[] = [];
  const providerFetch: typeof fetch = async (input, init) => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    if (pathname === '/v2/shipments/shipment-1') {
      if (init?.method === 'PUT') {
        pendingAtUpdate.push((order.station().rateRequest as CommerceDocumentData | undefined)?.requestId);
        shipDate = JSON.parse(String(init.body)).ship_date;
      }
      return Response.json({ ...domesticShipment, shipment_status: 'pending', ship_date: shipDate });
    }
    if (pathname === '/v2/carriers') {
      if (limited) return Response.json({ errors: [] }, { status: 429 });
      return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
    }
    if (pathname === '/v2/rates') posts++;
    else assert.equal(pathname, '/v2/shipments/shipment-1/rates');
    return Response.json({
      shipment_id: 'shipment-1', rate_request_id: `request-${posts}`,
      status: working ? 'working' : 'completed',
      rates: working ? [] : [{ ...SHIPSTATION_RATE, rate_id: `rate-${posts}` }],
    });
  };
  const invoke = async () => {
    const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
    const { response } = await handleProfileWriteRequest(request(path, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(providerFetch, { pauseForRatePoll: async () => {} }));
    assertClaimReleased(order.station());
    return response.status;
  };
  assert.equal(await invoke(), 502);
  assert.equal((order.station().rateRequest as CommerceDocumentData).requestId, 'request-1');
  shipDate = '2026-2-01';
  limited = true;
  assert.equal(await invoke(), 429);
  assert.deepEqual(pendingAtUpdate, [undefined, undefined]);
  assert.equal(order.station().rateRequest, undefined);
  limited = false;
  assert.equal(await invoke(), 502);
  assert.equal((order.station().rateRequest as CommerceDocumentData).requestId, 'request-2');
  working = false;
  assert.equal(await invoke(), 200);
  assert.equal(posts, 2);
  assert.partialDeepStrictEqual(order.station().rateQuotes, [{ rateId: 'rate-2' }]);
  assert.equal(order.station().rateRequest, undefined);
});

test('date repair stops before updating a shipment if the claim or pending request changed', async t => {
  for (const race of ['claim', 'request']) {
    const replacement: CommerceDocumentData = race === 'claim'
      ? { ratesClaimId: 'replacement' } : { rateRequest: { requestId: 'new-request' } };
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1', rateRequest: { requestId: 'old-request' } } });
    const calls: string[] = [];
    const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
    const { response } = await handleProfileWriteRequest(request(path, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, path, {}, d1Dependencies(async (input, init) => {
        const { pathname } = new URL(String(input));
        calls.push(`${init?.method} ${pathname}`);
        if (pathname === '/v2/labels') return Response.json({ labels: [] });
        await order.patch({ shipstation: { ...order.station(), ...replacement } });
        return Response.json({ ...domesticShipment, shipment_status: 'pending', ship_date: '2026-2-01' });
      }));
    assert.equal(response.status, 409);
    assert.deepEqual(calls, ['GET /v2/labels', 'GET /v2/shipments/shipment-1']);
    assert.partialDeepStrictEqual(order.station(), replacement);
    if (race === 'claim') assert.deepEqual(order.station().rateRequest, { requestId: 'old-request' });
    else assertClaimReleased(order.station());
  }
});

test('ShipStation stops before sending a stale shipment update, rate request, or poll', async t => {
  for (const [rollover, expected] of [
    ['shipment', ['GET']],
    ['carriers', ['GET', 'PUT', '/v2/carriers']],
    ['poll', ['GET', 'PUT', '/v2/carriers', '/v2/rates']],
  ] as const) {
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
    let now = Date.parse('2026-12-16T04:59:59Z');
    const calls: string[] = [];
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels') return Response.json({ labels: [] });
      if (pathname === '/v2/shipments/shipment-1') {
        calls.push(String(init?.method));
        if (rollover === 'shipment') now += 1000;
        return Response.json(domesticShipment);
      }
      calls.push(pathname);
      if (pathname === '/v2/carriers') {
        if (rollover === 'carriers') now += 1000;
        return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      }
      return Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'working', rates: [] });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, d1Dependencies(providerFetch, {
        nowMs: () => now,
        pauseForRatePoll: async () => { now += 1000; },
      }),
    );
    assert.equal(response.status, 409, rollover);
    assert.match(await response.text(), /Refresh rates/);
    assert.deepEqual(calls, expected, rollover);
    assert.equal(order.station().rateRequest, undefined);
    assert.equal(order.station().rateQuotes, undefined);
    assertClaimReleased(order.station());
  }
});

test('ShipStation resumes a working request but discards a completed stale quote before retrying', async t => {
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
  let posts = 0;
  let working = true;
  const providerFetch: typeof fetch = async input => {
    const { pathname } = new URL(String(input));
    if (pathname === '/v2/labels') return Response.json({ labels: [] });
    if (pathname === '/v2/shipments/shipment-1') return Response.json(domesticShipment);
    if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
    if (pathname === '/v2/rates') posts += 1;
    else assert.equal(pathname, '/v2/shipments/shipment-1/rates');
    return Response.json({
      shipment_id: 'shipment-1', rate_request_id: `request-${posts}`,
      status: working ? 'working' : 'completed',
      rates: working ? [] : [{ ...SHIPSTATION_RATE, ship_date: posts === 1 ? '2026-08-17' : '2026-08-18' }],
    });
  };
  const invoke = () => handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, d1Dependencies(providerFetch, { pauseForRatePoll: async () => {} }),
  );
  assert.equal((await invoke()).response.status, 502);
  assert.equal((order.station().rateRequest as CommerceDocumentData).requestId, 'request-1');
  assertClaimReleased(order.station());
  working = false;
  assert.equal((await invoke()).response.status, 409);
  assert.equal(posts, 1);
  assert.equal(order.station().rateRequest, undefined);
  assert.equal(order.station().rateQuotes, undefined);
  assertClaimReleased(order.station());
  assert.equal((await invoke()).response.status, 200);
  assert.equal(posts, 2);
  assert.ok(order.station().rateQuotes);
  assertClaimReleased(order.station());
});

test('ShipStation rates route preserves manual declarations, repairs zeroed packages, and keeps domestic parcels', async t => {
  const run = async (scenario: {
    shipTo: Record<string, unknown>;
    sourcePackage: Record<string, unknown>;
    storedPackage: Record<string, number>;
    customs?: Record<string, unknown>;
    items?: CommerceDocumentData[];
  }) => {
    const order = orderFixture(t, {
      items: scenario.items ?? [{ kind: 'dude', refId: 1 }],
      shipstation: {
        shipmentId: 'shipment-1',
        package: scenario.storedPackage,
        packageCount: 1,
      },
    });
    let shipmentUpdate: Record<string, unknown> | undefined;
    const providerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      const method = init?.method || 'GET';
      if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
      if (url.pathname === '/v2/shipments/shipment-1' && method === 'GET') {
        return Response.json({
          shipment_id: 'shipment-1',
          ship_to: scenario.shipTo,
          packages: [scenario.sourcePackage],
          ...(scenario.customs ? { customs: scenario.customs } : {}),
        });
      }
      if (url.pathname === '/v2/shipments/shipment-1' && method === 'PUT') {
        shipmentUpdate = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({
          shipment_id: 'shipment-1',
          ship_to: shipmentUpdate.ship_to,
          packages: shipmentUpdate.packages,
        });
      }
      if (url.pathname === '/v2/carriers') {
        return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com', send_rates: true }] });
      }
      if (url.pathname === '/v2/rates') {
        return Response.json({
          shipment_id: 'shipment-1',
          rate_request_id: 'request-1',
          status: 'completed',
          rates: [SHIPSTATION_RATE],
          invalid_rates: [],
          errors: [],
        });
      }
      return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
    };
    const result = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env,
      FULFILLMENT_SHIPSTATION_RATES_PATH,
      {},
      d1Dependencies(providerFetch),
    );
    assert.equal(result.response.status, 200);
    return shipmentUpdate;
  };

  const manualProduct = {
    description: 'Manual cotton art card case',
    quantity: 2,
    value: { amount: 91.25, currency: 'eur' },
    weight: { value: 2, unit: 'ounce' },
    harmonized_tariff_code: '4202.92',
    country_of_origin: 'PT',
    unit_of_measure: 'each',
    sku: 'manual-case',
    sku_description: 'Manual case correction',
    mid_code: 'PTMANUAL123',
    product_url: 'https://mons.shop/manual-case',
    vat_rate: 0.2,
  };
  const manualCustoms = {
    contents: 'gift',
    non_delivery: 'treat_as_abandoned',
    terms_of_trade_code: 'ddp',
    declaration: 'Manual declaration',
    pending_documents: true,
  };
  const manualUpdate = await run({
    shipTo: { ...SHIP_TO, address_line1: '200 Manually Corrected Ave' },
    sourcePackage: {
      package_id: 'se-3',
      package_code: 'package',
      shipment_package_id: 'se-read-only',
      package_name: 'Read only',
      tracking_number: 'private-tracking',
      weight: { value: 20, unit: 'ounce' },
      dimensions: { length: 14, width: 10, height: 4, unit: 'inch' },
      insured_value: { amount: 50, currency: 'usd' },
      label_messages: { reference1: 'Manual reference', reference2: null, reference3: null },
      external_package_id: 'parcel-7',
      content_description: 'Manual corrected contents',
      products: [manualProduct],
    },
    storedPackage: { length: 12, width: 9, height: 2, weight: 12 },
    customs: manualCustoms,
  });
  assert.deepEqual(manualUpdate, {
    ship_date: '2026-08-18T00:00:00Z',
    ship_to: { ...SHIP_TO, address_line1: '200 Manually Corrected Ave' },
    ship_from: SHIP_FROM,
    packages: [{
      package_id: 'se-3',
      package_code: 'package',
      insured_value: { amount: 50, currency: 'usd' },
      label_messages: { reference1: 'Manual reference', reference2: null, reference3: null },
      external_package_id: 'parcel-7',
      content_description: 'Manual corrected contents',
      products: [manualProduct],
      weight: { value: 20, unit: 'ounce' },
      dimensions: { length: 14, width: 10, height: 4, unit: 'inch' },
    }],
    customs: manualCustoms,
  });

  const repairedUpdate = await run({
    shipTo: SHIP_TO,
    sourcePackage: {
      package_code: 'package',
      shipment_package_id: 'se-read-only',
      weight: { value: 0, unit: 'ounce' },
      dimensions: { length: 0, width: 0, height: 0, unit: 'inch' },
    },
    storedPackage: { length: 12, width: 9, height: 2, weight: 12 },
    items: [{ kind: 'box', refId: 1 }, { kind: 'dude', refId: 2 }],
  });
  assert.deepEqual(repairedUpdate, {
    ship_date: '2026-08-18T00:00:00Z',
    ship_to: SHIP_TO,
    ship_from: SHIP_FROM,
    packages: [{
      package_code: 'package',
      content_description: 'Printed collectible art card',
      products: [{
        description: 'Printed collectible art card',
        quantity: 4,
        value: { amount: 14.67, currency: 'usd' },
        weight: { value: 0.2, unit: 'ounce' },
        harmonized_tariff_code: '4911.99',
        country_of_origin: 'US',
        sku: 'card-nft-2',
      }],
      weight: { value: 12, unit: 'ounce' },
      dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
    }],
    customs: {
      contents: 'merchandise',
      non_delivery: 'return_to_sender',
      terms_of_trade_code: 'dap',
    },
  });

  const domesticShipTo = {
    ...SHIP_TO,
    city_locality: 'New York',
    state_province: 'NY',
    postal_code: '10001',
    country_code: 'US',
  };
  const domesticUpdate = await run({
    shipTo: domesticShipTo,
    sourcePackage: {
      package_code: 'package',
      weight: { value: 15, unit: 'ounce' },
      dimensions: { length: 13, width: 8, height: 3, unit: 'inch' },
    },
    storedPackage: { length: 12, width: 9, height: 2, weight: 12 },
  });
  assert.deepEqual(domesticUpdate, {
    ship_date: '2026-08-18T00:00:00Z',
    ship_to: domesticShipTo,
    ship_from: SHIP_FROM,
    packages: [{
      package_code: 'package',
      weight: { value: 15, unit: 'ounce' },
      dimensions: { length: 13, width: 8, height: 3, unit: 'inch' },
    }],
  });
});

test('ShipStation rates route rejects a parcel lighter than its declared products', async t => {
  const order = orderFixture(t, {
    shipstation: {
      shipmentId: 'shipment-1',
      package: { length: 12, width: 9, height: 2, weight: 4 },
      packageCount: 1,
    },
  });
  let updateCalls = 0;
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    const method = init?.method || 'GET';
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1' && method === 'GET') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_to: SHIP_TO,
        customs: {
          contents: 'merchandise',
          non_delivery: 'return_to_sender',
          terms_of_trade_code: 'dap',
        },
        packages: [{
          content_description: 'Manual cotton T-shirt',
          weight: { value: 4, unit: 'ounce' },
          dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
          products: [{
            description: 'Manual cotton T-shirt',
            quantity: 1,
            value: { amount: 144, currency: 'usd' },
            weight: { value: 10, unit: 'ounce' },
            harmonized_tariff_code: '6109.10',
            country_of_origin: 'US',
            sku: 'manual-shirt',
          }],
        }],
      });
    }
    if (url.pathname === '/v2/shipments/shipment-1' && method === 'PUT') updateCalls += 1;
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 409);
  assert.deepEqual(await result.response.json(), {
    ok: false,
    error: {
      code: 'failed-precondition',
      message: 'Package weight must be at least 10 oz for the customs items in this shipment.',
    },
  });
  assert.equal(updateCalls, 0);
});

test('ShipStation rates route resumes and polls pending requests with exact delays', async t => {
  const run = async (mode: 'fresh' | 'resumed' | 'changed' | 'working', nowMs = NOW_MS, savedShipDay = '2026-08-18') => {
    const packageWeight = mode === 'resumed' ? 1616 : 4;
    const requestedAt = nowMs - 1_000;
    const product = {
      description: 'Printed collectible art card',
      quantity: 1,
      value: { amount: 14.67, currency: 'usd' },
      weight: { value: 0.2, unit: 'ounce' },
      harmonized_tariff_code: '4911.99',
      country_of_origin: 'US',
      sku: 'card-nft-2',
    };
    const inputHash = await shipStationRateInputHash({
      ship_date: `${savedShipDay}T00:00:00Z`,
      ship_to: SHIP_TO,
      ship_from: SHIP_FROM,
      packages: [{
        content_description: 'Printed collectible art card',
        products: [product],
        weight: { value: packageWeight, unit: 'ounce' },
        dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
      }],
      customs: {
        contents: 'merchandise',
        non_delivery: 'return_to_sender',
        terms_of_trade_code: 'dap',
      },
    });
    const order = orderFixture(t, {
      addressSnapshot: {
        encrypted: encryptedAddress('Ivan\n100 Main St\nIstanbul, 34000\nTurkey'),
        countryCode: 'TR',
      },
      shipstation: {
        shipmentId: 'shipment-1',
        package: { length: 12, width: 9, height: 2, weight: packageWeight },
        packageCount: 1,
        ...(mode === 'resumed' || mode === 'changed' ? {
          rateRequest: {
            requestId: 'request-1',
            createdAt: new Date(requestedAt).toISOString(),
            requestedAt,
            shipmentId: 'shipment-1',
            inputHash: mode === 'changed' ? '0'.repeat(64) : inputHash,
            package: { length: 12, width: 9, height: 2, weight: packageWeight },
          },
        } : {}),
      },
    });
    const writes: CommerceDocumentData[] = [];
    order.afterWrite = () => { writes.push(order.station()); };
    let pollCalls = 0;
    let shipDate: unknown;
    const delays: number[] = [];
    const shipStationCalls: string[] = [];
    const providerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      const method = init?.method || 'GET';
      shipStationCalls.push(`${method} ${url.pathname}`);
      if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
      if (url.pathname === '/v2/shipments/shipment-1' && method === 'GET') {
        return Response.json({
          shipment_id: 'shipment-1',
          ship_to: SHIP_TO,
          customs: {
            contents: 'merchandise',
            non_delivery: 'return_to_sender',
            terms_of_trade_code: 'dap',
          },
          packages: [{
            content_description: 'Printed collectible art card',
            weight: { value: packageWeight, unit: 'ounce' },
            dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
            products: [product],
          }],
        });
      }
      if (url.pathname === '/v2/shipments/shipment-1' && method === 'PUT') {
        shipDate = JSON.parse(String(init?.body)).ship_date;
        return Response.json({
          shipment_id: 'shipment-1',
          packages: [{
            weight: { value: packageWeight, unit: 'ounce' },
            dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
          }],
        });
      }
      if (url.pathname === '/v2/carriers') {
        return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      }
      if (url.pathname === '/v2/rates' && method === 'POST') {
        return Response.json({
          shipment_id: 'shipment-1',
          rate_request_id: 'request-1',
          created_at: new Date(nowMs).toISOString(),
          status: 'working',
          rates: [],
        });
      }
      if (url.pathname === '/v2/shipments/shipment-1/rates') {
        pollCalls += 1;
        const completed = mode === 'resumed' || mode === 'changed' || (mode === 'fresh' && pollCalls === 3);
        return Response.json([{
          shipment_id: 'shipment-1',
          rate_request_id: 'request-1',
          created_at: url.searchParams.get('created_at_start'),
          status: completed ? 'completed' : 'working',
          rates: completed ? [SHIPSTATION_RATE] : [],
        }]);
      }
      return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
    };
    const result = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env,
      FULFILLMENT_SHIPSTATION_RATES_PATH,
      {},
      d1Dependencies(providerFetch, {
        nowMs: () => nowMs,
        pauseForRatePoll: async (_signal, delayMs) => { delays.push(delayMs); },
      }),
    );
    return { writes, delays, result, shipStationCalls, shipDate, inputHash };
  };

  const fresh = await run('fresh');
  assert.equal(fresh.result.response.status, 200);
  assert.deepEqual(fresh.delays, [400, 800, 1200]);
  assert.equal(fresh.writes.length, 4);
  assert.equal((fresh.writes[2].rateRequest as CommerceDocumentData).requestId, 'request-1');
  assert.equal((fresh.writes[2].rateRequest as CommerceDocumentData).inputHash, fresh.inputHash);
  assert.equal(fresh.writes[3].rateRequest, undefined);

  const resumed = await run('resumed');
  assert.equal(resumed.result.response.status, 200);
  assert.deepEqual(resumed.delays, []);
  assert.equal(resumed.shipStationCalls.some((call) => call === 'GET /v2/carriers'), false);
  assert.equal(resumed.shipStationCalls.some((call) => call === 'POST /v2/rates'), false);

  await t.test('one-second-old requests expire at New York midnight, including daylight saving time', async () => {
    for (const [utc, savedShipDay, expectedDay] of [
      ['2026-08-19T00:00:00Z', '2026-08-18', '2026-08-18'],
      ['2026-08-19T03:59:59Z', '2026-08-18', '2026-08-18'],
      ['2026-08-19T04:00:00Z', '2026-08-18', '2026-08-19'],
      ['2026-12-16T04:59:59Z', '2026-12-15', '2026-12-15'],
      ['2026-12-16T05:00:00Z', '2026-12-15', '2026-12-16'],
    ]) {
      const attempt = await run('resumed', Date.parse(utc), savedShipDay);
      assert.equal(attempt.result.response.status, 200, utc);
      assert.equal(attempt.shipDate, `${expectedDay}T00:00:00Z`, utc);
      const poll = 'GET /v2/shipments/shipment-1/rates';
      const rateCalls = attempt.shipStationCalls.filter(call => call.endsWith('/rates'));
      assert.deepEqual(rateCalls, savedShipDay === expectedDay ? [poll] : ['POST /v2/rates', poll], utc);
    }
  });

  const changed = await run('changed');
  assert.equal(changed.result.response.status, 200);
  assert.equal(changed.shipStationCalls.some((call) => call === 'GET /v2/carriers'), true);
  assert.equal(changed.shipStationCalls.some((call) => call === 'POST /v2/rates'), true);

  const working = await run('working');
  assert.equal(working.result.response.status, 502);
  assert.equal((await working.result.response.json() as { error: { code: string } }).error.code, 'unavailable');
  assert.deepEqual(working.delays, [400, 800, 1200]);
  const pending = working.writes.at(-1)!;
  assert.equal((pending.rateRequest as CommerceDocumentData).requestId, 'request-1');
  assertClaimReleased(pending);
});

test('ShipStation rates route maps rate limits, timeouts, and oversized responses', async t => {
  const run = async (mode: 'rate-limit' | 'timeout' | 'empty' | 'oversized') => {
    const order = orderFixture(t, {
      addressSnapshot: {
        encrypted: encryptedAddress('Ivan\n100 Main St\nIstanbul, 34000\nTurkey'),
        countryCode: 'TR',
      },
      shipstation: {
        shipmentId: 'shipment-1',
        package: { length: 12, width: 9, height: 2, weight: 4 },
        packageCount: 1,
      },
    });
    const providerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      const method = init?.method || 'GET';
      if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
      if (url.pathname === '/v2/shipments/shipment-1') {
        return Response.json({
          shipment_id: 'shipment-1',
          ship_to: SHIP_TO,
          packages: [{
            weight: { value: 4, unit: 'ounce' },
            dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
          }],
        });
      }
      if (url.pathname === '/v2/carriers') {
        if (mode === 'rate-limit') return Response.json({ errors: [] }, { status: 429 });
        if (mode === 'empty' || mode === 'oversized') {
          return Response.json({ carriers: [] }, mode === 'oversized' ? { headers: { 'Content-Length': String(513 * 1024) } } : undefined);
        }
        return new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(init?.signal?.reason);
          init?.signal?.addEventListener('abort', abort, { once: true });
        });
      }
      return Response.json({ error: `unexpected ${method} ${url.pathname}` }, { status: 500 });
    };
    return handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env,
      FULFILLMENT_SHIPSTATION_RATES_PATH,
      {},
      d1Dependencies(providerFetch, { ...(mode === 'timeout' ? { timeoutMs: 50 } : {}) }),
    );
  };

  for (const [mode, status, code] of [
    ['rate-limit', 429, 'resource-exhausted'],
    ['timeout', 504, 'deadline-exceeded'],
    ['empty', 409, 'failed-precondition'],
    ['oversized', 502, 'unavailable'],
  ] as const) {
    const result = await run(mode);
    assert.equal(result.response.status, status, mode);
    assert.equal((await result.response.json() as { error: { code: string } }).error.code, code, mode);
  }
});

test('ShipStation rates route rejects a fresh foreign claim before reading a multi-package shipment', async t => {
  let shipmentReads = 0;
  const order = orderFixture(t, {
    shipstation: {
      shipmentId: 'shipment-1',
      ratesClaimId: 'foreign-claim',
      ratesClaimedAt: NOW_MS - 1_000,
      ratesClaimedBy: OTHER,
    },
  });
  const initial = order.read();
  const write = t.mock.fn(() => {});
  order.beforeWrite = write;
  const providerFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1') {
      shipmentReads += 1;
      return Response.json({ shipment_id: 'shipment-1', packages: [{}, {}] });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 409);
  assert.equal(shipmentReads, 0);
  assert.equal(write.mock.callCount(), 0);
  assert.deepEqual(order.read(), initial);
});

test('ShipStation rates stop at a discovered label error before updating the shipment or getting rates', async t => {
  const savedPackage = { length: 12, width: 9, height: 2, weight: 4 };
  for (const mode of ['discovered', 'stored', 'new-tracking']) {
    const label = {
      label_id: 'label-1', shipment_id: 'shipment-1', status: 'error', tracking_number: 'tracking-1',
      label_download: { pdf: 'https://labels.example/not-for-shipment.pdf' },
    };
    const order = orderFixture(t, { shipstation: {
      shipmentId: 'shipment-1',
      package: savedPackage,
      packageCount: 1,
      rateQuotes: [{ rateId: 'stale' }],
      ...(mode !== 'discovered' ? { label: {
        labelId: 'label-1', shipmentId: 'shipment-1', status: 'error',
        ...(mode === 'stored' ? { trackingNumber: 'tracking-1' } : {}),
      } } : {}),
    } });
    const calls: string[] = [];
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      calls.push(`${init?.method} ${pathname}`);
      if (pathname === '/v2/labels/label-1') return Response.json(label);
      if (pathname === '/v2/labels') return Response.json({ labels: [label] });
      if (pathname === '/v2/shipments/shipment-1') {
        return Response.json({ shipment_id: 'shipment-1', shipment_status: 'label_purchased', ship_to: SHIP_TO, packages: [{}] });
      }
      throw new Error('Unexpected provider call');
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, {
        dropId: 'card_nft_2', deliveryId: 7, package: { ...savedPackage, weight: 8 },
      }),
      order.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(response.status, 200);
    const payload = await response.json() as {
      label: { status: string; trackingNumber?: string }; rates: unknown[]; labelDownloadUrl?: string; canRetryLabel?: boolean;
    };
    assert.equal(payload.label.status, 'error');
    assert.equal(payload.label.trackingNumber, 'tracking-1');
    assert.equal(payload.canRetryLabel, undefined);
    assert.equal(Object.hasOwn(payload, 'package'), false, 'Do not clear the unapplied package edit');
    assert.deepEqual(order.station().package, savedPackage);
    assert.equal(payload.labelDownloadUrl, undefined);
    assert.deepEqual(payload.rates, []);
    assert.deepEqual(order.station().label, { ...payload.label, recordedBy: OWNER });
    assert.equal(order.station().rateQuotes, undefined);
    assert.equal(order.read().fulfillmentTrackingCode, undefined);
    assert.deepEqual(calls, {
      discovered: ['GET /v2/labels'],
      stored: ['GET /v2/labels/label-1', 'GET /v2/labels', 'GET /v2/shipments/shipment-1'],
      'new-tracking': ['GET /v2/labels/label-1'],
    }[mode]);
    assertClaimReleased(order.station());
  }
});

test('the second rate scan releases its claim when the listing contradicts the same verified error', async t => {
  const label = { labelId: 'failed', shipmentId: 'shipment-1', status: 'error', purchasedAt: NOW_MS };
  const failed = { label_id: label.labelId, shipment_id: label.shipmentId, status: 'error' };
  const order = orderFixture(t, { shipstation: { shipmentId: label.shipmentId, label } });
  const path = FULFILLMENT_SHIPSTATION_RATES_PATH;
  let scans = 0;
  const { response } = await handleProfileWriteRequest(
    request(path, { dropId: 'card_nft_2', deliveryId: 7 }), order.env, path, {},
    d1Dependencies(async input => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') return Response.json(failed);
      if (pathname === '/v2/labels') return Response.json({ labels: ++scans === 1 ? [] : [{ ...failed, status: 'completed' }] });
      assert.equal(pathname, '/v2/shipments/shipment-1');
      return Response.json({ ...domesticShipment, shipment_status: 'pending' });
    }),
  );
  assert.equal(response.status, 200);
  assert.equal(scans, 2);
  assert.partialDeepStrictEqual(await response.json(), { label, rates: [] });
  assertClaimReleased(order.station());
});

test('ShipStation rate refresh reports label changes and stops on a purchased shipment', async t => {
  const label = { labelId: 'failed', shipmentId: 'shipment-1', status: 'error' };
  for (const mode of ['pending', 'stale-list', 'voided', 'concurrent-error', 'purchased-on-update']) {
    const retryable = mode === 'pending' || mode === 'stale-list';
    const stored = retryable || mode === 'voided';
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1', ...(stored ? { label } : {}) } });
    let lists = 0;
    let updates = 0;
    let rates = 0;
    const providerFetch: typeof fetch = async (input, init) => {
      const { pathname } = new URL(String(input));
      if (pathname === '/v2/labels/failed') {
        return Response.json({
          label_id: 'failed', shipment_id: 'shipment-1', status: 'error', voided: mode === 'voided',
          created_at: '2026-08-18T09:00:00Z',
        });
      }
      if (pathname === '/v2/labels') {
        lists++;
        if (mode === 'stale-list') return Response.json({ labels: [
          { label_id: 'older', shipment_id: 'shipment-1', status: 'error', created_at: '2026-08-17T09:00:00Z' },
        ] });
        if (mode === 'concurrent-error') await order.patch({ shipstation: { ...order.station(), label } });
        return Response.json({ labels: [] });
      }
      if (pathname === '/v2/shipments/shipment-1') {
        if (init?.method === 'PUT') updates++;
        return Response.json({
          ...domesticShipment,
          shipment_status: updates && mode === 'purchased-on-update' ? 'label_purchased' : 'pending',
        });
      }
      rates++;
      if (pathname === '/v2/carriers') return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      return Response.json({ shipment_id: 'shipment-1', rate_request_id: 'r', status: 'completed', rates: [SHIPSTATION_RATE] });
    };
    const { response } = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, d1Dependencies(providerFetch),
    );
    assert.equal(updates, mode === 'concurrent-error' ? 0 : 1, mode);
    assert.equal(rates, stored ? 2 : 0, mode);
    assertClaimReleased(order.station());
    assert.equal(response.status, mode === 'purchased-on-update' ? 409 : 200, mode);
    if (response.ok) {
      const result = await response.json() as { label: typeof label; canRetryLabel?: boolean; rates: unknown[] };
      assert.equal(result.label.status, mode === 'voided' ? 'voided' : 'error');
      assert.equal(result.label.labelId, label.labelId);
      assert.equal(result.canRetryLabel, retryable ? true : undefined);
      if (mode === 'stale-list') {
        assert.equal(lists, 2);
        assert.equal((order.station().label as typeof label).labelId, label.labelId);
        assert.equal(result.rates.length, 1);
      }
    }
  }
});

test('ShipStation rates route rejects same-id label state changes', async t => {
  const previousLabel = { labelId: 'label-1', shipmentId: 'shipment-1', status: 'error', trackingNumber: 'old-tracking' };
  const updatedLabel = { ...previousLabel, status: 'voided', trackingNumber: 'new-tracking' };
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1', label: previousLabel } });
  order.afterWrite = () => {
    order.afterWrite = undefined;
    assert.equal(typeof order.station().ratesClaimId, 'string');
    return order.patch({ shipstation: { ...order.station(), label: updatedLabel } });
  };
  const providerFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/labels/label-1') {
      return Response.json({ label_id: 'label-1', shipment_id: 'shipment-1', status: 'error' });
    }
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1') {
      return Response.json({
        shipment_id: 'shipment-1',
        shipment_status: 'pending',
        ship_to: SHIP_TO,
        packages: [{
          weight: { value: 4, unit: 'ounce' },
          dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
        }],
      });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 409);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'aborted');
  assert.deepEqual(order.station().label, updatedLabel);
  assertClaimReleased(order.station());
});

test('ShipStation rates route stops when an updated shipment becomes multi-package', async t => {
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1', packageCount: 1,
    package: { length: 12, width: 9, height: 2, weight: 4 }, rateQuotes: [{ rateId: 'stale' }],
    rateRequest: { requestId: 'pending' } } });
  const shipStationPaths: string[] = [];
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    const method = init?.method || 'GET';
    shipStationPaths.push(`${method} ${url.pathname}`);
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1' && method === 'GET') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_to: SHIP_TO,
        packages: [{
          weight: { value: 4, unit: 'ounce' },
          dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
        }],
      });
    }
    if (url.pathname === '/v2/shipments/shipment-1' && method === 'PUT') {
      return Response.json({ shipment_id: 'shipment-1', packages: [{}, {}] });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 200);
  assert.deepEqual(await result.response.json(), {
    deliveryId: 7,
    shipmentId: 'shipment-1',
    packageCount: 2,
    rates: [],
    invalidRates: [],
  });
  assert.deepEqual(order.station(), { shipmentId: 'shipment-1', packageCount: 2 });
  assert.equal(shipStationPaths.some((path) => path.includes('/v2/rates') || path.includes('/v2/carriers')), false);
});

test('ShipStation rates route rejects concurrent label, purchase, and claim changes', async t => {
  for (const race of ['label', 'purchase', 'claim'] as const) {
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
    const writeAfterReplacement = t.mock.fn(() => {});
    const replacement: CommerceDocumentData = race === 'label'
      ? { label: { labelId: 'label-new', shipmentId: 'shipment-1', status: 'completed', purchasedAt: NOW_MS } }
      : race === 'purchase'
        ? { labelPurchase: { status: 'purchasing', requestId: 'purchase-new' } }
        : { ratesClaimId: 'claim-new', ratesClaimedAt: NOW_MS, ratesClaimedBy: OTHER };
    order.afterWrite = async () => {
      order.afterWrite = undefined;
      assert.equal(typeof order.station().ratesClaimId, 'string');
      await order.patch({ shipstation: { ...order.station(), ...replacement } });
      order.beforeWrite = writeAfterReplacement;
    };
    const shipStationPaths: string[] = [];
    const providerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      const method = init?.method || 'GET';
      shipStationPaths.push(`${method} ${url.pathname}`);
      if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
      if (url.pathname === '/v2/shipments/shipment-1') {
        return Response.json({
          shipment_id: 'shipment-1',
          ship_to: SHIP_TO,
          packages: [{
            weight: { value: 4, unit: 'ounce' },
            dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
          }],
        });
      }
      return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
    };
    const result = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env,
      FULFILLMENT_SHIPSTATION_RATES_PATH,
      {},
      d1Dependencies(providerFetch),
    );
    assert.equal(result.response.status, 409, race);
    assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'aborted', race);
    assert.equal(writeAfterReplacement.mock.callCount(), race === 'claim' ? 0 : 1, race);
    for (const [key, value] of Object.entries(replacement)) assert.deepEqual(order.station()[key], value, race);
    if (race !== 'claim') assertClaimReleased(order.station());
    assert.equal(shipStationPaths.some((path) => path.includes('/v2/rates') || path.includes('/v2/carriers')), false);
  }
});

test('ShipStation rates route preserves purchase, package-count, and refresh-claim guards', async t => {
  let multiPackage = false;
  const order = orderFixture(t, { addressSnapshot: {}, shipstation: { shipmentId: 'shipment-1', labelPurchase: { status: 'unknown' } } });
  let writes = 0;
  order.afterWrite = () => { writes += 1; };
  const providerFetch: typeof fetch = async (input) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_to: SHIP_TO,
        packages: multiPackage
          ? [{ weight: {}, dimensions: {} }, { weight: {}, dimensions: {} }]
          : [{
              weight: { value: 4, unit: 'ounce' },
              dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
            }],
      });
    }
    return Response.json({ error: 'unexpected' }, { status: 500 });
  };
  const invoke = () => handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  const purchase = await invoke();
  assert.equal(purchase.response.status, 200);
  assert.equal((await purchase.response.json() as { purchaseUnknown: boolean }).purchaseUnknown, true);
  assert.equal(writes, 0);
  multiPackage = true;
  await order.patch({ shipstation: { shipmentId: 'shipment-1' } });
  const multi = await invoke();
  assert.equal(multi.response.status, 200);
  assert.equal((await multi.response.json() as { packageCount: number }).packageCount, 2);
  assert.equal(writes, 2);
  await order.patch({ shipstation: { shipmentId: 'shipment-1', ratesClaimedAt: NOW_MS - 1_000, ratesClaimedBy: OTHER } });
  writes = 0;
  const claimed = await invoke();
  assert.equal(claimed.response.status, 409);
  assert.equal((await claimed.response.json() as { error: { code: string } }).error.code, 'aborted');
  assert.equal(writes, 0);
  const missingOrigin = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    { ...order.env, SHIPSTATION_SHIP_FROM: '' },
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(missingOrigin.response.status, 409);
  assert.equal((await missingOrigin.response.json() as { error: { code: string } }).error.code, 'failed-precondition');
  assert.equal(missingOrigin.authOutcome, 'provider-failure');
});

test('ShipStation rates route safely releases its own claim after an upstream failure', async t => {
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
  const statesAtShipmentPut: CommerceDocumentData[] = [];
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1' && (init?.method || 'GET') === 'GET') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_to: SHIP_TO,
        packages: [{
          weight: { value: 4, unit: 'ounce' },
          dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
        }],
      });
    }
    if (url.pathname === '/v2/shipments/shipment-1' && init?.method === 'PUT') {
      statesAtShipmentPut.push(order.station());
      return Response.json({ errors: [{ error_code: 'server_error' }] }, { status: 503 });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 502);
  assert.equal((await result.response.json() as { error: { code: string } }).error.code, 'unavailable');
  assert.equal(statesAtShipmentPut.length, 1);
  const [claimed] = statesAtShipmentPut;
  assert.ok(typeof claimed.ratesClaimId === 'string' && claimed.ratesClaimId.length > 0);
  assert.equal(claimed.ratesClaimedBy, OWNER);
  assert.equal(claimed.ratesClaimedAt, NOW_MS);
  assert.deepEqual(order.station(), { shipmentId: 'shipment-1' });
});

const labelListOnly: typeof fetch = async (input) => {
  const url = new URL(String(input));
  assert.equal(url.hostname, 'api.shipstation.com');
  assert.equal(url.pathname, '/v2/labels');
  return Response.json({ labels: [] });
};

test('ShipStation rates route releases a claim whose successful commit response was lost', async t => {
  for (const failure of ['lost-reply', 'write-conflict'] as const) {
    const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
    let claimPersisted = false;
    order.afterWrite = () => {
      order.afterWrite = undefined;
      claimPersisted = typeof order.station().ratesClaimId === 'string';
      if (failure === 'write-conflict') throw new CommerceWriteConflict();
      throw new TypeError('connection closed after commit');
    };
    const result = await handleProfileWriteRequest(
      request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
      order.env,
      FULFILLMENT_SHIPSTATION_RATES_PATH,
      {},
      d1Dependencies(labelListOnly, { timeoutMs: 2_000 }),
    );
    const expected = failure === 'write-conflict' ? { status: 409, code: 'aborted' } : { status: 500, code: 'internal' };
    assert.equal(result.response.status, expected.status, failure);
    assert.equal((await result.response.json() as { error: { code: string } }).error.code, expected.code, failure);
    assert.equal(claimPersisted, true);
    assert.deepEqual(order.station(), { shipmentId: 'shipment-1' });
  }
});

test('ShipStation rates route releases a claim that becomes visible during cleanup', async t => {
  const initial = { shipmentId: 'shipment-1' };
  const order = orderFixture(t, { shipstation: initial });
  let pending: CommerceDocumentData;
  let cleanupReads = 0;
  order.afterWrite = async () => {
    order.afterWrite = undefined;
    pending = order.station();
    assert.equal(typeof pending.ratesClaimId, 'string');
    await order.patch({ shipstation: initial });
    order.afterRead = () => {
      cleanupReads += 1;
      if (cleanupReads === 1) return order.patch({ shipstation: pending });
    };
    throw new ProfileReadError('unavailable', 502, 'The claim commit response was lost.');
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(labelListOnly, { timeoutMs: 2_000 }),
  );
  assert.equal(result.response.status, 502);
  assert.equal(cleanupReads, 2);
  assert.deepEqual(order.station(), initial);
});

test('ShipStation rates route never releases a replacement claim', async t => {
  const order = orderFixture(t, { shipstation: { shipmentId: 'shipment-1' } });
  const replacement = { ratesClaimId: 'replacement-claim', ratesClaimedBy: OTHER, ratesClaimedAt: NOW_MS };
  const writeAfterReplacement = t.mock.fn(() => {});
  const providerFetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    assert.equal(url.hostname, 'api.shipstation.com');
    if (url.pathname === '/v2/labels') return Response.json({ labels: [] });
    if (url.pathname === '/v2/shipments/shipment-1' && (init?.method || 'GET') === 'GET') {
      return Response.json({
        shipment_id: 'shipment-1',
        ship_to: SHIP_TO,
        packages: [{
          weight: { value: 4, unit: 'ounce' },
          dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
        }],
      });
    }
    if (url.pathname === '/v2/shipments/shipment-1' && init?.method === 'PUT') {
      await order.patch({ shipstation: { ...order.station(), ...replacement } });
      order.beforeWrite = writeAfterReplacement;
      return Response.json({ errors: [{ error_code: 'server_error' }] }, { status: 503 });
    }
    return Response.json({ error: 'unexpected ShipStation request' }, { status: 500 });
  };
  const result = await handleProfileWriteRequest(
    request(FULFILLMENT_SHIPSTATION_RATES_PATH, { dropId: 'card_nft_2', deliveryId: 7 }),
    order.env,
    FULFILLMENT_SHIPSTATION_RATES_PATH,
    {},
    d1Dependencies(providerFetch),
  );
  assert.equal(result.response.status, 502);
  assert.equal(writeAfterReplacement.mock.callCount(), 0);
  assert.deepEqual(order.station(), { shipmentId: 'shipment-1', ...replacement });
});
