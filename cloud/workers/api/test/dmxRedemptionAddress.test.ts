import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import nacl from 'tweetnacl';
import { FULFILLMENT_ADDRESS_ADMIN_WALLET_ADDRESSES } from '../../../../shared/fulfillmentAccess.ts';
import { dmxRedemptionReceiptTokenId } from '../../../../shared/ethereum/dmx.ts';
import type { DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.ts';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { auditDmxRedemptions } from '../../../../scripts/shared/dmxRedemptionAudit.ts';
import { createCommerceD1Harness } from './commerceD1Harness.ts';
import { D1CommerceRepository, commerceFieldValue, commerceKeys } from '../src/commerceRepository.ts';
import type { CommerceDocumentWriteData } from '../src/commerceRepositoryTypes.ts';
import { findDmxRedemption, insertDmxRedemption, recordDmxRedemptionProof,
  type DmxRedemptionRow } from '../src/dmxRedemptionStore.ts';
import { publishDmxRedemption } from '../src/dmxRedemptionPublication.ts';
import { setFulfillmentAddress } from '../src/fulfillmentAddressStore.ts';
import { encryptFulfillmentAddress } from '../src/shipstation/common.ts';

const EDITOR = FULFILLMENT_ADDRESS_ADMIN_WALLET_ADDRESSES[0];
const correction = { 'addressSnapshot.encrypted': 'corrected-address', 'addressSnapshot.hint': 'A...AM',
  fulfillmentAddressUpdatedBy: EDITOR, fulfillmentAddressUpdatedAt: 4000 };

async function fixture(t: TestContext, chainId: 1 | 11155111 = 11155111) {
  const harness = createCommerceD1Harness();
  t.after(() => harness.database.close());
  const { collectionAddress, dropId } = dmxStripeNetwork(chainId);
  const proof: DmxRedemptionProof = { chainId, collectionAddress, orderId: 42, cardIds: [2],
    receiptTokenIds: [String(dmxRedemptionReceiptTokenId(2))], transactionHash: `0x${'44'.repeat(32)}`,
    blockHash: `0x${'55'.repeat(32)}`, blockNumber: 100 };
  const address = { id: 'AbCdEfGhIjKlMnOpQrSt', encrypted: 'encrypted-address', country: 'Armenia',
    countryCode: 'AM', hint: 'Ada', email: 'holder@example.com' };
  const draft: DmxRedemptionRow = { chain_id: chainId, contract_address: collectionAddress, order_id: 42,
    request_id: '123e4567-e89b-42d3-a456-426614174000', wallet: `0x${'11'.repeat(20)}`,
    address_id: address.id, address_json: JSON.stringify(address), token_ids_json: '["2"]',
    deadline: 300, created_block: 90, next_block: 90, status: 'prepared', transaction_hash: null,
    block_number: null, block_hash: null, published_at_ms: null, checked_at_ms: 0, created_at_ms: 1000, updated_at_ms: 1000 };
  assert.equal(await insertDmxRedemption(harness.db, draft, dropId), true);
  await recordDmxRedemptionProof(harness.db, draft, proof, true, 2000);
  const row = await findDmxRedemption(harness.db, chainId, collectionAddress, 42);
  assert.ok(row);
  const args = { db: harness.db, nowMs: 3000, proof, wallet: row.wallet, addressId: address.id,
    addressSnapshot: address, requestId: row.request_id, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms };
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder(dropId, '42');
  await publishDmxRedemption(args);
  const audit = () => auditDmxRedemptions(sql => harness.database.prepare(sql).all());
  return { ...harness, repository, key, args, row, dropId, audit };
}

test('DMX address equality ignores object key order without dropping snapshot fields', async t => {
  const f = await fixture(t);
  await f.repository.run(4000, async unit => {
    await unit.get(f.key);
    await unit.update(f.key, { addressSnapshot: Object.fromEntries(Object.entries(f.args.addressSnapshot).reverse()) });
  });
  f.audit();
  const order = await f.repository.get(f.key);
  const outbox = await f.repository.notificationOutbox.get(f.key.path, 'ready');
  assert.deepEqual(await publishDmxRedemption(f.args), { deliveryId: 42, created: false });
  assert.deepEqual(await f.repository.get(f.key), order);
  assert.deepEqual(await f.repository.notificationOutbox.get(f.key.path, 'ready'), outbox);
});

for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} audit and publication preserve a recorded Unicode staff address correction`, async t => {
    const f = await fixture(t, chainId);
    const originalOutbox = await f.repository.notificationOutbox.get(f.key.path, 'ready');
    const full = '界'.repeat(2048);
    const secret = Buffer.from(nacl.box.keyPair().secretKey).toString('base64');
    const encrypted = encryptFulfillmentAddress(full, secret);
    assert.equal(encrypted.encrypted.length, 8294);
    await setFulfillmentAddress({ common: { repository: f.repository, nowMs: 4000, signal: new AbortController().signal },
      deliveryId: 42, dropId: f.dropId, full, ...encrypted, wallet: EDITOR });
    const correctedOrder = await f.repository.get(f.key);
    assert.ok(correctedOrder);
    assert.deepEqual(correctedOrder.data.addressSnapshot, { ...f.args.addressSnapshot, ...encrypted });
    assert.equal(correctedOrder.data.fulfillmentAddressUpdatedBy, EDITOR);
    assert.equal(correctedOrder.data.fulfillmentAddressUpdatedAt, 4000);
    f.audit();
    assert.deepEqual(await publishDmxRedemption(f.args), { deliveryId: 42, created: false });
    assert.deepEqual(await f.repository.get(f.key), correctedOrder);
    assert.deepEqual(await f.repository.notificationOutbox.get(f.key.path, 'ready'), originalOutbox);
    assert.equal((await findDmxRedemption(f.db, chainId, f.row.contract_address, 42))?.address_json, f.row.address_json);
  });
}

const invalidChanges: Array<[string, CommerceDocumentWriteData]> = [
  ['missing snapshot', { addressSnapshot: commerceFieldValue.delete() }],
  ['null snapshot', { addressSnapshot: null }],
  ['array snapshot', { addressSnapshot: [] }],
  ['unrecorded ciphertext', { 'addressSnapshot.encrypted': 'changed' }],
  ['unrecorded hint', { 'addressSnapshot.hint': 'A...AM' }],
  ['changed address ID', { ...correction, 'addressSnapshot.id': 'ZbCdEfGhIjKlMnOpQrSt' }],
  ['changed email', { ...correction, 'addressSnapshot.email': 'other@example.com' }],
  ['removed email', { ...correction, 'addressSnapshot.email': commerceFieldValue.delete() }],
  ['changed country', { ...correction, 'addressSnapshot.country': 'Other country' }],
  ['changed country code', { ...correction, 'addressSnapshot.countryCode': 'US' }],
  ['added plaintext field', { ...correction, 'addressSnapshot.full': 'private address' }],
  ['missing editor', { ...correction, fulfillmentAddressUpdatedBy: commerceFieldValue.delete() }],
  ['missing correction time', { ...correction, fulfillmentAddressUpdatedAt: commerceFieldValue.delete() }],
  ['unknown editor', { ...correction, fulfillmentAddressUpdatedBy: `0x${'11'.repeat(20)}` }],
  ['padded editor', { ...correction, fulfillmentAddressUpdatedBy: ` ${EDITOR}` }],
  ['string correction time', { ...correction, fulfillmentAddressUpdatedAt: '4000' }],
  ['null correction time', { ...correction, fulfillmentAddressUpdatedAt: null }],
  ['fractional correction time', { ...correction, fulfillmentAddressUpdatedAt: 3000.5 }],
  ['correction before saved request', { ...correction, fulfillmentAddressUpdatedAt: 999 }],
  ['correction after document update', { ...correction, fulfillmentAddressUpdatedAt: 4001 }],
  ['empty ciphertext', { ...correction, 'addressSnapshot.encrypted': '' }],
  ['oversized ciphertext', { ...correction, 'addressSnapshot.encrypted': 'x'.repeat(8295) }],
  ['nonstring ciphertext', { ...correction, 'addressSnapshot.encrypted': null }],
  ['oversized hint', { ...correction, 'addressSnapshot.hint': 'x'.repeat(7) }],
  ['nonstring hint', { ...correction, 'addressSnapshot.hint': null }],
  ['partial markers on unchanged snapshot', { fulfillmentAddressUpdatedBy: EDITOR }],
];

for (const [name, updates] of invalidChanges) {
  test(`DMX audit and publication reject ${name} without changing the order or outbox`, async t => {
    const f = await fixture(t);
    await f.repository.run(4000, async unit => {
      await unit.get(f.key);
      await unit.update(f.key, updates);
    });
    const order = await f.repository.get(f.key);
    const outbox = await f.repository.notificationOutbox.get(f.key.path, 'ready');
    assert.throws(f.audit, /DMX redemption state is invalid/);
    await assert.rejects(publishDmxRedemption(f.args), /Delivery order identity conflict/);
    assert.deepEqual(await f.repository.get(f.key), order);
    assert.deepEqual(await f.repository.notificationOutbox.get(f.key.path, 'ready'), outbox);
  });
}
