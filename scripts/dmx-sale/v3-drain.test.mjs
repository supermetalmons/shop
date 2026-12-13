import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {encodeAbiParameters, encodeEventTopics, keccak256, toHex} from 'viem';
import {commerceKeys} from '../../cloud/workers/api/src/commerceRepository.ts';
import {dmxAllocationOrderId} from '../../cloud/workers/api/src/dmxStripeAllocation.ts';
import {activateDmxPaidAllocation} from '../../cloud/workers/api/src/dmxPaidClaimActivation.ts';
import {createCommerceD1Harness, d1Database, seedCommerceDocument} from '../../cloud/workers/api/test/commerceD1Harness.ts';
import release from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};
import {mainnetSaleRevokedAtMs} from '../../shared/ethereum/dmxMainnetClaimFence.ts';
import {DMX_MAINNET_STRIPE_DROP_ID as dropId} from '../../shared/ethereum/dmxStripe.ts';
import {reservedIds} from './mainnet-state.mjs';
import {idsHash, saleAbi} from './v3-inventory.mjs';
import {checkV2Drain} from './v3-drain.mjs';

const scope = {chainId: 1, controllerAddress: release.controller, collectionAddress: release.collection};
const sessionId = 'cs_live_legacy';
const orderId = dmxAllocationOrderId({...scope, sessionId, quantity: 2});
const cardIds = [reservedIds[1], reservedIds[0]];
const blockNumber = release.deploymentBlock + 500;
const blockHash = toHex(blockNumber, {size: 32});
const transactionHash = toHex(444, {size: 32});
const proof = {...scope, cardIds, orderId, blockNumber, blockHash, transactionHash};
const common = {dropId, quantity: 2, deliveryId: 501, metadataIds: cardIds, fulfillmentMode: 'dmx_physical'};
const orderHash = createHash('sha256').update(`stripe:true:${sessionId}`).digest('hex');
const runner = database => ({queryBatch(queries) {
  return Object.fromEntries(Object.entries(queries).map(([key, sql]) => {
    assert.match(sql, /^SELECT /);
    return [key, database.prepare(sql).all()];
  }));
}});

async function fixture(t) {
  const harness = createCommerceD1Harness();
  const db = new DatabaseSync(':memory:');
  t.after(() => {db.close(); harness.database.close();});
  for (const name of ['0015_dmx_mainnet_claim_staging', '0016_dmx_mainnet_bound_claim_codes', '0020_dmx_mainnet_paid_claim_activations']) {
    db.exec(readFileSync(`cloud/workers/api/ops-migrations/${name}.sql`, 'utf8'));
  }
  const batchId = '44444444-4444-4444-8444-444444444444';
  db.prepare("INSERT INTO dmx_mainnet_claim_batches VALUES (?,1,'dmx-mainnet-v1','bound',?,777,?,1,1,1)")
    .run(batchId, release.collection, 'a'.repeat(64));
  const insert = db.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?,1,?,?,?,?,?)');
  for (let id = 1; id <= 777; id++) {
    insert.run(batchId, release.collection, id, id.toString(16).padStart(64, '0'), 1, mainnetSaleRevokedAtMs(id));
  }
  await activateDmxPaidAllocation(d1Database(db), {...proof, stripeSessionId: sessionId, quantity: 2, finalized: true});
  const checkout = {...common, status: 'fulfilled', dmx: scope, sessionId, livemode: true, paymentStatus: 'paid', unitAmountCents: 20000, currency: 'usd'};
  const order = {...common, dmx: proof, stripeCheckoutSessionId: sessionId, offchainOrderHash: orderHash};
  seedCommerceDocument(harness, {key: commerceKeys.stripeCheckout(dropId, sessionId), data: checkout});
  seedCommerceDocument(harness, {key: commerceKeys.deliveryOrder(dropId, '501'), data: order});
  seedCommerceDocument(harness, {key: commerceKeys.offchainOrder(dropId, orderHash), data: order});

  const paid = {sessionId, status: 'complete', paymentStatus: 'paid', quantity: 2, subtotal: 40000};
  const expired = {sessionId: 'cs_live_expired', status: 'expired', paymentStatus: 'unpaid', quantity: 2, subtotal: 40000};
  const journal = {allocatorAddress: release.allocationOperator, nextNonce: '3', unresolved: 0, orders: [{...proof, sessionId}]};
  const binding = {v2DrainSnapshot: async () => structuredClone(journal), v2DrainSessions: async cursor => cursor
    ? {sessions: [paid], nextCursor: null} : {sessions: [expired], nextCursor: expired.sessionId}};
  const log = {address: release.controller, topics: encodeEventTopics({abi: saleAbi, eventName: 'PaidOrderAllocated', args: {orderId}}),
    data: encodeAbiParameters([{type: 'uint256[]'}], [cardIds.map(BigInt)])};
  const receipt = {status: 'success', transactionHash, blockNumber: BigInt(blockNumber), blockHash, logs: [log]};
  const runtime = '0x6000';
  t.mock.property(release, 'runtimeKeccak256', keccak256(runtime));
  const client = {
    getChainId: async () => 1, getCode: async () => runtime, getTransactionCount: async () => 3,
    getBlock: async args => ({number: args.blockNumber ?? BigInt(blockNumber + 50),
      hash: args.blockNumber === BigInt(release.deploymentBlock) ? release.deploymentBlockHash : blockHash}),
    multicall: async () => [2n, cardIds.map(BigInt)], getTransactionReceipt: async () => receipt,
  };
  const run = () => checkV2Drain({client, maintenance: callback => callback(binding), ops: runner(db), commerce: runner(harness.database)});
  return {run, client, journal, paid, expired, binding, receipt, db, harness, order, checkout};
}

test('V2 drain cross-checks provider, canonical receipts, allocator, Commerce table state, fulfillment and paid NFC claims', async t => {
  const f = await fixture(t);
  const {observedAtMs, ...summary} = await f.run();
  assert.ok(observedAtMs > 0);
  assert.deepEqual(summary, {controller: release.controller, paidOrders: 1, expiredOrders: 1, allocatedCount: 2,
    allocatedIdsHash: idsHash([...cardIds].reverse()), unresolved: 0});
});

test('unpaid links, async payments, duplicates, delayed fulfillment, missing orders and drift all block handoff', async t => {
  const f = await fixture(t);
  f.expired.status = 'open';
  await assert.rejects(f.run(), /open or unsettled/);
  f.expired.status = 'complete';
  await assert.rejects(f.run(), /open or unsettled/);
  f.expired.status = 'expired';
  f.paid.subtotal--;
  await assert.rejects(f.run(), /Stripe and Commerce/);
  f.paid.subtotal++;
  f.journal.unresolved++;
  await assert.rejects(f.run(), /unresolved allocator/);
  f.journal.unresolved--;
  f.journal.nextNonce = '4';
  await assert.rejects(f.run(), /nonce/);
  f.journal.nextNonce = '3';
  f.receipt.status = 'reverted';
  await assert.rejects(f.run(), /transaction or allocation/);
  f.receipt.status = 'success';
  seedCommerceDocument(f.harness, {key: commerceKeys.stripeCheckout(dropId, sessionId), version: 2,
    data: {...f.checkout, status: 'fulfillment_pending'}});
  await assert.rejects(f.run(), /completed V2 fulfillment/);
  seedCommerceDocument(f.harness, {key: commerceKeys.stripeCheckout(dropId, sessionId), version: 3, data: f.checkout});
  f.db.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=100 WHERE token_id=?').run(cardIds[0]);
  await assert.rejects(f.run(), /NFC activation/);
  seedCommerceDocument(f.harness, {key: commerceKeys.deliveryOrder(dropId, '502'), data: {...f.order, deliveryId: 502}});
  await assert.rejects(f.run(), /Duplicate/);
});

test('V2 drain rejects a stalled Stripe cursor and a changed allocator snapshot', async t => {
  const f = await fixture(t);
  let reads = 0;
  f.binding.v2DrainSnapshot = async () => ({...f.journal, unresolved: reads++});
  await assert.rejects(f.run(), /Allocator changed/);
  f.binding.v2DrainSnapshot = async () => f.journal;
  f.binding.v2DrainSessions = async () => ({sessions: [], nextCursor: 'cs_live_cursor'});
  await assert.rejects(f.run(), /pagination stalled/);
});
