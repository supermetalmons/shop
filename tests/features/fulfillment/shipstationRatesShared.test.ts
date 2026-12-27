import assert from 'node:assert/strict';
import test from 'node:test';

import {
  createShipStationShipment,
  getShipStationShipmentByExternalId,
  getShipStationShipmentById,
  getShipStationShipmentRates,
  getShipStationRateById,
  parseShipStationShipFrom,
  requestShipStationShipmentRates,
  shipStationAddressCorrectionFields,
  shipStationCustomsValue,
  shipStationExternalId,
  shipStationPackageInputFromShipmentPackage,
  shipStationPackageProducts,
  ShipStationAddressCorrectionProviderError,
  ShipStationRatesProviderError,
  updateShipStationShipment,
} from '../../../shared/shipstationRates.ts';

const ALL_EDITABLE_ADDRESS_FIELDS = [
  'name',
  'address_line1',
  'address_line2',
  'address_line3',
  'city_locality',
  'state_province',
  'postal_code',
  'country_code',
];

const SHIP_TO = {
  name: 'Manually Corrected Recipient',
  company_name: 'Corrected Company',
  email: 'corrected@example.com',
  address_line1: '200 Corrected Ave',
  address_line2: 'Suite 4',
  city_locality: 'Istanbul',
  state_province: 'IST',
  postal_code: '34000',
  country_code: 'TR',
  address_residential_indicator: 'yes' as const,
  instructions: 'Side door',
  geolocation: [{ type: 'what3words', value: 'cats.with.thumbs' }],
};

function rateQuote(rateId: string, carrierCode: string | undefined, amount = 10) {
  return {
    rate_id: rateId,
    shipment_id: 'shipment-1',
    carrier_id: `carrier-${rateId}`,
    carrier_code: carrierCode,
    carrier_friendly_name: 'Custom account name',
    service_code: 'service-1',
    service_type: 'Shipping service',
    validation_status: 'valid',
    shipping_amount: { currency: 'usd', amount },
    insurance_amount: { currency: 'usd', amount: 0 },
    confirmation_amount: { currency: 'usd', amount: 0 },
    other_amount: { currency: 'usd', amount: 0 },
  };
}

function rateResponse(rates: ReturnType<typeof rateQuote>[] = []) {
  return {
    shipment_id: 'shipment-1',
    rate_request_id: 'request-1',
    status: 'completed',
    rates,
  };
}

test('shared ShipStation rates client validates the origin secret', () => {
  assert.deepEqual(parseShipStationShipFrom(JSON.stringify({
    name: 'mons.shop',
    address_line1: '1061 10th Street',
    city_locality: 'West Pittsburg',
    postal_code: '16160',
    country_code: 'us',
  })), {
    name: 'mons.shop',
    address_line1: '1061 10th Street',
    city_locality: 'West Pittsburg',
    state_province: '',
    postal_code: '16160',
    country_code: 'US',
    address_residential_indicator: 'no',
  });
  assert.throws(
    () => parseShipStationShipFrom('{}'),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'failed-precondition',
  );
});

test('shared ShipStation address correction fields are allowlisted, canonical, and PII-free', () => {
  assert.deepEqual(shipStationAddressCorrectionFields({ errors: [
    { error_code: 'unspecified', field_name: 'state_province', message: 'Ivan at 100 Private Street' },
    { error_code: 'invalid_field_value', field_name: 'shipment.ship_to.postal_code', field_value: 'private' },
    { error_code: 'invalid_field_value', field_name: 'ship_to.state_province' },
    { error_code: 'invalid_field_value', field_name: 'packages[0].weight.value' },
  ] }), ['state_province', 'postal_code']);
  assert.deepEqual(shipStationAddressCorrectionFields({ errors: [
    { error_code: 'invalid_address', message: 'Ivan at 100 Private Street' },
  ] }), ALL_EDITABLE_ADDRESS_FIELDS);
  assert.deepEqual(shipStationAddressCorrectionFields({ errors: [
    { error_code: 'invalid_address', field_name: 'address' },
    { error_code: 'invalid_address', field_name: 'shipment.ship_to.address' },
  ] }), ALL_EDITABLE_ADDRESS_FIELDS);
  assert.deepEqual(shipStationAddressCorrectionFields({ errors: [
    { error_code: 'invalid_address', field_name: 'shipment.ship_from.state_province' },
    { error_code: 'invalid_address', field_name: 'shipment.ship_from_address_line1' },
    { error_code: 'invalid_address', field_name: 'shipment.packages[0].weight.value' },
    { error_code: 'invalid_address', field_name: 'package_id' },
    { error_code: 'invalid_address', field_name: 'shipment.customs.contents' },
    { error_code: 'invalid_address', field_name: 'customs_items' },
    { error_code: 'invalid_address', field_name: 'carrier.id' },
    { error_code: 'invalid_address', field_name: 'carrier_id' },
    { error_code: 'invalid_address', field_name: 'label_format' },
  ] }), []);
  assert.deepEqual(shipStationAddressCorrectionFields({ errors: [
    { error_code: 'unspecified', field_name: 'shipment.ship_to' },
  ] }), ALL_EDITABLE_ADDRESS_FIELDS);
  assert.doesNotMatch(JSON.stringify(shipStationAddressCorrectionFields({ errors: [
    { error_code: 'unspecified', field_name: 'state_province', field_value: '100 Private Street' },
  ] })), /Private/);
});

test('shared ShipStation rates client rejects malformed and inconsistent success responses', async () => {
  const carriers = Response.json({ carriers: [{ carrier_id: 'active', carrier_code: 'stamps_com', send_rates: true }] });
  for (const rateResponse of [
    new Response('not-json', { status: 200 }),
    Response.json({ shipment_id: 'shipment-2', rate_request_id: 'request-1', status: 'completed', rates: [] }),
    Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'mystery', rates: [] }),
    Response.json({ shipment_id: 'shipment-1', status: 'working', rates: [] }),
    Response.json({ shipment_id: 'shipment-1', status: 'completed', rates: [] }),
    Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed', rates: {} }),
    Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed', invalid_rates: {} }),
    Response.json({ shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed', errors: {} }),
  ]) {
    let calls = 0;
    await assert.rejects(
      requestShipStationShipmentRates('api-key', 'shipment-1', {
        fetch: async () => {
          calls += 1;
          return calls === 1 ? carriers.clone() : rateResponse.clone();
        },
      }),
      (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
    );
  }
});

test('shared ShipStation shipment client rejects incomplete and mismatched success responses', async () => {
  for (const payload of [
    { shipment_id: 'shipment-2', packages: [] },
    { shipment_id: 'shipment-1' },
    { packages: [] },
  ]) {
    await assert.rejects(
      getShipStationShipmentById('api-key', 'shipment-1', { fetch: async () => Response.json(payload) }),
      (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
    );
    let calls = 0;
    await assert.rejects(
      updateShipStationShipment('api-key', 'shipment-1', {}, {
        fetch: async () => {
          calls += 1;
          return Response.json(payload);
        },
      }),
      (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
    );
    assert.equal(calls, 1);
  }
  await assert.rejects(
    getShipStationShipmentById('api-key', 'shipment-1', {
      fetch: async () => Response.json({ shipment_id: 'shipment-1', packages: [] }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
  );
});

test('shared ShipStation shipment client retains sanitized destinations from wrapped and unwrapped responses', async () => {
  const customs = {
    contents: 'gift',
    contents_explanation: 'Manually corrected contents',
    non_delivery: 'treat_as_abandoned',
    terms_of_trade_code: 'ddp',
    declaration: 'Manual declaration',
    invoice_additional_details: {
      freight_charge: { amount: 2, currency: 'usd' },
      insurance_charge: { amount: 1, currency: 'usd' },
      other_charge: { amount: 0.5, currency: 'usd' },
      other_charge_description: 'Manual handling',
      discount: { amount: 0.25, currency: 'usd' },
    },
    importer_of_record: SHIP_TO,
    pending_documents: true,
  } as const;
  for (const wrapped of [false, true]) {
    const raw = {
      shipment_id: 'shipment-1',
      ship_to: {
        ...SHIP_TO,
        name: ` ${SHIP_TO.name} `,
        address_validation_status: 'verified',
      },
      customs,
      packages: [],
    };
    const shipment = await getShipStationShipmentById('api-key', 'shipment-1', {
      fetch: async () => Response.json(wrapped ? { shipment: raw } : raw),
    });
    assert.deepEqual(shipment.ship_to, SHIP_TO);
    assert.deepEqual(shipment.customs, customs);
  }
});

test('shared ShipStation customs and products preserve complete corrections and reject malformed declarations', () => {
  const products = [{
    description: 'Manually corrected cotton shirt',
    quantity: 2,
    value: { amount: 123.45, currency: 'eur' },
    weight: { value: 11, unit: 'ounce' },
    harmonized_tariff_code: '6109-10',
    country_of_origin: 'PT',
    unit_of_measure: 'each',
    sku: 'manual-shirt-2026',
    sku_description: 'Manual SKU description',
    mid_code: 'PTMANUAL123',
    product_url: 'https://mons.shop/manual-shirt',
    vat_rate: 0.2,
    dangerous_goods: [{ id_number: 'UN1234', quantity: 1 }],
    manufacturer_product_id_type: 'gtin',
    manufacturer_product_id: '012345678905',
    manufacturer_ns_product_id: 'MANUAL-2026',
    cpsc_certificates: [{ certifier_id: 'CERT-12345', certificate_version_id: 'v1.0' }],
  }];
  assert.deepEqual(shipStationPackageProducts({ products }), products);
  const nullableProductFields = shipStationPackageProducts({
    products: [{ ...products[0], dangerous_goods: null, cpsc_certificates: null }],
  });
  assert.ok(nullableProductFields);
  assert.equal(nullableProductFields[0].dangerous_goods, undefined);
  assert.equal(nullableProductFields[0].cpsc_certificates, undefined);
  for (const malformed of [
    [],
    [{ ...products[0], quantity: 0 }],
    [{ ...products[0], harmonized_tariff_code: '' }],
    [{ ...products[0], harmonized_tariff_code: 'invalid' }],
    [{ ...products[0], harmonized_tariff_code: '6109..10' }],
    [{ ...products[0], country_of_origin: 'Portugal' }],
    [{ ...products[0], sku: '' }],
    [{ ...products[0], sku: 'x'.repeat(21) }],
    [{ ...products[0], dangerous_goods: { id_number: 'UN1234' } }],
    [{ ...products[0], value: { amount: 0, currency: 'eur' } }],
  ]) {
    assert.equal(shipStationPackageProducts({ products: malformed }), null);
  }
  assert.equal(shipStationCustomsValue({ contents: 'merchandise' }), null);
  assert.equal(shipStationCustomsValue({ contents: 'other', non_delivery: 'return_to_sender' }), null);
  assert.equal(shipStationCustomsValue({
    contents: 'merchandise',
    non_delivery: 'return_to_sender',
    terms_of_trade_code: 'invalid',
  }), null);
  assert.deepEqual(shipStationCustomsValue({
    contents: 'MERCHANDISE',
    non_delivery: 'RETURN_TO_SENDER',
    terms_of_trade_code: 'DAP',
    buyer_shipping_amount_paid: { amount: 12.34, currency: 'usd' },
    duties_paid: { amount: 3.21, currency: 'usd' },
  }), {
    contents: 'merchandise',
    non_delivery: 'return_to_sender',
    terms_of_trade_code: 'dap',
  });
});

test('shared ShipStation shipment creation and external-id adoption are bounded and runtime-neutral', async () => {
  assert.equal(shipStationExternalId('card_nft_2', 7), 'mons-card_nft_2-7');
  const requests: Array<{ method: string; path: string; body?: unknown }> = [];
  const input = {
    external_shipment_id: 'mons-card_nft_2-7',
    shipment_number: '7',
    ship_to: {
      name: 'Ivan',
      address_line1: '100 Main St',
      city_locality: 'Istanbul',
      state_province: '',
      postal_code: '34000',
      country_code: 'TR',
      address_residential_indicator: 'yes' as const,
    },
    ship_from: {
      name: 'mons.shop',
      address_line1: '1061 10th Street',
      city_locality: 'West Pittsburg',
      state_province: 'PA',
      postal_code: '16160',
      country_code: 'US',
      address_residential_indicator: 'no' as const,
    },
    packages: [{
      weight: { value: 4, unit: 'ounce' as const },
      dimensions: { length: 12, width: 9, height: 2, unit: 'inch' as const },
    }],
  };
  const created = await createShipStationShipment('api-key', input, {
    fetch: async (request, init) => {
      const url = new URL(String(request));
      requests.push({
        method: init?.method || 'GET',
        path: url.pathname,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      return Response.json({ shipments: [{
        shipment_id: 'shipment-1',
        external_shipment_id: input.external_shipment_id,
        shipment_number: input.shipment_number,
        packages: input.packages,
      }] });
    },
  });
  assert.equal(created.shipment_id, 'shipment-1');
  assert.deepEqual(requests, [{
    method: 'POST',
    path: '/v2/shipments',
    body: {
      shipments: [{ ...input, create_sales_order: true, shipment_status: 'pending' }],
    },
  }]);

  const adopted = await getShipStationShipmentByExternalId('api-key', input.external_shipment_id, {
    fetch: async () => Response.json({ shipment: {
      shipment_id: 'shipment-1',
      external_shipment_id: input.external_shipment_id,
      shipment_status: 'pending',
    } }),
  });
  assert.equal(adopted?.shipment_id, 'shipment-1');
  assert.equal(await getShipStationShipmentByExternalId('api-key', input.external_shipment_id, {
    fetch: async () => Response.json({}, { status: 404 }),
  }), null);
  assert.equal(await getShipStationShipmentByExternalId('api-key', input.external_shipment_id, {
    fetch: async () => Response.json({ shipment_id: 'shipment-1', shipment_status: 'cancelled' }),
  }), null);
});

test('shared ShipStation shipment creation sanitizes provider failures and rejects malformed success', async () => {
  const input = {
    external_shipment_id: 'mons-card_nft_2-7',
    shipment_number: '7',
    ship_to: {
      name: 'Ivan',
      address_line1: '100 Main St',
      city_locality: 'Istanbul',
      state_province: '',
      postal_code: '34000',
      country_code: 'TR',
      address_residential_indicator: 'yes' as const,
    },
    ship_from: {
      name: 'mons.shop',
      address_line1: '1061 10th Street',
      city_locality: 'West Pittsburg',
      state_province: 'PA',
      postal_code: '16160',
      country_code: 'US',
      address_residential_indicator: 'no' as const,
    },
    packages: [{
      weight: { value: 4, unit: 'ounce' as const },
      dimensions: { length: 12, width: 9, height: 2, unit: 'inch' as const },
    }],
  };
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        has_errors: true,
        shipments: [{ errors: [{ error_code: 'invalid_address', message: '100 Main St' }] }],
      }),
    }),
    (error) => error instanceof ShipStationAddressCorrectionProviderError &&
      error.code === 'failed-precondition' &&
      assert.deepEqual(error.fields, ALL_EDITABLE_ADDRESS_FIELDS) === undefined &&
      error.message.includes('invalid_address') &&
      !error.message.includes('100 Main St'),
  );
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        errors: [{ error_code: 'unspecified', field_name: 'shipment.ship_to.state_province' }],
      }, { status: 500 }),
    }),
    (error) => error instanceof ShipStationAddressCorrectionProviderError &&
      error.code === 'failed-precondition' &&
      assert.deepEqual(error.fields, ['state_province']) === undefined,
  );
  for (const status of [401, 403, 429]) {
    await assert.rejects(
      createShipStationShipment('api-key', input, {
        fetch: async () => Response.json({
          errors: [{ error_code: 'unspecified', field_name: 'state_province' }],
        }, { status }),
      }),
      (error) => error instanceof ShipStationRatesProviderError &&
        !(error instanceof ShipStationAddressCorrectionProviderError),
    );
  }
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        has_errors: true,
        errors: [{ error_code: 'unspecified', field_name: 'shipment.ship_to.city_locality' }],
        shipments: [{}],
      }),
    }),
    (error) => error instanceof ShipStationAddressCorrectionProviderError &&
      assert.deepEqual(error.fields, ['city_locality']) === undefined,
  );
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        errors: [{
          error_code: 'unspecified',
          field_name: 'shipment.ship_to.state_province',
          field_value: 'Private subdivision',
          message: 'Ivan at 100 Main St',
        }],
      }, { status: 400 }),
    }),
    (error) => error instanceof ShipStationAddressCorrectionProviderError &&
      error.code === 'failed-precondition' &&
      assert.deepEqual(error.fields, ['state_province']) === undefined &&
      !error.message.includes('Private subdivision') &&
      !error.message.includes('100 Main St'),
  );
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        has_errors: true,
        shipments: [{ errors: [{ error_code: 'invalid address at 100 Main St' }] }],
      }),
    }),
    (error) => error instanceof ShipStationRatesProviderError &&
      error.code === 'failed-precondition' &&
      !error.message.includes('100 Main St'),
  );
  await assert.rejects(
    createShipStationShipment('api-key', input, { fetch: async () => Response.json({ shipments: [{}] }) }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
  );
  for (const identity of [
    { external_shipment_id: 'mons-card_nft_2-8', shipment_number: '7' },
    { external_shipment_id: 'mons-card_nft_2-7', shipment_number: '8' },
  ]) {
    await assert.rejects(
      createShipStationShipment('api-key', input, {
        fetch: async () => Response.json({ shipments: [{ shipment_id: 'shipment-1', ...identity }] }),
      }),
      (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
    );
  }
  await assert.rejects(
    getShipStationShipmentByExternalId('api-key', input.external_shipment_id, {
      fetch: async () => Response.json({
        shipment_id: 'shipment-1',
        external_shipment_id: 'mons-card_nft_2-8',
      }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
  );
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        errors: [{ error_code: 'unspecified', field_name: 'state_province' }],
      }, { status: 408 }),
    }),
    (error) => error instanceof ShipStationRatesProviderError &&
      !(error instanceof ShipStationAddressCorrectionProviderError) &&
      error.code === 'deadline-exceeded',
  );
  await assert.rejects(
    createShipStationShipment('api-key', input, {
      fetch: async () => Response.json({
        errors: [{ error_code: 'unspecified', field_name: 'state_province' }],
      }, { status: 504 }),
    }),
    (error) => error instanceof ShipStationRatesProviderError &&
      !(error instanceof ShipStationAddressCorrectionProviderError) &&
      error.code === 'unavailable',
  );
  await assert.rejects(
    getShipStationShipmentByExternalId('api-key', input.external_shipment_id, {
      fetch: async () => new Response('{}', { headers: { 'Content-Length': String(513 * 1024) } }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
  );
});

test('shared ShipStation shipment errors include only safe field names', async () => {
  await assert.rejects(
    updateShipStationShipment('api-key', 'shipment-1', {}, {
      fetch: async () => Response.json({
        errors: [
          {
            error_code: 'field_value_required',
            field_name: 'ship_to',
            message: 'Recipient at 100 Private Street is missing',
          },
          {
            error_code: 'invalid_field_value',
            field_name: 'packages[0].weight.value',
            message: 'Private package data',
          },
          {
            error_code: 'field_value_required',
            field_name: 'ship_to (100 Private Street)',
            message: 'Private address data',
          },
        ],
      }, { status: 400 }),
    }),
    (error) => error instanceof ShipStationRatesProviderError &&
      error.code === 'failed-precondition' &&
      error.message.includes('code: field_value_required, field: ship_to') &&
      error.message.includes('code: invalid_field_value, field: packages[0].weight.value') &&
      !error.message.includes('Private'),
  );
});

test('shared ShipStation parsing never coerces provider numbers', async () => {
  assert.equal(shipStationPackageInputFromShipmentPackage({
    weight: { value: '4', unit: 'ounce' },
    dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
  }), null);
  assert.equal(shipStationPackageInputFromShipmentPackage({
    weight: { value: 4, unit: 'ounce' },
    dimensions: { length: true, width: 9, height: 2, unit: 'inch' },
  }), null);
  let calls = 0;
  const response = await requestShipStationShipmentRates('api-key', 'shipment-1', {
    fetch: async () => {
      calls += 1;
      if (calls === 1) return Response.json({ carriers: [{ carrier_id: 'carrier-1', carrier_code: 'stamps_com' }] });
      return Response.json({
        shipment_id: 'shipment-1',
        rate_request_id: 'request-1',
        status: 'completed',
        rates: [{
          rate_id: 'rate-1',
          carrier_code: 'stamps_com',
          shipment_id: 'shipment-1',
          validation_status: 'valid',
          shipping_amount: { currency: 'usd', amount: '10' },
          insurance_amount: { currency: 'usd', amount: 0 },
          confirmation_amount: { currency: 'usd', amount: 0 },
          other_amount: { currency: 'usd', amount: 0 },
        }],
      });
    },
  });
  assert.equal(response.rates.length, 0);
  assert.equal(response.invalidRates.length, 1);
  assert.equal(response.invalidRates[0].responseIssue, true);
});

test('shared ShipStation package parsing preserves provider measurements beyond UI limits', () => {
  assert.deepEqual(shipStationPackageInputFromShipmentPackage({
    weight: { value: 101, unit: 'pound' },
    dimensions: { length: 12, width: 9, height: 2, unit: 'inch' },
  }), { length: 12, width: 9, height: 2, weight: 1616 });
});

test('shared ShipStation rate requests preserve rate-limit, timeout, and size errors', async () => {
  await assert.rejects(
    requestShipStationShipmentRates('api-key', 'shipment-1', {
      fetch: async () => Response.json({}, { status: 408 }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'failed-precondition',
  );
  await assert.rejects(
    requestShipStationShipmentRates('api-key', 'shipment-1', {
      fetch: async () => Response.json({ errors: [] }, { status: 429 }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'resource-exhausted',
  );
  await assert.rejects(
    requestShipStationShipmentRates('api-key', 'shipment-1', {
      timeoutMs: 5,
      fetch: async (_input, init) => new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(init?.signal?.reason);
        init?.signal?.addEventListener('abort', abort, { once: true });
      }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'deadline-exceeded',
  );
  await assert.rejects(
    requestShipStationShipmentRates('api-key', 'shipment-1', {
      fetch: async () => new Response('{}', { headers: { 'Content-Length': String(513 * 1024) } }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
  );
});

test('shared ShipStation polling treats a missing pending request as still working', async () => {
  const response = await getShipStationShipmentRates(
    'api-key',
    'shipment-1',
    { requestId: 'request-new', createdAt: '2026-08-19T00:00:00Z' },
    {
      fetch: async () => Response.json([{
        shipment_id: 'shipment-1',
        rate_request_id: 'request-old',
        status: 'completed',
        rates: [],
      }]),
    },
  );
  assert.deepEqual(response, {
    shipmentId: 'shipment-1',
    status: 'working',
    rates: [],
    invalidRates: [],
    rateRequestId: 'request-new',
    createdAt: '2026-08-19T00:00:00Z',
  });
});

test('shared ShipStation polling ignores malformed history before the requested response', async () => {
  const response = await getShipStationShipmentRates(
    'api-key',
    'shipment-1',
    { requestId: 'request-new' },
    {
      fetch: async () => Response.json([
        null,
        { shipment_id: 'shipment-old', status: 'mystery', rates: {} },
        { rate_response: [] },
        {
          shipment_id: 'shipment-1',
          rate_request_id: 'request-new',
          status: 'completed',
          rates: [],
        },
      ]),
    },
  );
  assert.equal(response.rateRequestId, 'request-new');
  assert.equal(response.status, 'completed');
});

test('shared ShipStation rates client injects fetch and bounds provider responses', async () => {
  let requestedUrl = '';
  const shipment = await getShipStationShipmentById('api-key', 'shipment-1', {
    fetch: async (input, init) => {
      requestedUrl = String(input);
      assert.equal(new Headers(init?.headers).get('API-Key'), 'api-key');
      assert.equal(init?.redirect, 'manual');
      return Response.json({ shipment_id: 'shipment-1', ship_to: SHIP_TO, packages: [] });
    },
  });
  assert.equal(requestedUrl, 'https://api.shipstation.com/v2/shipments/shipment-1');
  assert.equal(shipment.shipment_id, 'shipment-1');
  await assert.rejects(
    getShipStationShipmentById('api-key', 'shipment-1', {
      fetch: async () => new Response('{}', { headers: { 'Content-Length': String(513 * 1024) } }),
    }),
    (error) => error instanceof ShipStationRatesProviderError && error.code === 'unavailable',
  );
});

test('shared ShipStation rate shopping requests each eligible USPS or DHL account once', async () => {
  const carrierCodes = [
    'usps',
    'usps_walleted',
    'stamps_com',
    'endicia',
    'dhl_express',
    'dhl_express_uk',
    'dhl_ecommerce',
    'dhl_global_mail',
    'deutsche_post_dhl',
    '  StAmPs_CoM  ',
    ' DHL_Express ',
  ];
  const carrierIds = carrierCodes.map((_, index) => `active-${index}`);
  const requests: Array<{ path: string; body?: unknown }> = [];
  const response = await requestShipStationShipmentRates('api-key', 'shipment-1', {
    fetch: async (input, init) => {
      const url = new URL(String(input));
      requests.push({
        path: `${url.pathname}${url.search}`,
        ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}),
      });
      if (url.pathname === '/v2/carriers') {
        return Response.json({
          carriers: [
            ...carrierCodes.map((carrier_code, index) => ({
              carrier_id: carrierIds[index], carrier_code, send_rates: true,
            })),
            { carrier_id: carrierIds[0], carrier_code: 'usps' },
            { carrier_id: 'disabled', carrier_code: 'stamps_com', disabled_by_billing_plan: true },
            { carrier_id: 'no-rates', carrier_code: 'dhl_express', send_rates: false },
            { carrier_id: 'pending', carrier_code: 'endicia', connection_status: 'pending_approval' },
            { carrier_code: 'usps' },
            { carrier_id: 'ups', carrier_code: 'ups', friendly_name: 'USPS' },
            { carrier_id: 'fedex', carrier_code: 'fedex', nickname: 'DHL' },
            { carrier_id: 'unknown', carrier_code: 'other' },
            { carrier_id: 'missing', friendly_name: 'USPS' },
          ],
        });
      }
      return Response.json(rateResponse(carrierCodes.map((code, index) => ({
        ...rateQuote(`rate-${index}`, code, index + 10), carrier_id: carrierIds[index],
      }))));
    },
  });
  assert.deepEqual(response.rates.map((rate) => rate.carrierId), carrierIds);
  assert.deepEqual(requests, [
    { path: '/v2/carriers?page_size=50&include_extended_details=false' },
    {
      path: '/v2/rates',
      body: { shipment_id: 'shipment-1', rate_options: { carrier_ids: carrierIds } },
    },
  ]);
});

test('shared ShipStation rate shopping stops before requesting rates without eligible USPS or DHL accounts', async () => {
  const requests: string[] = [];
  await assert.rejects(requestShipStationShipmentRates('api-key', 'shipment-1', {
    fetch: async (input) => {
      const path = new URL(String(input)).pathname;
      requests.push(path);
      assert.equal(path, '/v2/carriers');
      return Response.json({ carriers: [
        { carrier_id: 'ups', carrier_code: 'ups', friendly_name: 'USPS' },
        { carrier_id: 'missing', nickname: 'DHL' },
        { carrier_id: 'disabled', carrier_code: 'stamps_com', disabled_by_billing_plan: true },
        { carrier_id: 'no-rates', carrier_code: 'dhl_express', send_rates: false },
        { carrier_id: 'pending', carrier_code: 'usps', connection_status: 'pending_approval' },
      ] });
    },
  }), (error) => error instanceof ShipStationRatesProviderError &&
    error.code === 'failed-precondition' &&
    error.message === 'No connected USPS or DHL carriers are available for rate shopping.');
  assert.deepEqual(requests, ['/v2/carriers']);
});

test('shared ShipStation initial and polled rates exclude other carriers while keeping allowed services and generic errors', async () => {
  const payload = {
    ...rateResponse([
      { ...rateQuote('ups', 'ups', 1), carrier_friendly_name: 'USPS' },
      { ...rateQuote('missing', undefined, 2), carrier_friendly_name: 'DHL' },
      rateQuote('fedex', 'fedex', 3),
      rateQuote('unknown', 'other', 4),
      { ...rateQuote('globalpost', 'stamps_com', 5), service_code: 'globalpost_economy', service_type: 'GlobalPost Economy' },
      rateQuote('dhl', 'dhl_express', 8),
      rateQuote('usps', 'usps', 6),
    ]),
    invalid_rates: [
      { ...rateQuote('bad-ups', 'ups'), error_messages: ['Invalid postal code'] },
      { ...rateQuote('bad-usps', 'stamps_com'), error_messages: ['Invalid postal code'] },
      { ...rateQuote('bad-missing', undefined), error_messages: ['Invalid postal code'] },
    ],
    errors: [
      { carrier_id: 'fedex', carrier_code: 'fedex', error_code: 'carrier_error', error_source: 'carrier' },
      { carrier_id: 'unknown-account', error_code: 'carrier_error', error_source: 'carrier' },
      { carrier_id: 'dhl', carrier_code: 'dhl_express', error_code: 'carrier_error', error_source: 'carrier' },
      { error_code: 'rate_limit', error_source: 'shipstation' },
    ],
  };
  const initial = await requestShipStationShipmentRates('api-key', 'shipment-1', {
    fetch: async (input) => new URL(String(input)).pathname === '/v2/carriers'
      ? Response.json({ carriers: [{ carrier_id: 'active', carrier_code: 'stamps_com' }] })
      : Response.json(payload),
  });
  const polled = await getShipStationShipmentRates('api-key', 'shipment-1', { requestId: 'request-1' }, {
    fetch: async () => Response.json([payload]),
  });
  for (const response of [initial, polled]) {
    assert.deepEqual(response.rates.map((rate) => rate.rateId), ['globalpost', 'usps', 'dhl']);
    assert.equal(response.rates[0].serviceName, 'GlobalPost Economy');
    assert.deepEqual(response.invalidRates.map((rate) => rate.carrierCode), ['dhl_express', '', 'stamps_com']);
    assert.equal(response.invalidRates.find((rate) => !rate.carrierCode)?.responseIssue, true);
    assert.match(response.invalidRates.find((rate) => !rate.carrierCode)?.errorMessages.join(' ') ?? '', /rate_limit/);
  }
});

test('shared ShipStation excluded and unidentified quotes produce the USPS and DHL empty state', async () => {
  const response = await getShipStationShipmentRates('api-key', 'shipment-1', { requestId: 'request-1' }, {
    fetch: async () => Response.json(rateResponse([
      rateQuote('ups', 'ups'),
      rateQuote('fedex', 'fedex'),
      rateQuote('missing', undefined),
      rateQuote('unknown', 'other'),
      rateQuote('usps-lookalike', 'usps_other'),
      rateQuote('dhl-lookalike', 'dhlfake'),
    ])),
  });
  assert.deepEqual(response.rates, []);
  assert.equal(response.invalidRates.length, 1);
  assert.deepEqual(response.invalidRates[0].errorMessages, ['No USPS or DHL rates are available for this shipment.']);
});

function lookupSelectedRate(payload: unknown) {
  return getShipStationRateById('api-key', 'selected', 'shipment-1', {
    fetch: async () => Response.json(payload),
  });
}

test('initial and polled rates omit quotes that fail the selected-rate checks', async () => {
  const valid = {
    ...rateQuote('valid', 'stamps_com'), tax_amount: { amount: 1 }, total_amount: { currency: 'USD', amount: 11 },
    has_errors: false, errors: [], error_messages: null,
  };
  const invalid = [
    { total_amount: { amount: 14, currency: 'usd' } },
    { total_amount: { amount: 10, currency: 'eur' } },
    { insurance_amount: { amount: 0, currency: 'US' } },
    { errors: [{ error_code: 'rate_expired', message: 'Private address' }] },
    { errors: { error_code: 'rate_expired' } },
    { errors: [null] },
    { has_errors: true },
    { has_errors: 'true' },
    { rate: { has_errors: 1 } },
    { rate: { validation_status: null } },
    { rate: [{ errors: [{ error_code: 'invalid_status' }] }] },
    { error_messages: [{}] },
    { rate: { service_code: 'different' } },
    { rate: { errors: [{ error_code: 'invalid_status' }] } },
    { tax_amount: { currency: 'usd', amount: 1 }, rate: { ...rateQuote('selected', 'stamps_com'), carrier_id: undefined } },
  ].map((fields, index) => ({ ...rateQuote('selected', 'stamps_com'), carrier_id: `bad-${index}`, ...fields }));
  for (const row of invalid) await assert.rejects(lookupSelectedRate(row), ShipStationRatesProviderError);
  const payload = { ...rateResponse([valid, ...invalid]), errors: [{ error_code: 'rate_limit' }] };
  const initial = await requestShipStationShipmentRates('api-key', 'shipment-1', {
    fetch: async input => new URL(String(input)).pathname === '/v2/carriers'
      ? Response.json({ carriers: [{ carrier_id: valid.carrier_id, carrier_code: valid.carrier_code }] })
      : Response.json(payload),
  });
  const polled = await getShipStationShipmentRates('api-key', 'shipment-1', { requestId: 'request-1' }, {
    fetch: async () => Response.json([payload]),
  });
  for (const response of [initial, polled]) {
    assert.deepEqual(response.rates.map(rate => [rate.rateId, rate.totalAmount.amount]), [['valid', 11]]);
    assert.deepEqual(response.invalidRates.map(rate => rate.carrierId), ['', ...invalid.map(rate => rate.carrier_id)]);
    assert.doesNotMatch(JSON.stringify(response.invalidRates), /Private address/);
  }
});

test('selected rates reject contradictory wrappers and malformed error lists before accepting a quote', async () => {
  const rate = rateQuote('selected', 'stamps_com');
  for (const payload of [
    { shipment_id: 'other', rate },
    { shipment_id: 'other', rate: { ...rate, shipment_id: undefined } },
    { rate_id: 'other', rate },
    { ...rate, rate: rateQuote('selected', 'stamps_com', 12) },
    { ship_date: '2026-08-17', rate: { ...rate, ship_date: '2026-08-18' } },
    { ...rate, errors: { error_code: 'invalid_status' } },
    { rate: { ...rate, errors: 'invalid_status' } },
    { rate, error_messages: 'invalid rate' },
    { ...rate, rate: { error_messages: 'invalid rate' } },
  ]) await assert.rejects(lookupSelectedRate(payload), ShipStationRatesProviderError);
  for (const payload of [rate, { rate }, { ...rate, rate: { errors: [] } }, { shipment_id: rate.shipment_id, rate, errors: null }]) {
    assert.equal((await lookupSelectedRate(payload)).rateId, rate.rate_id);
  }
  assert.equal((await lookupSelectedRate({ rate, ship_date: '2026-08-18' })).shipDate, '2026-08-18');
});

for (const location of ['nested', 'top-level']) {
  const quote = rateQuote('selected', 'stamps_com');
  const wrap = (other: object) => location === 'nested' ? { ...other, rate: quote } : { ...quote, rate: other };

  test(`a ${location} quote rejects conflicting account, service and charge details`, async () => {
    const one = { currency: 'usd', amount: 1 };
    const reducedShipping = { currency: 'usd', amount: 9 };
    const conflicts = [
      { carrier_id: 'another-account' }, { carrier_code: 'dhl_express' }, { service_code: 'other' },
      { other_amount: { currency: 'eur', amount: 0 } }, { total_amount: one },
    ];
    const surcharges = [{ insurance_amount: one }, { confirmation_amount: one }, { other_amount: one }, { tax_amount: one }];
    for (const conflict of [
      ...conflicts, ...surcharges, { shipping_amount: reducedShipping },
      ...conflicts.map(fields => ({ ...quote, ...fields })),
      ...surcharges.map(charge => ({ ...quote, shipping_amount: reducedShipping, ...charge })),
    ]) {
      await assert.rejects(lookupSelectedRate(wrap(conflict)), error =>
        error instanceof ShipStationRatesProviderError && error.diagnostics?.invalidRate === true, JSON.stringify(conflict));
    }
  });

  test(`a ${location} quote rejects malformed account, service, ship date and tracking fields`, async () => {
    for (const fields of [
      { carrier_id: 42 }, { service_code: ['service-1'] }, { trackable: 'false' }, { validation_status: null }, { ship_date: 20280229 },
      { ship_date: 'not-a-date' }, { ship_date: '2028-02-29junk' }, { ship_date: '2028-02-29T27:00:00Z' },
      { ship_date: '2027-02-29' }, { ship_date: '2028-04-31' },
    ]) {
      for (const other of [fields, { ...quote, ...fields }]) {
        await assert.rejects(lookupSelectedRate(wrap(other)), error =>
          error instanceof ShipStationRatesProviderError && error.diagnostics?.invalidRate === true, JSON.stringify(other));
      }
    }
  });

  test(`a ${location} quote preserves valid ship dates and timestamps`, async () => {
    for (const ship_date of [
      '2028-02-29', '2028-02-29T00:00:00Z', '2028-02-29T12:30:59.1234567Z', '2028-02-29T23:30:00-05:00',
    ]) {
      for (const other of [{ ship_date }, { ...quote, ship_date }]) {
        assert.equal((await lookupSelectedRate(wrap(other))).shipDate, ship_date);
      }
    }
  });

  test(`a ${location} quote accepts matching partial details`, async () => {
    const { carrier_id, carrier_code, service_code, other_amount, shipping_amount } = quote;
    const expected = await lookupSelectedRate(quote);
    for (const partial of [
      { carrier_id, carrier_code, service_code, other_amount }, { shipping_amount }, { total_amount: expected.totalAmount },
    ]) {
      assert.deepEqual(await lookupSelectedRate(wrap(partial)), expected);
    }
  });

  test(`a ${location} quote preserves trackable false from the other layer`, async () => {
    for (const other of [{ trackable: false }, { ...quote, trackable: false }]) {
      assert.equal((await lookupSelectedRate(wrap(other))).trackable, false);
    }
  });
}

test('shared ShipStation selected-rate lookup rejects excluded carriers and accepts USPS GlobalPost', async () => {
  for (const carrierCode of ['ups', 'fedex', 'other', undefined]) {
    await assert.rejects(getShipStationRateById('api-key', 'selected', 'shipment-1', {
      fetch: async () => Response.json({ ...rateQuote('selected', carrierCode), carrier_friendly_name: 'USPS' }),
    }), (error) => error instanceof ShipStationRatesProviderError && error.code === 'failed-precondition');
  }
  const response = await getShipStationRateById('api-key', 'selected', 'shipment-1', {
    fetch: async () => Response.json({
      ...rateQuote('selected', 'stamps_com'), service_code: 'globalpost_economy', service_type: 'GlobalPost Economy',
    }),
  });
  assert.equal(response.rateId, 'selected');
  assert.equal(response.serviceName, 'GlobalPost Economy');
});
