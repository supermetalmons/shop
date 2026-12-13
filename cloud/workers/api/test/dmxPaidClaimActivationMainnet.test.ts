import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { DMX_MAINNET_CLAIM_FENCE as DMX_CLAIM_FENCE, DMX_MAINNET_CLAIM_FENCE_IDS, mainnetSaleRevokedAtMs } from '../../../../shared/ethereum/dmxMainnetClaimFence.ts';
import { activateDmxPaidAllocation, readDmxPaidClaimActivation, type DmxPaidAllocationProof } from '../src/dmxPaidClaimActivation.ts';
import { d1Database } from './commerceD1Harness.ts';

const CONTROLLER = `0x${'22'.repeat(20)}`;
const ORDER = `0x${'33'.repeat(32)}`;
const IDS = [DMX_MAINNET_CLAIM_FENCE_IDS[0], 351, DMX_MAINNET_CLAIM_FENCE_IDS[1]];
const BATCH = '44444444-4444-4444-8444-444444444444';
const NOW = mainnetSaleRevokedAtMs(351)! + 1_000;
const proof = (overrides: Partial<DmxPaidAllocationProof> = {}): DmxPaidAllocationProof => ({
  chainId: 1, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: CONTROLLER,
  orderId: ORDER, stripeSessionId: 'cs_live_dmx', quantity: 2, cardIds: IDS.slice(0, 2),
  transactionHash: `0x${'44'.repeat(32)}`, blockNumber: 123, blockHash: `0x${'55'.repeat(32)}`, finalized: true,
  ...overrides,
});

function fixture(t: TestContext) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  for (const name of ['0014_tarot_claim_codes.sql', '0015_dmx_mainnet_claim_staging.sql', '0016_dmx_mainnet_bound_claim_codes.sql', '0017_dmx_sepolia_retirement.sql', '0018_dmx_paid_claim_activations.sql', '0020_dmx_mainnet_paid_claim_activations.sql']) {
    database.exec(readFileSync(`cloud/workers/api/ops-migrations/${name}`, 'utf8'));
  }
  database.exec('PRAGMA foreign_keys=ON');
  database.prepare(`INSERT INTO dmx_mainnet_claim_batches VALUES (?,1,'dmx-mainnet-v1','bound',?,777,?,1,1,1)`)
    .run(BATCH, DMX_CLAIM_FENCE.collection, 'a'.repeat(64));
  const insert = database.prepare('INSERT INTO dmx_mainnet_bound_claim_codes VALUES (?,1,?,?,?,?,?)');
  for (let id = 1; id <= 777; id++) insert.run(BATCH, DMX_CLAIM_FENCE.collection, id,
    id.toString(16).padStart(64, '0'), 1, mainnetSaleRevokedAtMs(id));
  database.prepare('INSERT INTO tarot_claim_codes VALUES(11155111,?,?,?,?,?)')
    .run(`0x${'11'.repeat(20)}`, 1, 'b'.repeat(64), 1, null);
  const db = d1Database(database);
  const rows = () => database.prepare('SELECT * FROM dmx_mainnet_bound_claim_codes ORDER BY token_id').all().map(row => ({...row}));
  const counts = () => ({
    orders: database.prepare('SELECT count(*) AS n FROM dmx_mainnet_paid_claim_allocations').get()!.n,
    activations: database.prepare('SELECT count(*) AS n FROM dmx_mainnet_paid_claim_activations').get()!.n,
  });
  const read = (tokenId: number) => readDmxPaidClaimActivation(db, {
    chainId: 1, collectionAddress: DMX_CLAIM_FENCE.collection, tokenId,
  });
  return { database, db, rows, counts, read };
}

test('mainnet paid allocation activates only its original credentials and retains every identity field', async t => {
  const f = fixture(t);
  const before = f.rows();
  assert.equal(await f.read(IDS[0]), null);
  assert.deepEqual(await activateDmxPaidAllocation(f.db, proof(), NOW), { activated: 2, alreadyActivated: 0, cardIds: IDS.slice(0, 2) });
  assert.deepEqual(f.rows(), before.map(row => IDS.slice(0, 2).includes(Number(row.token_id)) ? {...row, revoked_at_ms: null} : row));
  assert.deepEqual(await f.read(IDS[0]), { controllerAddress: CONTROLLER, orderId: ORDER });
  assert.equal(await f.read(IDS[2]), null);
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
  assert.equal(f.database.prepare('SELECT count(*) n FROM dmx_paid_claim_allocations').get()!.n, 0);
  assert.equal(f.database.prepare('SELECT revoked_at_ms FROM tarot_claim_codes').get()!.revoked_at_ms, null);
});

test('mainnet replaying a completed allocation never reverses a later manual revocation', async t => {
  const f = fixture(t);
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  f.database.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=? WHERE token_id=?').run(NOW + 10, IDS[0]);
  const before = f.rows();
  assert.deepEqual(await activateDmxPaidAllocation(f.db, proof(), NOW + 20), { activated: 0, alreadyActivated: 2, cardIds: IDS.slice(0, 2) });
  assert.deepEqual(f.rows(), before);
  assert.equal(await f.read(IDS[0]), null);
  assert.deepEqual(await f.read(IDS[1]), { controllerAddress: CONTROLLER, orderId: ORDER });
});

test('mainnet concurrent duplicate allocation deliveries preserve one order and one activation per card', async t => {
  const f = fixture(t);
  await Promise.all([activateDmxPaidAllocation(f.db, proof(), NOW), activateDmxPaidAllocation(f.db, proof(), NOW + 1)]);
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
  assert.deepEqual(await f.read(IDS[0]), { controllerAddress: CONTROLLER, orderId: ORDER });
});

test('mainnet a lost reply after the OPS transaction recovers the committed allocation', async t => {
  const f = fixture(t);
  const interrupted = d1Database(f.database, undefined, () => { throw new Error('reply lost'); });
  assert.deepEqual(await activateDmxPaidAllocation(interrupted, proof(), NOW), { activated: 0, alreadyActivated: 2, cardIds: IDS.slice(0, 2) });
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
});

test('mainnet a credential race rolls back every activation in the order', async t => {
  const f = fixture(t);
  let changed = false;
  const racing = d1Database(f.database, undefined, undefined, undefined, () => {
    if (changed) return;
    changed = true;
    f.database.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=? WHERE token_id=?').run(NOW, IDS[1]);
  });
  await assert.rejects(activateDmxPaidAllocation(racing, proof(), NOW), /not eligible/);
  assert.deepEqual(f.counts(), { orders: 0, activations: 0 });
  assert.equal(f.database.prepare('SELECT revoked_at_ms FROM dmx_mainnet_bound_claim_codes WHERE token_id=?').get(IDS[0])!.revoked_at_ms,
    mainnetSaleRevokedAtMs(IDS[0])!);
});

test('mainnet invalid or unfinalized allocations cannot change credentials', async t => {
  const f = fixture(t);
  const before = f.rows();
  const invalid: Array<Partial<DmxPaidAllocationProof>> = [
    { chainId: 11155111 }, { finalized: false as true }, { stripeSessionId: 'cs_test_dmx' },
    { cardIds: [IDS[0], IDS[0]] }, { cardIds: [1, IDS[0]] }, { quantity: 1 },
    { collectionAddress: CONTROLLER }, { orderId: `0x${'00'.repeat(32)}` }, { blockNumber: -1 },
  ];
  for (const value of invalid) await assert.rejects(activateDmxPaidAllocation(f.db, proof(value), NOW), /Invalid finalized/);
  assert.deepEqual(f.rows(), before);
  assert.deepEqual(f.counts(), { orders: 0, activations: 0 });
});

test('mainnet conflicting order identities, duplicate token ownership and changed binding fail closed', async t => {
  const f = fixture(t);
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  for (const change of [{stripeSessionId: 'cs_live_other'}, {transactionHash: `0x${'66'.repeat(32)}`},
    {cardIds: [IDS[1], IDS[0]]}, {orderId: `0x${'77'.repeat(32)}`, stripeSessionId: 'cs_live_other'}]) {
    await assert.rejects(activateDmxPaidAllocation(f.db, proof(change), NOW + 1));
  }
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
  f.database.prepare("UPDATE dmx_mainnet_claim_batches SET status='staged',contract_address=NULL,bound_at_ms=NULL").run();
  assert.equal(await f.read(IDS[0]), null);
  await assert.rejects(activateDmxPaidAllocation(f.db, proof({orderId: `0x${'88'.repeat(32)}`, stripeSessionId: 'cs_live_last',
    cardIds: [IDS[2]], quantity: 1}), NOW), /expected sale-revoked/);
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
});

test('mainnet incomplete allocation rows and changed credential identities do not authorize claims', async t => {
  const f = fixture(t);
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  f.database.prepare('UPDATE dmx_mainnet_bound_claim_codes SET code_hash=? WHERE token_id=?').run('f'.repeat(64), IDS[0]);
  assert.equal(await f.read(IDS[0]), null);
  await assert.rejects(activateDmxPaidAllocation(f.db, proof(), NOW), /inconsistent/);
  f.database.prepare('DELETE FROM dmx_mainnet_paid_claim_activations WHERE token_id=?').run(IDS[0]);
  assert.equal(await f.read(IDS[1]), null);
});


test('mainnet requires each card original revocation timestamp and bound identity', async t => {
  const f = fixture(t);
  f.database.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=? WHERE token_id=351')
    .run(mainnetSaleRevokedAtMs(IDS[0]));
  await assert.rejects(activateDmxPaidAllocation(f.db, proof(), NOW), /expected sale-revoked/);
  assert.deepEqual(f.counts(), {orders: 0, activations: 0});
  f.database.prepare('UPDATE dmx_mainnet_bound_claim_codes SET revoked_at_ms=? WHERE token_id=351')
    .run(mainnetSaleRevokedAtMs(351));
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  assert.deepEqual(f.database.prepare('SELECT token_id, original_revoked_at_ms FROM dmx_mainnet_paid_claim_activations ORDER BY card_index').all()
    .map(row => ({...row})), IDS.slice(0,2).map(id => ({token_id: id, original_revoked_at_ms: mainnetSaleRevokedAtMs(id)})));
});

test('mainnet batch identity races roll back the entire activation transaction', async t => {
  const f = fixture(t);
  let changed = false;
  const racing = d1Database(f.database, undefined, undefined, undefined, () => {
    if (changed) return;
    changed = true;
    f.database.prepare("UPDATE dmx_mainnet_claim_batches SET status='staged',contract_address=NULL,bound_at_ms=NULL").run();
  });
  await assert.rejects(activateDmxPaidAllocation(racing, proof(), NOW), /identity does not match/);
  assert.deepEqual(f.counts(), {orders: 0, activations: 0});
  assert.equal(f.rows().filter(row => row.revoked_at_ms !== null).length, 499);
});


test('mainnet reserve policy pins the original stored timestamps from both revocation batches', () => {
  assert.equal(DMX_MAINNET_CLAIM_FENCE_IDS.length, 499);
  assert.equal(mainnetSaleRevokedAtMs(351), 1795957345633);
  for (const id of DMX_MAINNET_CLAIM_FENCE_IDS.filter(id => id !== 351)) {
    assert.equal(mainnetSaleRevokedAtMs(id), 1795871078186);
  }
  assert.equal(mainnetSaleRevokedAtMs(1), null);
});

test('legacy paid NFC credentials retain their original proof after the active controller changes', async t => {
  const f = fixture(t);
  const v2 = proof();
  const v3 = proof({controllerAddress: `0x${'66'.repeat(20)}`, orderId: `0x${'77'.repeat(32)}`, stripeSessionId: 'cs_live_v3',
    transactionHash: `0x${'88'.repeat(32)}`, cardIds: [IDS[2]], quantity: 1});
  await activateDmxPaidAllocation(f.db, v2, NOW);
  await activateDmxPaidAllocation(f.db, v3, NOW + 1);
  assert.equal((await activateDmxPaidAllocation(f.db, v2, NOW + 2)).alreadyActivated, 2);
  assert.deepEqual(await f.read(IDS[0]), {controllerAddress: v2.controllerAddress, orderId: v2.orderId});
  assert.deepEqual(await f.read(IDS[2]), {controllerAddress: v3.controllerAddress, orderId: v3.orderId});
  await assert.rejects(activateDmxPaidAllocation(f.db, {...v2, controllerAddress: v3.controllerAddress,
    quantity: 1, cardIds: [DMX_MAINNET_CLAIM_FENCE_IDS[4]]}, NOW + 3));
  await assert.rejects(activateDmxPaidAllocation(f.db, {...v3, orderId: v2.orderId, stripeSessionId: 'cs_live_retry',
    cardIds: [IDS[0]]}, NOW + 3));
  assert.deepEqual(f.counts(), {orders: 2, activations: 3});
  assert.equal(await f.read(DMX_MAINNET_CLAIM_FENCE_IDS[4]), null);
});
