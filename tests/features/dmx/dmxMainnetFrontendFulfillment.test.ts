import assert from 'node:assert/strict';
import test from 'node:test';
import { DMX_MAINNET_COLLECTION } from '../../../shared/ethereum/dmxSale.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID, DMX_STRIPE_FULFILLMENT_MODE } from '../../../shared/ethereum/dmxStripe.ts';
import { fulfillmentOrderFromRecord } from '../../../shared/fulfillmentReadModel.ts';
import { createFulfillmentApiClient } from '../../../src/api/fulfillment.ts';
import { buildFulfillmentCardClaimSecretCodeExportEntry, buildFulfillmentOrdersExport, buildFulfillmentSecretCodeExportEntries,
  buildFulfillmentSecretCodeExportEntry, countFulfillmentSecretCodeExportEntries } from '../../../src/lib/fulfillmentExports.ts';

const allocation = {chainId: 1, collectionAddress: DMX_MAINNET_COLLECTION, controllerAddress: `0x${'22'.repeat(20)}`,
  orderId: `0x${'33'.repeat(32)}`, transactionHash: `0x${'44'.repeat(32)}`, blockHash: `0x${'55'.repeat(32)}`,
  blockNumber: 99, cardIds: [777, 2]};
const fields = {dropId: DMX_MAINNET_STRIPE_DROP_ID, deliveryId: 42, source: 'stripe_offchain',
  fulfillmentMode: DMX_STRIPE_FULFILLMENT_MODE, dmx: allocation, owner: 'anonymous:buyer', status: 'ready_to_ship',
  addressSnapshot: {encrypted: 'ciphertext', email: 'buyer@example.com', countryCode: 'AM'},
  items: allocation.cardIds.map(refId => ({kind: 'dude', refId})), receiptsMinted: 0};
const options = {dropId: DMX_MAINNET_STRIPE_DROP_ID, canViewSensitiveAddress: false, decryptAddress: () => 'Full address'};

function order() {
  const result = fulfillmentOrderFromRecord('42', fields, options);
  assert.ok(result);
  return result;
}

test('the mainnet fulfillment client keeps its allocation and rejects a cross-network allocation', async () => {
  const mainnetOrder = order();
  const api = createFulfillmentApiClient(async () => ({orders: [mainnetOrder]}));
  assert.deepEqual((await api.listFulfillmentOrders({dropId: DMX_MAINNET_STRIPE_DROP_ID})).orders[0].dmx, allocation);
  for (const patch of [{dmx: {...allocation, chainId: 11155111}}, {dropId: DMX_STRIPE_DROP_ID}, {dmx: undefined}]) {
    const mismatched = createFulfillmentApiClient(async () => ({orders: [{...mainnetOrder, ...patch}]}));
    await assert.rejects(mismatched.listFulfillmentOrders({dropId: DMX_MAINNET_STRIPE_DROP_ID}), /Invalid fulfillment orders response/);
  }
});

test('mainnet physical-card exports retain original IDs and exclude every claim-secret export path', () => {
  const mainnetOrder = order();
  const polluted = {...mainnetOrder, boxes: [{boxId: 2, dudeIds: [2], claimCode: 'DO-NOT-EXPOSE'}],
    cardClaims: [{figureId: 777, receiptClaimCode: 'DO-NOT-EXPOSE'}]};
  assert.deepEqual(buildFulfillmentOrdersExport([polluted], {dropById: new Map()}), [
    {orderId: `${DMX_MAINNET_STRIPE_DROP_ID}:42`, country: 'Armenia', looseFigures: [2, 777]},
  ]);
  assert.equal(countFulfillmentSecretCodeExportEntries([polluted]), 0);
  assert.deepEqual(buildFulfillmentSecretCodeExportEntries([polluted]), []);
  assert.equal(buildFulfillmentSecretCodeExportEntry({order: polluted, boxIndex: 0}), null);
  assert.equal(buildFulfillmentCardClaimSecretCodeExportEntry({order: polluted, cardClaimIndex: 0}), null);
});
