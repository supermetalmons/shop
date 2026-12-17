import assert from 'node:assert/strict';
import test from 'node:test';
import type { FulfillmentOrder } from '../../../../shared/contracts.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID, dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES } from '../../../../shared/fulfillmentAccess.ts';
import type { CommerceDocumentData } from '../src/commerceRepository.ts';
import { handleProfileWriteRequest } from '../src/profileWrites.ts';
import { FULFILLMENT_ORDERS_PATH, handleStaffReadRequest } from '../src/staffReads.ts';
import { d1StaffDependencies, tokenRequest } from './readTestFixtures.ts';
import {
  ADMIN, OWNER, OTHER, FULFILLMENT_ORDER_ADDRESS_PATH, FULFILLMENT_ORDER_STATUS_PATH,
  FULFILLMENT_SHIPSTATION_RATES_PATH, FULFILLMENT_SHIPSTATION_SHIPMENT_PATH,
  SHIPSTATION_RATE, d1Dependencies, encryptedAddress, orderFixture, request,
} from './profileWriteTestSupport.ts';

const cardIds = [2, 351, 777];
const customer = 'anon:123e4567-e89b-42d3-a456-426614174000';
const parcel = {length: 10, width: 8, height: 3, weight: 8};
const customs = {contents: 'merchandise', non_delivery: 'return_to_sender', terms_of_trade_code: 'dap'};
const product = {
  description: 'Printed collectible art card', quantity: cardIds.length,
  value: {amount: 199, currency: 'usd'}, weight: {value: 0.2, unit: 'ounce'},
  harmonized_tariff_code: '4911.99', country_of_origin: 'US', sku: 'dmx-card',
};

function fields(countryCode: 'US' | 'CA', chainId: 1 | 11155111 = 1): CommerceDocumentData {
  return {
    owner: customer, ownerKind: 'anonymous', authSubject: customer,
    source: 'stripe_offchain', fulfillmentMode: 'dmx_physical', fulfillmentStatus: 'Preparing',
    dmx: {chainId, collectionAddress: dmxStripeNetwork(chainId).collectionAddress, controllerAddress: `0x${'22'.repeat(20)}`,
      orderId: `0x${'33'.repeat(32)}`, transactionHash: `0x${'44'.repeat(32)}`, blockHash: `0x${'55'.repeat(32)}`,
      blockNumber: 99, cardIds},
    items: cardIds.map(refId => ({kind: 'dude', refId})),
    addressSnapshot: {countryCode, email: 'collector@example.com',
      encrypted: encryptedAddress(countryCode === 'CA'
        ? 'Ada Example\n100 King Street\nToronto, ON M5V 1A1\nCanada'
        : 'Ada Example\n100 Main Street\nNew York, NY 10001\nUnited States')},
  };
}

test('all four shippers can update mainnet DMX orders and read the full delivery address', async t => {
  const dropId = DMX_MAINNET_STRIPE_DROP_ID;
  const full = 'Ada Example\n101 Main Street\nNew York, NY 10001\nUnited States';
  const noProvider = async () => assert.fail('Unexpected provider call');
  for (const wallet of [...MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES, OWNER]) {
    const fixture = orderFixture(t, {...fields('US'), fulfillmentStatus: ''}, dropId);
    const verifyIdentity = async () => ({kind: 'staff-wallet' as const, wallet});
    const dependencies = d1Dependencies(noProvider, {verifyIdentity});
    for (const [path, update] of [
      [FULFILLMENT_ORDER_ADDRESS_PATH, {full}],
      [FULFILLMENT_ORDER_STATUS_PATH, {status: 'Preparing'}],
    ] as const) {
      const result = await handleProfileWriteRequest(request(path, {dropId, deliveryId: 7, ...update}),
        fixture.env, path, {}, dependencies);
      assert.equal(result.response.status, 200, `${wallet}: ${path}`);
    }
    assert.equal(fixture.read().fulfillmentAddressUpdatedBy, wallet);
    assert.equal(fixture.read().fulfillmentUpdatedBy, wallet);
    const result = await handleStaffReadRequest(tokenRequest(FULFILLMENT_ORDERS_PATH, {dropId}),
      fixture.env, FULFILLMENT_ORDERS_PATH, {}, d1StaffDependencies(noProvider, {verifyIdentity}));
    assert.equal(result.response.status, 200, wallet);
    const {orders} = await result.response.json() as {orders: FulfillmentOrder[]};
    assert.equal(orders.length, 1);
    assert.equal(orders[0].fulfillmentStatus, 'Preparing');
    assert.equal(orders[0].address.full, full);
    assert.equal(orders[0].address.email, 'collector@example.com');
  }
});

for (const [countryCode, recordedValue, wallet] of [
  ['CA', null, OWNER],
  ['CA', 200, ADMIN],
  ['US', null, MAINNET_ADMIN_SHIPPER_WALLET_ADDRESSES[0]],
] as const) {
  test(`mainnet DMX ${countryCode} shipment creation and rates use ${recordedValue === null ? 'current defaults' : 'the recorded declaration'}`, async t => {
    const fixture = orderFixture(t, fields(countryCode), DMX_MAINNET_STRIPE_DROP_ID);
    const calls: Array<{method: string; path: string; body?: Record<string, unknown>}> = [];
    let shipment: Record<string, unknown> | undefined;
    const providerFetch: typeof fetch = async (input, init) => {
      const url = new URL(String(input));
      assert.equal(url.hostname, 'api.shipstation.com');
      assert.equal(new Headers(init?.headers).get('api-key'), 'shipstation-api-key');
      const method = init?.method ?? 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      calls.push({method, path: url.pathname, ...(body ? {body} : {})});
      if (url.pathname === `/v2/shipments/external_shipment_id/mons-${DMX_MAINNET_STRIPE_DROP_ID}-7`) {
        return Response.json({}, {status: 404});
      }
      if (url.pathname === '/v2/shipments' && method === 'POST') {
        const shipments = body?.shipments as Array<Record<string, unknown>>;
        assert.equal(shipments.length, 1);
        shipment = {...shipments[0], shipment_id: 'shipment-1'};
        return Response.json({shipments: [shipment]});
      }
      if (url.pathname === '/v2/labels') return Response.json({labels: []});
      if (url.pathname === '/v2/shipments/shipment-1' && method === 'GET') return Response.json(shipment);
      if (url.pathname === '/v2/shipments/shipment-1' && method === 'PUT') {
        shipment = {...shipment, ...body};
        return Response.json(shipment);
      }
      if (url.pathname === '/v2/carriers') return Response.json({carriers: [
        {carrier_id: 'carrier-1', carrier_code: 'stamps_com', send_rates: true},
      ]});
      if (url.pathname === '/v2/rates' && method === 'POST') return Response.json({
        shipment_id: 'shipment-1', rate_request_id: 'request-1', status: 'completed',
        rates: [SHIPSTATION_RATE], invalid_rates: [], errors: [],
      });
      assert.fail(`Unexpected mock provider request: ${method} ${url.pathname}`);
    };
    const dependencies = d1Dependencies(providerFetch, {
      verifyIdentity: async () => ({kind: 'staff-wallet', wallet}),
    });
    const created = await handleProfileWriteRequest(request(FULFILLMENT_SHIPSTATION_SHIPMENT_PATH, {
      dropId: DMX_MAINNET_STRIPE_DROP_ID, deliveryId: 7, package: parcel,
    }), fixture.env, FULFILLMENT_SHIPSTATION_SHIPMENT_PATH, {}, dependencies);
    assert.equal(created.response.status, 200, JSON.stringify(await created.response.clone().json()));
    assert.equal((await created.response.json() as {shipmentId: string}).shipmentId, 'shipment-1');
    assert.equal(fixture.station().shipmentId, 'shipment-1');
    assert.equal(fixture.read().owner, customer);
    const createdShipment = (calls.find(call => call.method === 'POST' && call.path === '/v2/shipments')!.body!.shipments as Array<Record<string, unknown>>)[0];
    const createdPackage = (createdShipment.packages as Array<Record<string, unknown>>)[0];
    assert.equal(createdShipment.external_shipment_id, `mons-${DMX_MAINNET_STRIPE_DROP_ID}-7`);
    assert.equal((createdShipment.ship_to as Record<string, unknown>).country_code, countryCode);
    if (countryCode === 'CA') {
      assert.deepEqual(createdShipment.customs, customs);
      assert.equal(createdPackage.content_description, 'Printed collectible art card');
      assert.deepEqual(createdPackage.products, [product]);
      delete shipment!.customs;
      shipment!.packages = [{weight: createdPackage.weight, dimensions: createdPackage.dimensions,
        ...(recordedValue !== null && {products: [{...product, value: {amount: recordedValue, currency: 'usd'}}]})}];
    } else {
      assert.equal(Object.hasOwn(createdShipment, 'customs'), false);
      assert.equal(Object.hasOwn(createdPackage, 'products'), false);
    }

    const rates = await handleProfileWriteRequest(request(FULFILLMENT_SHIPSTATION_RATES_PATH, {
      dropId: DMX_MAINNET_STRIPE_DROP_ID, deliveryId: 7,
    }), fixture.env, FULFILLMENT_SHIPSTATION_RATES_PATH, {}, dependencies);
    assert.equal(rates.response.status, 200, JSON.stringify(await rates.response.clone().json()));
    const rateResult = await rates.response.json() as {rates: Array<{rateId: string; totalAmount: unknown}>};
    assert.equal(rateResult.rates[0].rateId, 'rate-1');
    assert.deepEqual(rateResult.rates[0].totalAmount, {amount: 10, currency: 'usd'});
    const updated = calls.find(call => call.method === 'PUT')!.body!;
    const updatedPackage = (updated.packages as Array<Record<string, unknown>>)[0];
    if (countryCode === 'CA') {
      assert.deepEqual(updated.customs, customs);
      assert.deepEqual(updatedPackage.products, [{...product, value: {amount: recordedValue ?? 199, currency: 'usd'}}]);
      assert.equal(updatedPackage.content_description, 'Printed collectible art card');
    } else {
      assert.equal(Object.hasOwn(updated, 'customs'), false);
      assert.equal(Object.hasOwn(updatedPackage, 'products'), false);
    }
    assert.equal(fixture.station().ratesClaimId, undefined);
    assert.equal(calls.filter(call => call.method === 'POST' && call.path === '/v2/shipments').length, 1);
    assert.equal(calls.filter(call => call.path === '/v2/rates').length, 1);
  });
}

for (const path of [FULFILLMENT_SHIPSTATION_SHIPMENT_PATH, FULFILLMENT_SHIPSTATION_RATES_PATH] as const) {
  test(`DMX testnet ${path} rejects external shipping before a provider call`, async t => {
    const fixture = orderFixture(t, fields('CA', 11155111), DMX_STRIPE_DROP_ID);
    const before = fixture.read();
    const result = await handleProfileWriteRequest(request(path, {dropId: DMX_STRIPE_DROP_ID, deliveryId: 7}),
      fixture.env, path, {}, d1Dependencies(async () => assert.fail('A testnet order must not call ShipStation'), {
        verifyIdentity: async () => ({kind: 'staff-wallet', wallet: ADMIN}),
      }));
    assert.equal(result.response.status, 409);
    assert.match((await result.response.json() as {error: {message: string}}).error.message, /disabled for Ethereum test orders/);
    assert.deepEqual(fixture.read(), before);
  });

  test(`mainnet DMX ${path} rejects wallets without fulfillment access`, async t => {
    const fixture = orderFixture(t, fields('CA'), DMX_MAINNET_STRIPE_DROP_ID);
    const before = fixture.read();
    const result = await handleProfileWriteRequest(request(path, {dropId: DMX_MAINNET_STRIPE_DROP_ID, deliveryId: 7}),
      fixture.env, path, {}, d1Dependencies(async () => assert.fail('An unauthorized operator must not call ShipStation'), {
        verifyIdentity: async () => ({kind: 'staff-wallet', wallet: OTHER}),
      }));
    assert.equal(result.response.status, 403);
    assert.deepEqual(fixture.read(), before);
  });
}
