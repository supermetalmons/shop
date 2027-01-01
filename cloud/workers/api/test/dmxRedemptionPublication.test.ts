import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import { readFileSync } from 'node:fs';
import { dmxRedemptionReceiptTokenId } from '../../../../shared/ethereum/dmx.ts';
import type { DmxRedemptionProof } from '../../../../shared/ethereum/dmxRedemption.ts';
import { dmxStripeNetwork } from '../../../../shared/ethereum/dmxStripe.ts';
import { applyCommerceMigrationsFrom, createCommerceD1Harness, seedCommerceDocument } from './commerceD1Harness.ts';
import { CommerceWriteConflict, D1CommerceRepository, commerceKeys } from '../src/commerceRepository.ts';
import { dmxRedemptionTokenIds, findDmxRedemption, insertDmxRedemption, recordDmxRedemptionProof, recordDmxRedemptionScan,
  type DmxRedemptionRow } from '../src/dmxRedemptionStore.ts';
import { publishDmxRedemption } from '../src/dmxRedemptionPublication.ts';
import { auditDmxRedemptions, DMX_REDEMPTION_AUDIT_QUERIES } from '../../../../scripts/shared/dmxRedemptionAudit.ts';
import { createOrGetStripeOffchainDeliveryOrder } from '../src/stripeCheckout/service.ts';
import type { StripeCheckoutCommerceContext } from '../src/stripeCheckout/commerce.ts';

async function fixture(t: TestContext, chainId: 1 | 11155111 = 11155111, finalized = true, deliveryLookupMigration = true) {
  const harness = createCommerceD1Harness({ dmxRedemptionDeliveryLookupMigration: deliveryLookupMigration });
  t.after(() => harness.database.close());
  const { collectionAddress, dropId } = dmxStripeNetwork(chainId);
  const proof: DmxRedemptionProof = { chainId, collectionAddress, orderId: 42, cardIds: [2, 777],
    receiptTokenIds: [2, 777].map(id => String(dmxRedemptionReceiptTokenId(id))),
    transactionHash: `0x${'44'.repeat(32)}`, blockHash: `0x${'55'.repeat(32)}`, blockNumber: 100 };
  const address = { id: 'AbCdEfGhIjKlMnOpQrSt', encrypted: 'encrypted-address', country: 'Armenia',
    countryCode: 'AM', hint: 'Ada', email: 'holder@example.com' };
  const draft: DmxRedemptionRow = { chain_id: chainId, contract_address: collectionAddress, order_id: 42,
    request_id: '123e4567-e89b-42d3-a456-426614174000', wallet: `0x${'11'.repeat(20)}`,
    address_id: address.id, address_json: JSON.stringify(address), token_ids_json: JSON.stringify(proof.cardIds.map(String)),
    deadline: 300, created_block: 90, next_block: 90, status: 'prepared', transaction_hash: null,
    block_number: null, block_hash: null, published_at_ms: null, checked_at_ms: 0, created_at_ms: 1000, updated_at_ms: 1000 };
  assert.equal(await insertDmxRedemption(harness.db, draft, dropId), true);
  await recordDmxRedemptionProof(harness.db, draft, proof, finalized, 2000);
  const row = await findDmxRedemption(harness.db, chainId, collectionAddress, 42);
  assert.ok(row);
  const args = { db: harness.db, nowMs: 3000, proof, wallet: row.wallet, addressId: address.id,
    addressSnapshot: address, requestId: row.request_id, createdAtMs: row.created_at_ms, updatedAtMs: row.updated_at_ms };
  const repository = new D1CommerceRepository(harness.db);
  const key = commerceKeys.deliveryOrder(dropId, '42');
  return { ...harness, repository, key, row, args, dropId };
}

for (const chainId of [1, 11155111] as const) {
  test(`DMX ${chainId} finalized redemption publishes shipment and outbox once with onchain receipts`, async t => {
    const { repository, key, args, database, dropId } = await fixture(t, chainId);
    const query = (sql: string) => database.prepare(sql).all();
    auditDmxRedemptions(query);
    assert.deepEqual(await publishDmxRedemption(args), { deliveryId: 42, created: true });
    const order = await repository.get(key);
    assert.ok(order);
    assert.equal(order.data.source, 'dmx_redemption');
    assert.equal(order.data.owner, args.wallet);
    assert.equal(order.data.ownerKind, undefined);
    assert.equal(order.data.receiptsMinted, 2);
    assert.deepEqual(order.data.receiptTxs, [args.proof.transactionHash]);
    assert.deepEqual(order.data.receiptTokenIds, args.proof.receiptTokenIds);
    assert.equal(order.data.stripeReceiptClaim, undefined);
    assert.equal(order.data.irlClaims, undefined);
    const outbox = await repository.notificationOutbox.get(key.path, 'ready');
    assert.ok(outbox);
    assert.deepEqual(outbox.entries.map(entry => entry.kind), chainId === 1
      ? ['buyer_order_received', 'shipper_ready_to_ship'] : ['buyer_order_received']);
    assert.deepEqual(await publishDmxRedemption(args), { deliveryId: 42, created: false });
    assert.deepEqual(await repository.notificationOutbox.get(key.path, 'ready'), outbox);
    assert.deepEqual(await repository.get(key), order);
    const shipments = await repository.queryShipmentHistoryPage({ owner: args.wallet, dropId, limit: 10 });
    assert.deepEqual(shipments.orders.map(entry => entry.items), [[{ kind: 'dude', refId: 2 }, { kind: 'dude', refId: 777 }]]);
    const kinds = database.prepare('SELECT document_kind FROM commerce_documents ORDER BY document_kind').all();
    assert.deepEqual(kinds.map(row => row.document_kind), ['delivery_order']);
    auditDmxRedemptions(query);
  });
}

test('DMX publication rejects unfinalized proof without creating shipment or notification', async t => {
  const { repository, key, args } = await fixture(t, 11155111, false);
  await assert.rejects(publishDmxRedemption(args), /transaction changed|transaction conflict|Commerce document changed/);
  assert.equal(await repository.get(key), null);
  assert.equal(await repository.notificationOutbox.get(key.path, 'ready'), null);
});

test('DMX audit rejects missing reservations, acknowledged publication gaps and malformed receipt projections', async t => {
  const { database, args, repository, key } = await fixture(t);
  const query = (sql: string) => database.prepare(sql).all();
  auditDmxRedemptions(query);
  database.prepare('DELETE FROM dmx_redemption_cards WHERE card_id = 2').run();
  assert.throws(() => auditDmxRedemptions(query), /DMX redemption state is invalid/);
  database.prepare('INSERT INTO dmx_redemption_cards (chain_id, contract_address, card_id, order_id) VALUES (?, ?, 2, 42)')
    .run(args.proof.chainId, args.proof.collectionAddress);
  database.prepare('UPDATE dmx_redemptions SET published_at_ms = 3000').run();
  assert.throws(() => auditDmxRedemptions(query), /DMX redemption state is invalid/);
  await publishDmxRedemption(args);
  auditDmxRedemptions(query);
  await repository.run(4000, async unit => {
    await unit.get(key);
    await unit.update(key, { receiptsMinted: 0 });
  });
  assert.throws(() => auditDmxRedemptions(query), /DMX redemption state is invalid/);
});

test('DMX audit validates canonical selections and an indexed recovery scan', async t => {
  const { database } = await fixture(t);
  const query = (sql: string) => database.prepare(sql).all();
  for (const token_ids_json of ['["2","2"]', '["2", "777"]', '["02"]', '["778"]', '[2]', '[]']) {
    assert.throws(() => dmxRedemptionTokenIds({ token_ids_json }),
      { name: 'EthereumApiError', code: 'unavailable', message: 'Stored DMX redemption is invalid.' });
    assert.throws(() => auditDmxRedemptions(sql => query(sql).map(row => 'token_ids_json' in row
      ? { ...row, token_ids_json } : row)), /DMX redemption state is invalid/);
  }
  assert.throws(() => auditDmxRedemptions(sql => sql === DMX_REDEMPTION_AUDIT_QUERIES.dmxReconciliationPlan
    ? [{ detail: 'SCAN dmx_redemptions' }] : query(sql)), /reconciliation query plan is invalid/);
  for (const detail of ['SCAN redemption', 'SCAN redemption USING INDEX dmx_redemptions_delivery_id',
    'SEARCH redemption USING INDEX dmx_redemptions_delivery_id (chain_id=?)']) {
    assert.throws(() => auditDmxRedemptions(sql => sql === DMX_REDEMPTION_AUDIT_QUERIES.dmxDeliveryIdPlan
      ? [{ detail }] : query(sql)), /delivery ID query plan is invalid/);
  }
});

test('DMX audit accepts finalized expiry and the same cards reserved by a later request', async t => {
  const { database, db, row, dropId } = await fixture(t, 11155111, false);
  await recordDmxRedemptionScan(db, row, 110, true, 3000);
  const query = (sql: string) => database.prepare(sql).all();
  auditDmxRedemptions(query);
  assert.equal(await insertDmxRedemption(db, { ...row, order_id: 43,
    request_id: '123e4567-e89b-42d3-a456-426614174002' }, dropId), true);
  auditDmxRedemptions(query);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM dmx_redemptions').get()!.count, 2);
  assert.equal(database.prepare('SELECT COUNT(*) AS count FROM dmx_redemption_cards').get()!.count, 2);
});

for (const concurrent of [false, true]) {
  test(`Stripe DMX delivery allocation retries ${concurrent ? 'a concurrent' : 'an existing'} redemption order ID reservation`, async t => {
    const state = await fixture(t);
    const { repository, row, dropId } = state;
    const checkoutKey = commerceKeys.stripeCheckout(dropId, 'cs_test_dmx_collision');
    seedCommerceDocument(state, { key: checkoutKey, data: { status: 'processing', processingAttemptId: 'current' } });
    let collidedId: number | undefined;
    let collisions = 0;
    const reserve = async (candidate: number) => {
      collidedId = candidate;
      assert.equal(await insertDmxRedemption(state.db, { ...row, order_id: candidate,
        request_id: '123e4567-e89b-42d3-a456-426614174001', token_ids_json: '["3"]' }, dropId), true);
    };
    const commerce: StripeCheckoutCommerceContext = {
      nowMs: () => 3000,
      repository: { stripeCheckouts: repository.stripeCheckouts, get: repository.get.bind(repository), notificationOutbox: repository.notificationOutbox,
        run: (now, operation) => repository.run(now, async unit => {
          if (concurrent) {
            const create = unit.create.bind(unit);
            unit.create = async (key, data) => {
              if (collidedId === undefined && key.kind === 'delivery_order') await reserve(Number(key.documentId));
              return create(key, data);
            };
          } else {
            const reserved = unit.isDmxRedemptionOrderIdReserved.bind(unit);
            unit.isDmxRedemptionOrderIdReserved = async (chainId, collectionAddress, orderId) => {
              if (collidedId === undefined) await reserve(orderId);
              return reserved(chainId, collectionAddress, orderId);
            };
          }
          return operation(unit);
        }),
      },
    };
    const result = await createOrGetStripeOffchainDeliveryOrder({ commerce, checkoutKey, processingAttemptId: 'current',
      isAlreadyExistsError: error => {
        assert.ok(error instanceof CommerceWriteConflict);
        assert.equal(error.code, 'already-exists');
        collisions++;
        return true;
      },
      order: { dropId, fulfillmentMode: 'dmx_physical', ownerKind: 'anonymous', authSubject: 'dmx-collision-buyer',
        owner: 'anonymous:dmx-collision-buyer', metadataIds: [5], stripeSession: { id: 'cs_test_dmx_collision' },
        addressSnapshot: { encrypted: 'ciphertext', hint: 'Buyer, AM' }, orderHashHex: '77'.repeat(32),
        dmx: { chainId: 11155111, collectionAddress: row.contract_address, controllerAddress: `0x${'22'.repeat(20)}`,
          orderId: `0x${'77'.repeat(32)}`, cardIds: [5], transactionHash: `0x${'66'.repeat(32)}`,
          blockNumber: 100, blockHash: `0x${'88'.repeat(32)}` } },
    });
    assert.equal(result.checkoutStatus, 'fulfilled');
    assert.equal(collisions, 1);
    assert.ok('deliveryId' in result);
    assert.notEqual(result.deliveryId, collidedId);
    assert.equal(await repository.get(commerceKeys.deliveryOrder(dropId, String(collidedId))), null);
    assert.ok(await repository.get(commerceKeys.deliveryOrder(dropId, String(result.deliveryId))));
  });
}

test('DMX publication rejects mismatched saved intent and stale confirmation atomically', async t => {
  const { repository, key, args } = await fixture(t);
  for (const patch of [{ wallet: `0x${'22'.repeat(20)}` }, { requestId: 'different-request' },
    { addressSnapshot: { ...args.addressSnapshot, email: 'other@example.com' } },
    { proof: { ...args.proof, cardIds: [2], receiptTokenIds: [args.proof.receiptTokenIds[0]] } }]) {
    await assert.rejects(publishDmxRedemption({ ...args, ...patch }), /does not match its saved request/);
  }
  await assert.rejects(publishDmxRedemption({ ...args, updatedAtMs: args.updatedAtMs - 1 }),
    /transaction changed|transaction conflict|Commerce document changed/);
  assert.equal(await repository.get(key), null);
  assert.equal(await repository.notificationOutbox.get(key.path, 'ready'), null);
});


test('DMX delivery lookup migration preserves existing rows and indexes the exact collision guard', async t => {
  const f = await fixture(t, 11155111, true, false);
  const cards = f.database.prepare('SELECT * FROM dmx_redemption_cards ORDER BY card_id').all();
  assert.equal(f.database.prepare("SELECT name FROM sqlite_schema WHERE name = 'dmx_redemptions_delivery_id'").get(), undefined);
  f.database.exec(readFileSync('cloud/workers/api/commerce-migrations/0050_dmx_redemption_delivery_lookup.sql', 'utf8'));
  assert.deepEqual(await findDmxRedemption(f.db, f.row.chain_id, f.row.contract_address, f.row.order_id), f.row);
  assert.deepEqual(f.database.prepare('SELECT * FROM dmx_redemption_cards ORDER BY card_id').all(), cards);
  auditDmxRedemptions(sql => f.database.prepare(sql).all());
  applyCommerceMigrationsFrom(f.database, 51);
  const create = (dropId: string, id: string, data: Record<string, unknown> = {}) => f.repository.run(3000, async unit => {
    await unit.create(commerceKeys.deliveryOrder(dropId, id), { owner: 'other', source: 'stripe_offchain', ...data });
  });
  for (const data of [{}, { source: 'dmx_redemption', requestId: f.row.request_id },
    { source: 'dmx_redemption', requestId: 'other', owner: f.row.wallet }]) {
    await assert.rejects(create(f.dropId, '42', data), /DMX delivery ID reserved|Commerce document changed/);
  }
  await create('unrelated_drop', '42');
  await create('divination_machina_x', '42');
  for (const id of ['042', '42suffix', '42.0']) await create(f.dropId, id);
  assert.equal(await insertDmxRedemption(f.db, { ...f.row, order_id: 43,
    contract_address: `0x${'99'.repeat(20)}`, request_id: crypto.randomUUID() }, f.dropId), true);
  await assert.rejects(create(f.dropId, '43'), /DMX delivery ID reserved|Commerce document changed/);
  assert.equal(await insertDmxRedemption(f.db, { ...f.row, order_id: 43, request_id: crypto.randomUUID(),
    token_ids_json: '["3"]' }, f.dropId), true);
  assert.equal(f.database.prepare('SELECT COUNT(*) AS count FROM dmx_redemptions WHERE order_id = 43').get()!.count, 2);
  assert.deepEqual(await publishDmxRedemption(f.args), { deliveryId: 42, created: true });
});
