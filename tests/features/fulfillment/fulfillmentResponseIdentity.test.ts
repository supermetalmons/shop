import assert from 'node:assert/strict';
import test from 'node:test';
import { createFulfillmentApiClient } from '../../../src/api/fulfillment.ts';

const dropId = 'card_nft_2';
const deliveryId = 7;
const shipmentId = 'shipment-1';
const label = { shipmentId, labelId: 'label-1', status: 'completed', rateId: 'original-rate' };
const voidRequest = { deliveryId, dropId, labelId: label.labelId };

test('listed orders reject invalid labels and labels from a different shipment', async () => {
  const order = { deliveryId, dropId, owner: 'buyer', status: 'processed', address: {}, boxes: [],
    looseDudes: [], cardClaims: [], relics: [], shipstationShipmentId: shipmentId, shipstationLabel: label };
  const list = (patch: object) => createFulfillmentApiClient(async () => ({
    orders: [{ ...order, ...patch }], nextCursor: null,
  })).listFulfillmentOrders({ dropId });
  assert.deepEqual((await list({})).orders, [order]);
  for (const patch of [
    { shipstationUnlinkedLabelError: true },
    { shipstationUnlinkedLabelError: 'true', shipstationShipmentId: undefined, shipstationLabel: undefined },
    { shipstationShipmentId: 'other-shipment' },
    { shipstationShipmentId: '' },
    { shipstationShipmentId: undefined },
    { shipstationLabel: { ...label, shipmentId: 'other-shipment' } },
    { shipstationLabel: { ...label, labelId: '' } },
    { shipstationLabel: { ...label, status: 'invalid' } },
  ]) await assert.rejects(list(patch), /Invalid fulfillment orders response/);
});

test('status saves require the requested status and accept freshly resolved carrier tracking', async () => {
  const update = (fulfillmentStatus: string) => createFulfillmentApiClient(async () => ({
    deliveryId, fulfillmentStatus, fulfillmentTrackingCode: 'updated',
  })).updateFulfillmentStatus;
  for (const stale of ['', 'Preparing']) {
    await assert.rejects(update(stale)(deliveryId, 'Shipped', dropId, 'Preparing'), /Invalid fulfillment status response/);
  }
  await assert.rejects(update('Shipped')(deliveryId, null, dropId, 'Shipped'), /Invalid fulfillment status response/);
  for (const status of ['', null] as const) {
    assert.equal((await update('')(deliveryId, status, dropId, 'Shipped')).fulfillmentStatus, '');
  }
  const result = await update('Shipped')(deliveryId, 'Shipped', dropId, 'Preparing', { mode: 'carrier', value: 'old' });
  assert.equal(result.fulfillmentTrackingCode, 'updated');
});

test('address saves require the submitted address after the Worker trims surrounding whitespace', async () => {
  const full = 'Test recipient\n123 Main Street';
  const address = { full, encrypted: 'ciphertext', hint: 'Test' };
  const client = createFulfillmentApiClient(async () => ({ deliveryId, address }));
  assert.deepEqual((await client.updateFulfillmentAddress(deliveryId, `  ${full}\n`, dropId)).address, address);
  await assert.rejects(client.updateFulfillmentAddress(deliveryId, 'New address', dropId), /Invalid fulfillment address response/);
});

test('fulfillment lists reject the entire page if a row belongs to another drop', async () => {
  const request = { dropId: ' CARD_NFT_2 ' };
  const order = { deliveryId, dropId, owner: 'buyer', status: 'processed', address: {}, boxes: [],
    looseDudes: [], cardClaims: [], relics: [] };
  const checkout = { sessionId: 'cs_test_1', dropId, owner: 'buyer', address: {} };
  const client = createFulfillmentApiClient(async ({ path }) => path === '/fulfillment/orders'
    ? { orders: [order], nextCursor: null } : { checkouts: [checkout], nextCursor: null });
  assert.deepEqual((await client.listFulfillmentOrders(request)).orders, [order]);
  assert.deepEqual((await client.listFulfillmentManualReviewCheckouts(request)).checkouts, [checkout]);
  for (const dropId of ['clear_cards_devnet_v2', '']) {
    const wrong = createFulfillmentApiClient(async ({ path }) => path === '/fulfillment/orders'
      ? { orders: [order, { ...order, dropId }], nextCursor: null }
      : { checkouts: [checkout, { ...checkout, dropId }], nextCursor: null });
    await assert.rejects(wrong.listFulfillmentOrders(request), /Invalid fulfillment orders response/);
    await assert.rejects(wrong.listFulfillmentManualReviewCheckouts(request), /Invalid fulfillment manual-review response/);
  }
});

function checkDelivery(
  operation: string,
  fields: object,
  request: (client: ReturnType<typeof createFulfillmentApiClient>) => Promise<unknown>,
) {
  test(`fulfillment ${operation} accepts only the requested delivery`, async () => {
    const response = { deliveryId, ...fields };
    const client = createFulfillmentApiClient(async () => response);
    assert.deepEqual(await request(client), response);
    response.deliveryId += 1;
    await assert.rejects(request(client), new RegExp(`Invalid fulfillment ${operation} response`));
  });
}

checkDelivery('status', { fulfillmentStatus: 'Preparing' },
  client => client.updateFulfillmentStatus(deliveryId, 'Preparing', dropId, ''));
checkDelivery('address', { address: { full: 'Test address', encrypted: 'ciphertext', hint: 'Test' } },
  client => client.updateFulfillmentAddress(deliveryId, 'Test address', dropId));
checkDelivery('ShipStation shipment', { shipmentId, alreadyAdded: false },
  client => client.addFulfillmentOrderToShipStation(deliveryId, dropId));
checkDelivery('ShipStation rates', { shipmentId, packageCount: 1, rates: [], invalidRates: [] },
  client => client.getFulfillmentShipStationRates(deliveryId, dropId));
checkDelivery('ShipStation label', { shipmentId, label },
  client => client.getFulfillmentShipStationLabel(deliveryId, dropId));
checkDelivery('ShipStation label purchase', { shipmentId, label, alreadyPurchased: true },
  client => client.purchaseFulfillmentShipStationLabel({
    deliveryId, dropId, rateId: 'new-rate', expectedTotal: { amount: 5, currency: 'usd' }, requestId: crypto.randomUUID(),
  }));
checkDelivery('ShipStation label void', { shipmentId, label: { ...label, status: 'voided' } },
  client => client.voidFulfillmentShipStationLabel(voidRequest));

test('ShipStation void rejects a different label on the same delivery', async () => {
  const client = createFulfillmentApiClient(async () => ({
    deliveryId, shipmentId, label: { ...label, status: 'voided', labelId: 'other-label' },
  }));
  await assert.rejects(client.voidFulfillmentShipStationLabel(voidRequest), /different label/);
});
