import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { DMX_MAINNET_STRIPE_DROP_ID, DMX_STRIPE_DROP_ID } from '../../../../shared/ethereum/dmxStripe.ts';
import { createStripeCheckoutFulfillmentJobV1, isExactStripeCheckoutFulfillmentJobV1,
  type StripeCheckoutFulfillmentJobV1 } from '../../../../shared/stripeCheckoutFulfillmentJob.ts';
import { dmxAllocationOrderId, type DmxStripeAllocationInput, type DmxStripeAllocationProof } from '../src/dmxStripeAllocation.ts';
import { DmxStripeAllocationStore, type DmxAllocationSql, type DmxAllocationJob } from '../src/dmxStripeAllocationStore.ts';
import { DmxStripeAllocator, type DmxAllocationChain, type DmxAllocationInspection } from '../src/dmxStripeAllocator.ts';
import { EthereumApiError } from '../src/ethereumError.ts';

const payer = `0x${'12'.repeat(20)}`;
const input = (id = 1): DmxStripeAllocationInput => ({
  chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection, controllerAddress: `0x${'34'.repeat(20)}`,
  sessionId: `cs_test_dmx_${id}`, quantity: 2,
});
const proof = (job: DmxAllocationJob): DmxStripeAllocationProof => ({
  orderId: job.orderId, cardIds: DMX_CLAIM_FENCE_IDS.slice(0, job.quantity),
  transactionHash: job.signed?.transactionHash ?? `0x${'ab'.repeat(32)}`, blockNumber: 100, blockHash: `0x${'cd'.repeat(32)}`,
});

function fixture(t: TestContext) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const sql: DmxAllocationSql = { exec<T extends Record<string, string | number | null>>(query: string, ...bindings: Array<string | number | null>) {
    const statement = db.prepare(query);
    const result = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => result as T[] };
  } };
  const atomic = <T>(fn: () => T) => {
    db.exec('BEGIN IMMEDIATE');
    try { const value = fn(); db.exec('COMMIT'); return value; }
    catch (error) { db.exec('ROLLBACK'); throw error; }
  };
  const reopenStore = () => new DmxStripeAllocationStore(sql, atomic);
  const store = reopenStore();
  let now = 2_000_000_000_000;
  let nonce = '0';
  let broadcastFailure = false;
  let activationFailure = false;
  let prepareFailure: Error | null = null;
  let recovered: DmxAllocationInspection | null = null;
  const receipts = new Map<string, DmxAllocationInspection>();
  const signed: DmxAllocationJob[] = [];
  const broadcasts: DmxAllocationJob[] = [];
  const activated: DmxAllocationJob[] = [];
  const alarms: number[] = [];
  const chain: DmxAllocationChain = {
    address: () => payer,
    nonce: async () => ({ latest: nonce, pending: nonce }),
    recover: async () => recovered,
    async prepare(job, next) {
      if (prepareFailure) throw prepareFailure;
      signed.push(job);
      return { rawTransaction: `0x02${next.padStart(4, '0')}`, transactionHash: `0x${next.padStart(64, '0')}`,
        nonce: next, allocatorAddress: payer, maximumFeeWei: '1000' };
    },
    inspect: async job => receipts.get(job.orderId) ?? { status: 'pending', included: false },
    async broadcast(job) {
      assert.deepEqual(store.get(job.orderId)?.signed, job.signed);
      broadcasts.push(job);
      if (broadcastFailure) throw new Error('network lost');
      nonce = String(BigInt(job.signed.nonce) + 1n);
    },
    async activate(job) {
      if (activationFailure) throw new Error('OPS unavailable');
      activated.push(job);
    },
  };
  const reopen = (queue?: ConstructorParameters<typeof DmxStripeAllocator>[5]) =>
    new DmxStripeAllocator(reopenStore(), chain, async at => { alarms.push(at); }, () => now, () => {}, queue);
  return { store, chain, signed, broadcasts, activated, alarms, receipts, reopen, allocator: reopen(), db,
    reopenStore, now: () => now,
    advance: (ms = 15_000) => { now += ms; },
    setNonce: (value: string) => { nonce = value; },
    failBroadcast: (value: boolean) => { broadcastFailure = value; },
    failActivation: (value: boolean) => { activationFailure = value; },
    failPrepare: (value: Error | null) => { prepareFailure = value; },
    recover: (value: DmxAllocationInspection | null) => { recovered = value; },
  };
}

function queuedFixture(t: TestContext) {
  const f = fixture(t);
  const request = input();
  const job = createStripeCheckoutFulfillmentJobV1({ dropId: DMX_STRIPE_DROP_ID, sessionId: request.sessionId,
    stripeEventId: 'evt_dmx_paid', stripeEventType: 'checkout.session.async_payment_succeeded', enqueuedAtMs: f.now() - 1 });
  const sent: StripeCheckoutFulfillmentJobV1[] = [];
  const queue = {
    async sendBatch(messages: { body: StripeCheckoutFulfillmentJobV1 }[]) {
      for (const { body } of messages) {
        assert.ok(isExactStripeCheckoutFulfillmentJobV1(body));
        assert.deepEqual(body, { ...job, enqueuedAtMs: f.now() });
        sent.push(body);
      }
    },
  };
  return { ...f, request, job, orderId: dmxAllocationOrderId(request), sent, queue,
    allocator: f.reopen(queue), reopen: () => f.reopen(queue) };
}

test('queued allocation rejects malformed or mismatched fulfillment jobs before admission', async t => {
  const f = queuedFixture(t);
  for (const job of [
    { ...f.job, unexpected: true }, { ...f.job, enqueuedAtMs: 0 },
    { ...f.job, sessionId: input(2).sessionId }, { ...f.job, dropId: DMX_MAINNET_STRIPE_DROP_ID },
  ]) {
    await assert.rejects(f.allocator.allocate(f.request, job));
    assert.equal(f.store.get(f.orderId), null);
  }
  assert.deepEqual(f.alarms, []);
  assert.deepEqual(f.signed, []);
  assert.deepEqual(f.sent, []);
});

test('admission rolls back if the fulfillment job cannot be stored and only confirms after scheduling', async t => {
  const f = queuedFixture(t);
  f.db.exec(`CREATE TRIGGER reject_job BEFORE INSERT ON allocation_fulfillment
    BEGIN SELECT RAISE(ABORT, 'outbox unavailable'); END`);
  await assert.rejects(f.allocator.allocate(f.request, f.job), /outbox unavailable/);
  assert.equal(f.store.get(f.orderId), null);
  assert.deepEqual(f.alarms, []);
  f.db.exec('DROP TRIGGER reject_job');
  const unavailable = new DmxStripeAllocator(f.store, f.chain, async () => { throw new Error('alarm unavailable'); },
    f.now, undefined, f.queue);
  await assert.rejects(unavailable.allocate(f.request, f.job), /alarm unavailable/);
  assert.equal(f.store.hasWork(), true);
  const retry = f.reopen();
  assert.deepEqual(await retry.allocate(f.request, { ...f.job, stripeEventId: 'evt_redelivered' }),
    { status: 'pending', fulfillmentScheduled: true });
  assert.equal(f.alarms[0], f.now());
  f.recover({ status: 'allocated', proof: proof(f.store.get(f.orderId)!) });
  await retry.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.sent[0].stripeEventId, f.job.stripeEventId);
  assert.equal(f.signed.length, 0);
});

test('queued allocation defers chain work and wakes fulfillment once after activation across restarts', async t => {
  const f = queuedFixture(t);
  const recover = t.mock.method(f.chain, 'recover');
  const pending = { status: 'pending', fulfillmentScheduled: true };
  assert.deepEqual(await f.allocator.allocate(f.request, f.job), pending);
  assert.equal(f.alarms[0], f.now());
  assert.equal(f.store.get(f.orderId)?.state, 'pending');
  assert.equal(recover.mock.callCount(), 0);
  assert.equal(f.signed.length, 0);
  const resumed = f.reopen();
  assert.deepEqual(await resumed.allocate(f.request, f.job), pending);
  await resumed.tick();
  assert.equal(f.signed.length, 1);
  assert.equal(f.broadcasts.length, 1);
  f.receipts.set(f.orderId, { status: 'pending', included: true });
  f.advance();
  await resumed.tick();
  assert.deepEqual(f.sent, []);
  const result = proof(f.store.get(f.orderId)!);
  f.receipts.set(f.orderId, { status: 'allocated', proof: result });
  f.advance();
  await Promise.all([resumed.tick(), resumed.tick()]);
  assert.equal(f.sent.length, 1);
  assert.equal(f.activated.length, 1);
  const alarms = f.alarms.length;
  const restarted = f.reopen();
  assert.deepEqual(await restarted.allocate(f.request, f.job), { status: 'ready', ...result });
  assert.equal(f.alarms.length, alarms);
  await restarted.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.signed.length, 1);
  assert.equal(f.activated.length, 1);
});

test('a failed outbox send survives restart after all allocation work is terminal', async t => {
  const f = queuedFixture(t);
  const reason = 'Sold out.';
  f.failPrepare(new EthereumApiError('failed-precondition', reason));
  await f.allocator.allocate(f.request, f.job);
  const send = t.mock.method(f.queue, 'sendBatch');
  const failure = new Error('Queue unavailable');
  send.mock.mockImplementationOnce(async () => { throw failure; });
  f.alarms.length = 0;
  await assert.rejects(f.allocator.tick(), error => error === failure);
  assert.equal(f.store.get(f.orderId)?.state, 'failed');
  assert.deepEqual(f.store.unresolved(), []);
  assert.equal(f.reopenStore().hasWork(), true);
  assert.deepEqual(f.sent, []);
  assert.ok(f.alarms.length > 0);
  f.advance(f.alarms.at(-1)! - f.now());
  const resumed = f.reopen();
  await resumed.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.reopenStore().hasWork(), false);
  const alarms = f.alarms.length;
  assert.deepEqual(await resumed.allocate(f.request, f.job), { status: 'failed', reason });
  assert.equal(f.alarms.length, alarms);
  await f.reopen().tick();
  assert.equal(send.mock.callCount(), 2);
  assert.equal(f.signed.length, 0);
  assert.equal(f.activated.length, 0);
});

test('losing the outbox acknowledgement can replay the message without repeating activation', async t => {
  const f = queuedFixture(t);
  await f.allocator.allocate(f.request, f.job);
  await f.allocator.tick();
  const result = proof(f.store.get(f.orderId)!);
  f.receipts.set(f.orderId, { status: 'allocated', proof: result });
  f.db.exec(`CREATE TRIGGER reject_ack BEFORE DELETE ON allocation_fulfillment
    BEGIN SELECT RAISE(ABORT, 'acknowledgement failed'); END`);
  f.advance();
  await assert.rejects(f.allocator.tick(), /acknowledgement failed/);
  assert.equal(f.sent.length, 1);
  f.db.exec('DROP TRIGGER reject_ack');
  f.advance();
  const resumed = f.reopen();
  await resumed.tick();
  assert.equal(f.sent.length, 2);
  for (const job of f.sent) {
    assert.deepEqual(await resumed.allocate(f.request, job), { status: 'ready', ...result });
  }
  assert.equal(f.store.hasWork(), false);
  assert.equal(f.signed.length, 1);
  assert.equal(f.activated.length, 1);
});

test('allocation attention wakes fulfillment once and a later repair wakes it again without another purchase', async t => {
  const f = queuedFixture(t);
  await f.allocator.allocate(f.request, f.job);
  await f.allocator.tick();
  const result = proof(f.store.get(f.orderId)!);
  f.receipts.set(f.orderId, { status: 'allocated', proof: result });
  const activate = f.chain.activate;
  f.chain.activate = async () => { throw new EthereumApiError('failed-precondition', 'Repair credentials.'); };
  f.advance();
  await f.allocator.tick();
  assert.equal(f.sent.length, 1);
  const resumed = f.reopen();
  const attention = await resumed.allocate(f.request, f.sent[0]);
  assert.equal(attention.status, 'attention');
  assert.equal(attention.fulfillmentScheduled, true);
  f.advance();
  await resumed.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.store.get(f.orderId)?.needsAttention, true);
  f.chain.activate = activate;
  f.advance();
  await f.reopen().tick();
  assert.equal(f.sent.length, 2);
  assert.deepEqual(await resumed.allocate(f.request, f.sent[1]), { status: 'ready', ...result });
  assert.equal(f.store.get(f.orderId)?.needsAttention, false);
  assert.equal(f.activated.length, 1);
  assert.equal(f.signed.length, 1);
  assert.equal(f.broadcasts.length, 1);
});

test('a queued retry adopts a legacy pending allocation without changing its signed transaction', async t => {
  const f = queuedFixture(t);
  assert.deepEqual(await f.allocator.allocate(f.request), { status: 'pending' });
  const original = f.store.get(f.orderId)!;
  assert.ok(original.signed);
  f.db.exec('DROP TABLE allocation_fulfillment');
  const upgraded = f.reopen();
  assert.deepEqual(await upgraded.allocate(f.request, f.job), { status: 'pending', fulfillmentScheduled: true });
  assert.deepEqual(f.store.get(f.orderId)?.signed, original.signed);
  f.receipts.set(f.orderId, { status: 'allocated', proof: proof(original) });
  f.advance();
  await upgraded.tick();
  assert.equal(f.sent.length, 1);
  assert.equal(f.signed.length, 1);
  assert.equal(f.activated.length, 1);
});

test('repeated paid jobs sign once, stay pending before finality, then activate exactly their allocation', async t => {
  const f = fixture(t);
  const request = input();
  assert.deepEqual(await f.allocator.allocate(request), { status: 'pending' });
  assert.deepEqual(await f.allocator.allocate(request), { status: 'pending' });
  assert.equal(f.signed.length, 1);
  const orderId = dmxAllocationOrderId(request);
  f.receipts.set(orderId, { status: 'pending', included: true });
  f.advance(); await f.allocator.tick();
  assert.equal(f.activated.length, 0);
  const result = proof(f.store.get(orderId)!);
  f.receipts.set(orderId, { status: 'allocated', proof: result });
  f.advance(); await f.allocator.tick();
  assert.deepEqual(await f.allocator.allocate(request), { status: 'ready', ...result });
  assert.equal(f.activated.length, 1);
  assert.equal(f.signed.length, 1);
});

test('a paid sold-out order fails without a partial allocation or activation', async t => {
  const f = fixture(t);
  f.failPrepare(new EthereumApiError('failed-precondition', 'Sold out; manual review required.'));
  assert.deepEqual(await f.allocator.allocate(input()), { status: 'failed', reason: 'Sold out; manual review required.' });
  assert.equal(f.signed.length, 0);
  assert.equal(f.activated.length, 0);
  f.failPrepare(null);
  assert.equal((await f.allocator.allocate(input())).status, 'failed');
});

test('an unknown broadcast blocks another nonce and resumes the same signed bytes after restart', async t => {
  const f = fixture(t);
  f.failBroadcast(true);
  await f.allocator.allocate(input());
  await f.allocator.allocate(input(2));
  assert.equal(f.signed.length, 1);
  const original = f.broadcasts[0].signed;
  f.failBroadcast(false); f.advance(30_000);
  await f.reopen().tick();
  assert.deepEqual(f.broadcasts[1].signed, original);
  assert.equal(f.signed.length, 2);
  assert.equal(f.signed[1].sessionId, 'cs_test_dmx_2');
});

test('an OPS failure resumes finalized activation without the signing key or buying again', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  const orderId = dmxAllocationOrderId(input());
  const result = proof(f.store.get(orderId)!);
  f.receipts.set(orderId, { status: 'allocated', proof: result });
  f.failActivation(true); f.advance(); await f.allocator.tick();
  assert.equal(f.store.get(orderId)?.state, 'allocated');
  assert.equal(f.store.get(orderId)?.needsAttention, false);
  assert.deepEqual(await f.allocator.allocate(input()), { status: 'pending' });
  f.chain.address = () => { throw new Error('The allocation signing key is unavailable.'); };
  f.failActivation(false); f.advance(); await f.reopen().tick();
  assert.equal(f.activated.length, 1);
  assert.deepEqual(f.activated[0].proof, result);
  assert.equal(f.signed.length, 1);
});

test('payment identity cannot be replayed with a different quantity or deployment', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  await assert.rejects(f.allocator.allocate({ ...input(), quantity: 3 }), /another DMX allocation/);
  await assert.rejects(f.allocator.allocate({ ...input(), controllerAddress: `0x${'56'.repeat(20)}` }), /another DMX allocation/);
  assert.equal(f.signed.length, 1);
});

test('a finalized failed transaction needs manual review and never activates cards', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  const orderId = dmxAllocationOrderId(input());
  f.receipts.set(orderId, { status: 'failed', reason: 'Allocation reverted.' });
  f.advance(); await f.allocator.tick();
  assert.deepEqual(await f.allocator.allocate(input()), { status: 'failed', reason: 'Allocation reverted.' });
  assert.equal(f.activated.length, 0);
  assert.equal(f.signed.length, 1);
});

test('unknown nonce activity prevents signing rather than taking a new nonce', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  f.setNonce('4');
  await f.allocator.allocate(input(2));
  assert.equal(f.signed.length, 1);
  assert.equal(f.store.get(dmxAllocationOrderId(input(2)))?.state, 'pending');
});

test('a rotated allocator cannot sign new jobs while the previous account has an unresolved transaction', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  const original = f.store.get(dmxAllocationOrderId(input()))!.signed;
  f.chain.address = () => `0x${'56'.repeat(20)}`;
  assert.deepEqual(await f.reopen().allocate(input(2)), { status: 'pending' });
  f.advance();
  await f.reopen().tick();
  assert.equal(f.signed.length, 1);
  assert.deepEqual(f.store.get(dmxAllocationOrderId(input()))!.signed, original);
  assert.equal(f.store.get(dmxAllocationOrderId(input(2)))!.signed, null);
  assert.equal(f.store.account()!.address, payer);
});

test('a recovered onchain allocation is activated without signing another transaction', async t => {
  const f = fixture(t);
  const job = f.store.admit(input(), 1);
  const recovered = proof(job);
  f.recover({ status: 'allocated', proof: recovered });
  assert.deepEqual(await f.allocator.allocate(input()), { status: 'ready', ...recovered });
  assert.equal(f.signed.length, 0);
  assert.equal(f.activated.length, 1);
});

test('allocator storage upgrades preserve signed transactions and nonce reservations', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  const orderId = dmxAllocationOrderId(input());
  const original = f.store.get(orderId)!;
  const account = f.store.account();
  f.db.exec('ALTER TABLE allocation_jobs DROP COLUMN needs_attention');
  f.db.exec('ALTER TABLE allocation_jobs DROP COLUMN recovery_json');
  const upgraded = f.reopenStore();
  assert.deepEqual(upgraded.get(orderId), original);
  assert.deepEqual(upgraded.account(), account);
  assert.equal(upgraded.get(orderId)!.needsAttention, false);
  assert.equal(upgraded.get(orderId)!.recovery, null);
});

test('temporary retry errors preserve the original actionable activation problem', async t => {
  const f = fixture(t);
  await f.allocator.allocate(input());
  const orderId = dmxAllocationOrderId(input());
  const result = proof(f.store.get(orderId)!);
  f.receipts.set(orderId, { status: 'allocated', proof: result });
  f.chain.activate = async () => { throw new EthereumApiError('failed-precondition', 'The allocation credentials require repair.'); };
  f.advance(); await f.allocator.tick();
  const attention = await f.allocator.allocate(input());
  assert.deepEqual(attention, { status: 'attention', reason: 'The allocation credentials require repair.' });
  f.chain.activate = async () => { throw new Error('OPS temporarily unavailable'); };
  f.advance(); await f.reopen().tick();
  assert.deepEqual(await f.allocator.allocate(input()), attention);
  assert.deepEqual(f.store.get(orderId)!.proof, result);
  assert.equal(f.store.get(orderId)!.state, 'allocated');
});

test('the private drain snapshot covers the entire journal including failures and never returns signed bytes', t => {
  const f = fixture(t);
  f.store.pinAccount(payer);
  for (let i = 0; i < 68; i++) {
    const job = f.store.admit(input(i), i);
    if (i === 64) f.store.error(job.orderId, 'failed', i, true);
    if (i === 65) f.store.allocated(job.orderId, proof(job), i);
    if (i === 66) f.store.persistSigned(job.orderId, {rawTransaction: 'private', allocatorAddress: payer, nonce: '4',
      maximumFeeWei: '3', transactionHash: 'pending'}, i);
    if (i === 67) {
      f.store.allocated(job.orderId, proof(job), i);
      f.store.ready(job.orderId, i);
    }
  }
  const snapshot = f.store.drainSnapshot(payer);
  assert.equal(snapshot.nextNonce, '5');
  assert.equal(snapshot.unresolved, 67);
  assert.equal(snapshot.orders.length, 1);
  assert.equal(snapshot.orders[0].sessionId, input(67).sessionId);
  assert.ok(!JSON.stringify(snapshot).includes('private'));
  assert.throws(() => f.store.drainSnapshot('another'), /allocator changed/);
});

test('private V3 funding reserves one allocator nonce, survives restart, and leaves the next allocation usable', async t => {
  const {loadApiWorkerIndex} = await import('./cloudflareWorkersTestLoader.ts');
  const {DmxMainnetMaintenance, DmxStripeAllocatorObject} = await loadApiWorkerIndex();
  const {privateKeyToAccount} = await import('viem/accounts');
  const {keccak256} = await import('viem');
  const {default: deployment} = await import('../../../../releases/dmx-sale-mainnet-v2/deployment.json', {with: {type: 'json'}});
  const signer = privateKeyToAccount('0x0101010101010101010101010101010101010101010101010101010101010101');
  const address = signer.address.toLowerCase();
  const terms = {type: 'eip1559' as const, chainId: 1, nonce: 5, gas: 21_000n, maxFeePerGas: 2_000_000_000n,
    maxPriorityFeePerGas: 200_000_000n, value: 10_000_000_000_000_000n, to: deployment.controllerOwner as `0x${string}`};
  const rawTransaction = await signer.signTransaction(terms);
  const expected = {hash: keccak256(rawTransaction), nonce: 5};
  const f = fixture(t);
  f.db.exec(`INSERT INTO allocation_account VALUES(1,'${address}','5')`);
  let calls = 0;
  const target = {chainId: 1, store: f.store, chain: {address: () => address, checkV3Funding: async (nonce: number, amount: bigint) => {
    calls++;
    assert.equal(nonce, 5);
    assert.equal(amount, 30_042_000_000_000_000n);
  }}};
  const rpc = new DmxMainnetMaintenance({} as ExecutionContext, {
    DMX_STRIPE_ALLOCATOR: {getByName: (name: string) => {
      assert.equal(name, 'dmx-stripe:1');
      return {reserveV3Funding: (request: unknown) => Reflect.apply(DmxStripeAllocatorObject.prototype.reserveV3Funding, target, [request])};
    }},
  } as unknown as Env);
  assert.deepEqual(await rpc.reserveV3Funding({rawTransaction}), expected);
  target.store = f.reopenStore();
  assert.deepEqual(await rpc.reserveV3Funding({rawTransaction}), expected);
  assert.equal(calls, 1);
  assert.deepEqual(target.store.account(), {address, nextNonce: '6'});
  assert.deepEqual({...f.db.prepare('SELECT * FROM v3_funding').get()}, {singleton: 1, nonce: '5', transaction_hash: expected.hash});
  await assert.rejects(rpc.reserveV3Funding({rawTransaction: await signer.signTransaction({...terms, value: 1n})}), /different V3 transfer/);
  target.chainId = 11155111;
  await assert.rejects(rpc.reserveV3Funding({rawTransaction}), /mainnet/);
  const order = target.store.admit(input(), 1);
  target.store.persistSigned(order.orderId, {nonce: '6', allocatorAddress: address, rawTransaction: '0x02',
    transactionHash: 'nextJob', maximumFeeWei: '2'}, 2);
  assert.equal(target.store.account()?.nextNonce, '7');
  target.chainId = 1;
  assert.deepEqual(await rpc.reserveV3Funding({rawTransaction}), expected);
  assert.equal(target.store.account()?.nextNonce, '7');
});

test('V3 funding rejects allocator races and every unresolved state without advancing the nonce', t => {
  for (const state of ['pending', 'allocated', 'failed', 'changedNonce', 'changedAccount', 'insertError']) {
    const f = fixture(t);
    f.db.exec(`INSERT INTO allocation_account VALUES(1,'${payer}','5')`);
    if (state === 'changedNonce') f.db.exec("UPDATE allocation_account SET next_nonce='6'");
    else if (state === 'changedAccount') f.db.exec("UPDATE allocation_account SET address='other'");
    else if (state === 'insertError') f.db.exec("CREATE TRIGGER fail BEFORE INSERT ON v3_funding BEGIN SELECT RAISE(ABORT,'fail'); END");
    else {
      const job = f.store.admit(input(), 1);
      if (state === 'allocated') f.store.allocated(job.orderId, proof(job), 2);
      if (state === 'failed') f.store.error(job.orderId, 'manual review', 2, true);
    }
    const before = f.store.account();
    assert.throws(() => f.store.reserveV3Funding(payer, 'hash', 5));
    assert.deepEqual(f.store.account(), before);
    assert.equal(f.store.fundingReserved('hash', 5), false);
  }
});
