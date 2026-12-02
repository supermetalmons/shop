import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_REVOKED_AT_MS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { activateDmxPaidAllocation, readDmxPaidClaimActivation, type DmxPaidAllocationProof } from '../src/dmxPaidClaimActivation.ts';
import { readTarotPaidActivationIds } from '../../../../scripts/tarot/claimLinks.ts';
import { d1Database } from './commerceD1Harness.ts';

const CONTROLLER = `0x${'22'.repeat(20)}`;
const ORDER = `0x${'33'.repeat(32)}`;
const IDS = DMX_CLAIM_FENCE_IDS.slice(0, 3);
const NOW = DMX_SEPOLIA_SALE_REVOKED_AT_MS + 1_000;
const proof = (overrides: Partial<DmxPaidAllocationProof> = {}): DmxPaidAllocationProof => ({
  chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: CONTROLLER,
  orderId: ORDER, stripeSessionId: 'cs_test_dmx', quantity: 2, cardIds: IDS.slice(0, 2),
  transactionHash: `0x${'44'.repeat(32)}`, blockNumber: 123, blockHash: `0x${'55'.repeat(32)}`, finalized: true,
  ...overrides,
});

function fixture(t: TestContext) {
  const database = new DatabaseSync(':memory:');
  t.after(() => database.close());
  for (const name of ['0014_tarot_claim_codes.sql', '0017_dmx_sepolia_retirement.sql', '0018_dmx_paid_claim_activations.sql']) {
    database.exec(readFileSync(`cloud/workers/api/ops-migrations/${name}`, 'utf8'));
  }
  const insert = database.prepare('INSERT INTO tarot_claim_codes VALUES(11155111,?,?,?,?,?)');
  for (let id = 1; id <= 777; id++) insert.run(DMX_CLAIM_FENCE.collection, id,
    id.toString(16).padStart(64, '0'), 1, DMX_CLAIM_FENCE_IDS.includes(id) ? DMX_SEPOLIA_SALE_REVOKED_AT_MS : null);
  const db = d1Database(database);
  const rows = () => database.prepare('SELECT * FROM tarot_claim_codes ORDER BY token_id').all().map(row => ({...row}));
  const counts = () => ({
    orders: database.prepare('SELECT count(*) AS n FROM dmx_paid_claim_allocations').get()!.n,
    activations: database.prepare('SELECT count(*) AS n FROM dmx_paid_claim_activations').get()!.n,
  });
  const read = (tokenId: number) => readDmxPaidClaimActivation(db, {
    chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection, tokenId,
  });
  return { database, db, rows, counts, read };
}

test('paid allocation activates only its original credentials and retains every identity field', async t => {
  const f = fixture(t);
  const before = f.rows();
  assert.equal(await f.read(IDS[0]), null);
  assert.deepEqual(await activateDmxPaidAllocation(f.db, proof(), NOW), { activated: 2, alreadyActivated: 0, cardIds: IDS.slice(0, 2) });
  assert.deepEqual(f.rows(), before.map(row => IDS.slice(0, 2).includes(Number(row.token_id)) ? {...row, revoked_at_ms: null} : row));
  assert.deepEqual(await f.read(IDS[0]), { controllerAddress: CONTROLLER, orderId: ORDER });
  assert.equal(await f.read(IDS[2]), null);
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
  assert.deepEqual([...readTarotPaidActivationIds(11155111, DMX_CLAIM_FENCE.collection, {
    query: sql => f.database.prepare(sql).all(),
  })], IDS.slice(0, 2));
});

test('replaying a completed allocation never reverses a later manual revocation', async t => {
  const f = fixture(t);
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  f.database.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=? WHERE token_id=?').run(NOW + 10, IDS[0]);
  const before = f.rows();
  assert.deepEqual(await activateDmxPaidAllocation(f.db, proof(), NOW + 20), { activated: 0, alreadyActivated: 2, cardIds: IDS.slice(0, 2) });
  assert.deepEqual(f.rows(), before);
  assert.equal(await f.read(IDS[0]), null);
  assert.deepEqual(await f.read(IDS[1]), { controllerAddress: CONTROLLER, orderId: ORDER });
});

test('concurrent duplicate allocation deliveries preserve one order and one activation per card', async t => {
  const f = fixture(t);
  await Promise.all([activateDmxPaidAllocation(f.db, proof(), NOW), activateDmxPaidAllocation(f.db, proof(), NOW + 1)]);
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
  assert.deepEqual(await f.read(IDS[0]), { controllerAddress: CONTROLLER, orderId: ORDER });
});

test('a lost reply after the OPS transaction recovers the committed allocation', async t => {
  const f = fixture(t);
  const interrupted = d1Database(f.database, undefined, () => { throw new Error('reply lost'); });
  assert.deepEqual(await activateDmxPaidAllocation(interrupted, proof(), NOW), { activated: 0, alreadyActivated: 2, cardIds: IDS.slice(0, 2) });
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
});

test('a credential race rolls back every activation in the order', async t => {
  const f = fixture(t);
  let changed = false;
  const racing = d1Database(f.database, undefined, undefined, undefined, () => {
    if (changed) return;
    changed = true;
    f.database.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=? WHERE token_id=?').run(NOW, IDS[1]);
  });
  await assert.rejects(activateDmxPaidAllocation(racing, proof(), NOW), /not eligible/);
  assert.deepEqual(f.counts(), { orders: 0, activations: 0 });
  assert.equal(f.database.prepare('SELECT revoked_at_ms FROM tarot_claim_codes WHERE token_id=?').get(IDS[0])!.revoked_at_ms,
    DMX_SEPOLIA_SALE_REVOKED_AT_MS);
});

test('invalid or unfinalized allocations cannot change credentials', async t => {
  const f = fixture(t);
  const before = f.rows();
  const invalid: Array<Partial<DmxPaidAllocationProof>> = [
    { chainId: 1 as 11155111 }, { finalized: false as true }, { stripeSessionId: 'cs_live_dmx' },
    { cardIds: [IDS[0], IDS[0]] }, { cardIds: [1, IDS[0]] }, { quantity: 1 },
    { collectionAddress: CONTROLLER }, { orderId: `0x${'00'.repeat(32)}` }, { blockNumber: -1 },
  ];
  for (const value of invalid) await assert.rejects(activateDmxPaidAllocation(f.db, proof(value), NOW), /Invalid finalized/);
  assert.deepEqual(f.rows(), before);
  assert.deepEqual(f.counts(), { orders: 0, activations: 0 });
});

test('conflicting order identities, duplicate token ownership and retirement fail closed', async t => {
  const f = fixture(t);
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  for (const change of [{stripeSessionId: 'cs_test_other'}, {transactionHash: `0x${'66'.repeat(32)}`},
    {cardIds: [IDS[1], IDS[0]]}, {orderId: `0x${'77'.repeat(32)}`, stripeSessionId: 'cs_test_other'}]) {
    await assert.rejects(activateDmxPaidAllocation(f.db, proof(change), NOW + 1));
  }
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
  f.database.prepare('INSERT INTO dmx_retired_sepolia_deployments VALUES(11155111,?,?,?)')
    .run(DMX_CLAIM_FENCE.collection, CONTROLLER, NOW);
  assert.equal(await f.read(IDS[0]), null);
  await assert.rejects(activateDmxPaidAllocation(f.db, proof({orderId: `0x${'88'.repeat(32)}`, stripeSessionId: 'cs_test_last',
    cardIds: [IDS[2]], quantity: 1}), NOW), /not eligible/);
  assert.deepEqual(f.counts(), { orders: 1, activations: 2 });
});

test('incomplete allocation rows and changed credential identities do not authorize claims', async t => {
  const f = fixture(t);
  await activateDmxPaidAllocation(f.db, proof(), NOW);
  f.database.prepare('UPDATE tarot_claim_codes SET code_hash=? WHERE token_id=?').run('f'.repeat(64), IDS[0]);
  assert.equal(await f.read(IDS[0]), null);
  await assert.rejects(activateDmxPaidAllocation(f.db, proof(), NOW), /inconsistent/);
  f.database.prepare('DELETE FROM dmx_paid_claim_activations WHERE token_id=?').run(IDS[0]);
  assert.equal(await f.read(IDS[1]), null);
});
