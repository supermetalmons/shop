import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import test, { type TestContext } from 'node:test';
import { keccak256, parseTransaction, toHex, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { encodeAbi, encodeCall } from '../../../../shared/ethereum/abi.ts';
import { DMX_CLAIM_FENCE, DMX_CLAIM_FENCE_IDS, DMX_SEPOLIA_SALE_REVOKED_AT_MS } from '../../../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { dmxAllocationOrderId, type DmxStripeAllocationInput } from '../src/dmxStripeAllocation.ts';
import { createDmxAllocationChain, validateDmxAllocationTransaction, type DmxAllocationEnvironment } from '../src/dmxStripeAllocationChain.ts';
import { DmxStripeAllocationStore, type DmxAllocationJob, type DmxAllocationSignedTransaction, type DmxAllocationSql } from '../src/dmxStripeAllocationStore.ts';
import { DmxStripeAllocator } from '../src/dmxStripeAllocator.ts';
import { d1Database } from './commerceD1Harness.ts';

const SECRET = `0x${'01'.repeat(32)}` as Hex;
const ACCOUNT = privateKeyToAccount(SECRET);
const CONTROLLER = `0x${'22'.repeat(20)}`;
const IDS = DMX_CLAIM_FENCE_IDS.slice(0, 2);
const INPUT: DmxStripeAllocationInput = { chainId: 11155111, collectionAddress: DMX_CLAIM_FENCE.collection,
  controllerAddress: CONTROLLER, sessionId: 'cs_test_chain_payment', quantity: 2 };
const ORDER_ID = dmxAllocationOrderId(INPUT);
const TOPIC = keccak256(toHex('PaidOrderAllocated(bytes32,uint256[])'));
const HEIGHT = 100;
const hash = (height: number) => `0x${height.toString(16).padStart(64, '0')}`;
const job = (): DmxAllocationJob => ({ ...INPUT, orderId: ORDER_ID, state: 'pending', signed: null, proof: null,
  broadcastAccepted: false, lastBroadcastAt: null, lastCheckedAt: null, error: null, needsAttention: false, recovery: null });

type RpcCall = { id: number; method: string; params: unknown[] };
type Log = Record<string, unknown>;

function fixture(context: TestContext) {
  const database = new DatabaseSync(':memory:');
  context.after(() => database.close());
  for (const name of ['0014_tarot_claim_codes.sql', '0017_dmx_sepolia_retirement.sql', '0018_dmx_paid_claim_activations.sql']) {
    database.exec(readFileSync(`cloud/workers/api/ops-migrations/${name}`, 'utf8'));
  }
  const insert = database.prepare('INSERT INTO tarot_claim_codes VALUES(11155111,?,?,?,?,?)');
  for (const id of [...IDS, DMX_CLAIM_FENCE_IDS[2]]) {
    insert.run(DMX_CLAIM_FENCE.collection, id, id.toString(16).padStart(64, '0'), 1, DMX_SEPOLIA_SALE_REVOKED_AT_MS);
  }
  const db = d1Database(database);
  const state = {
    chainId: 11155111, latest: HEIGHT + 2, finalized: HEIGHT - 1, remaining: 10n,
    operator: ACCOUNT.address.toLowerCase(), saleOpen: true, nonce: 0n, pendingNonce: 0n, finalizedNonce: 0n,
    gasEstimate: 100_000n, baseFeePerGas: 1_000_000_000n, priorityFeePerGas: 100_000_000n,
    balance: 10n ** 18n, cards: [] as number[], mapping: ORDER_ID,
    receipt: null as Record<string, unknown> | null, logs: [] as Log[],
    canonicalHash: hash(HEIGHT), broadcastResult: null as string | null, alreadyKnown: false,
    finalizedHash: null as string | null, finalizedRemaining: null as bigint | null,
    logBlockRangeLimit: null as number | null, logFailures: 0, allocationBlock: HEIGHT,
    blockHashes: new Map<number, string>(),
    onFinalizedRead: null as (() => void) | null,
    onRpc: null as ((call: RpcCall) => void) | null,
  };
  const calls: RpcCall[] = [];
  const broadcasts: string[] = [];
  const values = new Map<string, () => string>([
    [encodeCall('collection()', [], []), () => encodeAbi(['address'], [DMX_CLAIM_FENCE.collection])],
    [encodeCall('allocationOperator()', [], []), () => encodeAbi(['address'], [state.operator])],
    [encodeCall('remaining()', [], []), () => encodeAbi(['uint256'], [state.remaining])],
    [encodeCall('saleOpen()', [], []), () => encodeAbi(['bool'], [state.saleOpen])],
    [encodeCall('allocatedCards(bytes32)', ['bytes32'], [ORDER_ID]), () => encodeAbi(['uint256[]'], [state.cards])],
    ...DMX_CLAIM_FENCE_IDS.slice(0, 3).map(id => [encodeCall('allocationOrderOf(uint256)', ['uint256'], [id]),
      () => encodeAbi(['bytes32'], [state.mapping])] as [string, () => string]),
  ]);
  const respond = (call: RpcCall): unknown => {
    calls.push(call);
    state.onRpc?.(call);
    if (call.method === 'eth_chainId') return `0x${state.chainId.toString(16)}`;
    if (call.method === 'eth_call') {
      const transaction = call.params[0] as { data: string; to: string };
      assert.equal(transaction.to, CONTROLLER);
      const reference = call.params[1] as { blockHash?: string } | string;
      if (typeof reference === 'object' && reference.blockHash) {
        const height = reference.blockHash === state.canonicalHash ? HEIGHT : Number(BigInt(reference.blockHash));
        if (transaction.data === encodeCall('allocatedCards(bytes32)', ['bytes32'], [ORDER_ID]) && height < state.allocationBlock) {
          return encodeAbi(['uint256[]'], [[]]);
        }
        if (transaction.data === encodeCall('remaining()', [], [])) return encodeAbi(['uint256'], [state.finalizedRemaining ?? state.remaining]);
      }
      const value = values.get(transaction.data);
      assert.ok(value, `Unexpected selector: ${transaction.data.slice(0, 10)}`);
      return value();
    }
    if (call.method === 'eth_feeHistory') return {
      baseFeePerGas: Array.from({ length: 2 }, () => `0x${state.baseFeePerGas.toString(16)}`),
      reward: [[`0x${state.priorityFeePerGas.toString(16)}`]],
    };
    if (call.method === 'eth_getBalance') return `0x${state.balance.toString(16)}`;
    if (call.method === 'eth_estimateGas') return `0x${state.gasEstimate.toString(16)}`;
    if (call.method === 'eth_getTransactionCount') return `0x${(typeof call.params[1] === 'object'
      ? state.finalizedNonce : call.params[1] === 'pending' ? state.pendingNonce : state.nonce).toString(16)}`;
    if (call.method === 'eth_getTransactionReceipt') return state.receipt;
    if (call.method === 'eth_getLogs') {
      const query = call.params[0] as { fromBlock: string; toBlock: string };
      return state.logs.filter(log => Number(BigInt(String(log.blockNumber))) >= Number(BigInt(query.fromBlock)) &&
        Number(BigInt(String(log.blockNumber))) <= Number(BigInt(query.toBlock)));
    }
    if (call.method === 'eth_getBlockByNumber') {
      if (call.params[0] === 'finalized') state.onFinalizedRead?.();
      const height = call.params[0] === 'finalized' ? state.finalized : call.params[0] === 'latest' ? state.latest : Number(BigInt(String(call.params[0])));
      return { number: `0x${height.toString(16)}`, hash: call.params[0] === 'finalized' && state.finalizedHash
        ? state.finalizedHash : state.blockHashes.get(height) ?? (height === HEIGHT ? state.canonicalHash : hash(height)) };
    }
    if (call.method === 'eth_sendRawTransaction') {
      const raw = String(call.params[0]);
      broadcasts.push(raw);
      state.pendingNonce = 1n;
      return state.broadcastResult ?? keccak256(raw as Hex);
    }
    throw new Error(`Unexpected RPC: ${call.method}`);
  };
  const providerFetch: typeof fetch = async (_url, init) => {
    const payload: RpcCall | RpcCall[] = JSON.parse(String(init?.body));
    const wrap = (call: RpcCall) => {
      const result = respond(call);
      if (call.method === 'eth_getLogs' && state.logFailures > 0) {
        state.logFailures--;
        return { jsonrpc: '2.0', id: call.id, error: { code: -32603, message: 'internal error' } };
      }
      if (call.method === 'eth_getLogs' && state.logBlockRangeLimit !== null) {
        const query = call.params[0] as { fromBlock: string; toBlock: string };
        if (BigInt(query.toBlock) - BigInt(query.fromBlock) + 1n > BigInt(state.logBlockRangeLimit)) {
          return { jsonrpc: '2.0', id: call.id, error: { code: -32602, message: 'block range limit exceeded' } };
        }
      }
      return call.method === 'eth_sendRawTransaction' && state.alreadyKnown
        ? { jsonrpc: '2.0', id: call.id, error: { code: -32000, message: 'already known' } }
        : { jsonrpc: '2.0', id: call.id, result };
    };
    return new Response(JSON.stringify(Array.isArray(payload) ? payload.map(wrap) : wrap(payload)), {
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const env: DmxAllocationEnvironment = { OPS_DB: db, ALCHEMY_MI_NOTE_API_KEY: 'test-key',
    ETHEREUM_TAROT_SEPOLIA_CONTRACT_ADDRESS: DMX_CLAIM_FENCE.collection, ETHEREUM_DMX_SEPOLIA_SALE_ADDRESS: CONTROLLER,
    ETHEREUM_DMX_SEPOLIA_SALE_DEPLOYMENT_BLOCK: '1', ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET: SECRET,
  };
  const reopenChain = () => createDmxAllocationChain(env, { fetch: providerFetch });
  const chain = reopenChain();
  const event = (signed: DmxAllocationSignedTransaction, changes: Log = {}): Log => ({ address: CONTROLLER,
    topics: [TOPIC, ORDER_ID], data: encodeAbi(['uint256[]'], [IDS]), transactionHash: signed.transactionHash,
    blockNumber: `0x${HEIGHT.toString(16)}`, blockHash: hash(HEIGHT), ...changes });
  const include = (signed: DmxAllocationSignedTransaction, changes: Record<string, unknown> = {}) => {
    const log = event(signed);
    state.cards = [...IDS];
    state.logs = [log];
    state.receipt = { transactionHash: signed.transactionHash, from: signed.allocatorAddress, to: CONTROLLER,
      blockNumber: `0x${HEIGHT.toString(16)}`, blockHash: hash(HEIGHT), status: '0x1', logs: [log], ...changes };
  };
  const counts = () => ({
    orders: database.prepare('SELECT count(*) AS n FROM dmx_paid_claim_allocations').get()!.n,
    active: database.prepare('SELECT count(*) AS n FROM tarot_claim_codes WHERE revoked_at_ms IS NULL').get()!.n,
  });
  const sql: DmxAllocationSql = { exec<T extends Record<string, string | number | null>>(query: string, ...bindings: Array<string | number | null>) {
    const statement = database.prepare(query);
    const result = statement.columns().length ? statement.all(...bindings) : (statement.run(...bindings), []);
    return { toArray: () => result as T[] };
  } };
  const atomic = <T>(action: () => T) => {
    database.exec('BEGIN IMMEDIATE');
    try { const value = action(); database.exec('COMMIT'); return value; }
    catch (error) { database.exec('ROLLBACK'); throw error; }
  };
  return { chain, env, reopenChain, state, calls, broadcasts, event, include, counts, database,
    reopenStore: () => new DmxStripeAllocationStore(sql, atomic) };
}

test('DMX prepared raw transaction binds network, controller, order, quantity, nonce, signer and maximum fee', async context => {
  const f = fixture(context);
  const pending = job();
  const signed = await f.chain.prepare(pending, '0', '0');
  const data = encodeCall('allocatePaidOrder(bytes32,uint256)', ['bytes32', 'uint256'], [ORDER_ID, 2]);
  assert.equal(await validateDmxAllocationTransaction({ ...pending, signed }), data);
  const parsed = parseTransaction(signed.rawTransaction as Hex);
  assert.equal(parsed.chainId, 11155111);
  assert.equal(parsed.to?.toLowerCase(), CONTROLLER);
  assert.equal(parsed.data, data);
  assert.equal(parsed.value ?? 0n, 0n);
  assert.equal(parsed.nonce, 0);
  assert.equal(signed.transactionHash, keccak256(signed.rawTransaction as Hex));
  for (const change of [
    { chainId: 1 as 11155111 }, { controllerAddress: `0x${'33'.repeat(20)}` }, { quantity: 1 }, { orderId: hash(77) },
  ]) await assert.rejects(validateDmxAllocationTransaction({ ...pending, ...change, signed }));
  for (const change of [
    { nonce: '1' }, { maximumFeeWei: '1' }, { allocatorAddress: CONTROLLER },
    { transactionHash: hash(77) }, { rawTransaction: '0x02bad' }, { rawTransaction: '0x01abcd' },
  ]) await assert.rejects(validateDmxAllocationTransaction({ ...pending, signed: { ...signed, ...change } }));
  const paidRaw = await ACCOUNT.signTransaction({ type: 'eip1559', chainId: 11155111, to: CONTROLLER as Hex,
    nonce: 0, data: data as Hex, value: 1n, gas: parsed.gas!, maxFeePerGas: parsed.maxFeePerGas!, maxPriorityFeePerGas: parsed.maxPriorityFeePerGas! });
  await assert.rejects(validateDmxAllocationTransaction({ ...pending,
    signed: { ...signed, rawTransaction: paidRaw, transactionHash: keccak256(paidRaw) } }));
  assert.equal(f.broadcasts.length, 0);
});

test('DMX preparation refuses wrong-chain RPC, unauthorized allocator, exhausted inventory and inadequate funding', async context => {
  const f = fixture(context);
  f.state.chainId = 1;
  await assert.rejects(f.chain.prepare(job(), '0', '0'), /wrong network/);
  f.state.chainId = 11155111;
  f.state.operator = CONTROLLER;
  await assert.rejects(f.chain.prepare(job(), '0', '0'), /not authorized/);
  f.state.operator = ACCOUNT.address.toLowerCase();
  f.state.remaining = 1n;
  await assert.rejects(f.chain.prepare(job(), '0', '0'), error => error instanceof Error &&
    'code' in error && error.code === 'failed-precondition');
  f.state.remaining = 10n;
  f.state.balance = 0n;
  await assert.rejects(f.chain.prepare(job(), '0', '0'), /funding/);
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
  assert.equal(f.broadcasts.length, 0);
});

test('a configured claim relayer cannot allocate or broadcast but saved allocation proofs still reconcile', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.include(signed);
  f.state.finalized = HEIGHT;
  f.env.ETHEREUM_TAROT_SEPOLIA_RELAYER_SECRET = SECRET;
  const before = f.calls.length;
  assert.throws(() => f.reopenChain().address(), /dedicated account/);
  await assert.rejects(f.reopenChain().prepare(job(), '1', '0'), /dedicated account/);
  await assert.rejects(f.reopenChain().broadcast({ ...job(), signed }), /dedicated account/);
  assert.equal(f.calls.length, before);
  assert.equal(f.broadcasts.length, 0);
  const inspection = await f.reopenChain().inspect({ ...job(), signed });
  assert.equal(inspection.status, 'allocated');
  if (inspection.status !== 'allocated') throw new Error('Expected finalized proof');
  await f.reopenChain().activate({ ...job(), signed, proof: inspection.proof });
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
});

test('DMX accepts larger total-gas estimates while enforcing padding and the independent ETH fee cap', async context => {
  const f = fixture(context);
  f.state.gasEstimate = 3_000_000n;
  f.state.baseFeePerGas = 100_000_000n;
  const signed = await f.chain.prepare(job(), '0', '0');
  const transaction = parseTransaction(signed.rawTransaction as Hex);
  assert.equal(transaction.gas, 3_600_000n);
  assert.equal(BigInt(signed.maximumFeeWei), 1_080_000_000_000_000n);
  assert.ok(BigInt(signed.maximumFeeWei) <= 5_000_000_000_000_000n);
  await validateDmxAllocationTransaction({ ...job(), signed });

  f.state.gasEstimate = 6_666_666n;
  const atLimit = await f.chain.prepare(job(), '0', '0');
  assert.equal(parseTransaction(atLimit.rawTransaction as Hex).gas, 8_000_000n);
  await validateDmxAllocationTransaction({ ...job(), signed: atLimit });

  f.state.gasEstimate = 6_666_667n;
  const padded = (f.state.gasEstimate * 120n + 99n) / 100n;
  assert.equal(padded, 8_000_001n);
  assert.ok(padded * 300_000_000n < 5_000_000_000_000_000n);
  await assert.rejects(f.chain.prepare(job(), '0', '0'), /fees are temporarily too high/);

  f.state.gasEstimate = 3_000_000n;
  f.state.baseFeePerGas = 1_000_000_000n;
  assert.ok(3_600_000n < 8_000_000n);
  assert.ok(3_600_000n * 2_100_000_000n > 5_000_000_000_000_000n);
  await assert.rejects(f.chain.prepare(job(), '0', '0'), /fees are temporarily too high/);
  assert.equal(f.broadcasts.length, 0);
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('canonical finalized allocation proof is required before original NFC credentials activate', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  const signedJob = { ...job(), signed };
  f.include(signed);
  assert.deepEqual(await f.chain.inspect(signedJob), { status: 'pending', included: true });
  const proof = { cardIds: IDS, orderId: ORDER_ID, transactionHash: signed.transactionHash,
    blockNumber: HEIGHT, blockHash: hash(HEIGHT) };
  await assert.rejects(f.chain.activate({ ...signedJob, proof }), /not finalized/);
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
  f.state.finalized = HEIGHT;
  const result = await f.chain.inspect(signedJob);
  assert.deepEqual(result, { status: 'allocated', proof });
  await f.chain.activate({ ...signedJob, proof });
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
  await f.chain.activate({ ...signedJob, proof });
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
});

test('allocation receipt and mapping inconsistencies never activate NFC credentials', async context => {
  for (const mismatch of ['event-order', 'event-cards', 'mapping', 'removed', 'transaction', 'duplicate-event']) {
    const f = fixture(context);
    const signed = await f.chain.prepare(job(), '0', '0');
    f.include(signed);
    f.state.finalized = HEIGHT;
    let log = f.event(signed);
    if (mismatch === 'event-order') log = f.event(signed, { topics: [TOPIC, hash(999)] });
    if (mismatch === 'event-cards') log = f.event(signed, { data: encodeAbi(['uint256[]'], [[...IDS].reverse()]) });
    if (mismatch === 'removed') log = f.event(signed, { removed: true });
    if (mismatch === 'mapping') f.state.mapping = hash(999) as Hex;
    if (mismatch === 'transaction') log = f.event(signed, { transactionHash: hash(999) });
    const logs = mismatch === 'duplicate-event' ? [log, log] : [log];
    f.state.logs = logs;
    f.state.receipt!.logs = logs;
    await assert.rejects(f.chain.inspect({ ...job(), signed }), mismatch);
    assert.deepEqual(f.counts(), { orders: 0, active: 0 });
  }
});

test('reverted allocation is pending until finality and then fails without activation', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.include(signed, { status: '0x0', logs: [] });
  f.state.cards = [];
  f.state.logs = [];
  assert.deepEqual(await f.chain.inspect({ ...job(), signed }), { status: 'pending', included: true });
  f.state.finalized = HEIGHT;
  const result = await f.chain.inspect({ ...job(), signed });
  assert.equal(result.status, 'failed');
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('noncanonical allocation receipt is not treated as an included transaction', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.include(signed);
  f.state.finalized = HEIGHT;
  f.state.canonicalHash = hash(999);
  assert.deepEqual(await f.chain.inspect({ ...job(), signed }), { status: 'pending', included: false });
  await assert.rejects(f.chain.activate({ ...job(), signed,
    proof: { cardIds: IDS, orderId: ORDER_ID, transactionHash: signed.transactionHash, blockNumber: HEIGHT, blockHash: hash(HEIGHT) } }));
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('reverted allocations remain retryable when inclusion changes during the finality lookup', async context => {
  for (const change of ['block', 'missing-receipt', 'moved-receipt'] as const) {
    const f = fixture(context);
    let now = Date.now();
    const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now);
    await reopen().allocate(INPUT);
    const signed = f.reopenStore().get(ORDER_ID)!.signed!;
    f.include(signed, { status: '0x0', logs: [] });
    f.state.cards = [];
    f.state.logs = [];
    f.state.finalized = HEIGHT + 1;
    f.state.onFinalizedRead = () => {
      if (change === 'block') f.state.canonicalHash = hash(999);
      if (change === 'missing-receipt') f.state.receipt = null;
      if (change === 'moved-receipt') f.state.receipt = { ...f.state.receipt, blockHash: hash(999) };
    };
    now += 15_000;
    await reopen().tick();
    assert.equal(f.reopenStore().get(ORDER_ID)!.state, 'pending', change);
    assert.deepEqual(f.counts(), { orders: 0, active: 0 });

    f.state.onFinalizedRead = null;
    f.state.canonicalHash = hash(999);
    f.include(signed, { blockHash: hash(999), logs: [f.event(signed, { blockHash: hash(999) })] });
    now += 15_000;
    assert.equal((await reopen().allocate(INPUT)).status, 'ready', change);
    assert.deepEqual(f.counts(), { orders: 1, active: 2 });
    assert.deepEqual(f.broadcasts, [signed.rawTransaction]);
  }
});

test('allocation recovery verifies finalized logs and per-token order mappings without signing again', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.include(signed);
  f.state.receipt = null;
  assert.deepEqual(await f.chain.recover(job()), { status: 'pending', included: true });
  f.state.finalized = HEIGHT;
  const recovered = await f.chain.recover(job());
  assert.equal(recovered?.status, 'allocated');
  assert.equal(f.broadcasts.length, 0);
  const logsRequest = f.calls.find(call => call.method === 'eth_getLogs')!;
  assert.deepEqual(logsRequest.params, [{ address: CONTROLLER, fromBlock: '0x1', toBlock: '0x64', topics: [TOPIC, ORDER_ID] }]);
});

test('broadcast submits only validated persisted bytes and treats an unknown hash as unresolved', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  const before = f.calls.length;
  await assert.rejects(f.chain.broadcast({ ...job(), signed: { ...signed, nonce: '8' } }));
  assert.equal(f.calls.length, before);
  await f.chain.broadcast({ ...job(), signed });
  assert.deepEqual(f.broadcasts, [signed.rawTransaction]);
  f.state.alreadyKnown = true;
  await f.chain.broadcast({ ...job(), signed });
  f.state.alreadyKnown = false;
  f.state.broadcastResult = hash(888);
  await assert.rejects(f.chain.broadcast({ ...job(), signed }), /unconfirmed/);
  assert.ok(f.broadcasts.every(raw => raw === signed.rawTransaction));
});

test('restarted coordinator reuses the stored transaction and becomes ready only after actual finalized activation', async context => {
  const f = fixture(context);
  let now = Date.now();
  let store = f.reopenStore();
  let allocator = new DmxStripeAllocator(store, f.chain, async () => {}, () => now);
  assert.deepEqual(await allocator.allocate(INPUT), { status: 'pending' });
  const signed = store.get(ORDER_ID)!.signed!;
  assert.deepEqual(f.broadcasts, [signed.rawTransaction]);
  f.include(signed);
  now += 15_000;
  store = f.reopenStore();
  allocator = new DmxStripeAllocator(store, f.chain, async () => {}, () => now);
  await allocator.tick();
  assert.equal(store.get(ORDER_ID)!.state, 'pending');
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
  f.state.finalized = HEIGHT;
  now += 15_000;
  await allocator.tick();
  const result = await allocator.allocate(INPUT);
  assert.equal(result.status, 'ready');
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
  assert.deepEqual(f.broadcasts, [signed.rawTransaction]);
  assert.deepEqual(await new DmxStripeAllocator(f.reopenStore(), f.chain, async () => {}, () => now).allocate(INPUT), result);
});

test('a restarted coordinator recovers a finalized fee replacement without rebroadcasting the original transaction', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  await reopen().allocate(INPUT);
  const original = f.reopenStore().get(ORDER_ID)!.signed!;
  f.state.baseFeePerGas *= 2n;
  const replacement = await f.chain.prepare(job(), original.nonce, '0');
  assert.notEqual(replacement.transactionHash, original.transactionHash);
  f.include(replacement);
  f.state.receipt = null;

  now += 30_000;
  await reopen().tick();
  assert.equal(f.reopenStore().get(ORDER_ID)!.state, 'pending');
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
  assert.deepEqual(f.broadcasts, [original.rawTransaction]);

  f.state.finalized = HEIGHT;
  f.state.mapping = hash(999) as Hex;
  now += 15_000;
  await reopen().tick();
  assert.equal(f.reopenStore().get(ORDER_ID)!.state, 'pending');
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });

  f.state.mapping = ORDER_ID;
  now += 15_000;
  await reopen().tick();
  assert.deepEqual(await reopen().allocate(INPUT), { status: 'ready', orderId: ORDER_ID, cardIds: IDS,
    transactionHash: replacement.transactionHash, blockNumber: HEIGHT, blockHash: hash(HEIGHT) });
  assert.deepEqual(f.reopenStore().get(ORDER_ID)!.signed, original);
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
  assert.deepEqual(f.broadcasts, [original.rawTransaction]);
});

for (const keyState of ['missing', 'rotated'] as const) {
  test(`a restarted coordinator finalizes an existing allocation with a ${keyState} allocator key`, async context => {
    const f = fixture(context);
    let now = Date.now();
    await new DmxStripeAllocator(f.reopenStore(), f.chain, async () => {}, () => now).allocate(INPUT);
    const original = f.reopenStore().get(ORDER_ID)!.signed!;
    f.include(original);
    f.state.finalized = HEIGHT;
    f.env.ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET = keyState === 'missing' ? undefined : `0x${'02'.repeat(32)}`;
    const callsBeforeRecovery = f.calls.length;

    now += 15_000;
    const allocator = new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now);
    await allocator.tick();
    assert.equal((await allocator.allocate(INPUT)).status, 'ready');
    assert.deepEqual(f.reopenStore().get(ORDER_ID)!.signed, original);
    assert.deepEqual(f.counts(), { orders: 1, active: 2 });
    assert.deepEqual(f.broadcasts, [original.rawTransaction]);
    assert.ok(!f.calls.slice(callsBeforeRecovery).some(call => call.method === 'eth_getTransactionCount'));
  });
}

test('a finalized consumed allocation nonce requires manual review without the original signing key', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  await reopen().allocate(INPUT);
  const original = f.reopenStore().get(ORDER_ID)!.signed!;
  f.state.nonce = 1n;
  f.state.pendingNonce = 1n;
  f.state.finalizedNonce = 1n;
  f.state.finalized = HEIGHT;
  f.env.ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET = undefined;
  const before = f.calls.length;
  now += 30_000;
  await reopen().tick();
  const result = await reopen().allocate(INPUT);
  assert.equal(result.status, 'failed');
  if (result.status !== 'failed') throw new Error('Expected manual review');
  assert.match(result.reason, /nonce was finalized without this order/);
  assert.deepEqual(f.reopenStore().get(ORDER_ID)!.signed, original);
  assert.equal(f.reopenStore().outstandingFeeWei(), '0');
  assert.deepEqual(f.broadcasts, [original.rawTransaction]);
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
  const nonceRead = f.calls.slice(before).find(call => call.method === 'eth_getTransactionCount')!;
  assert.deepEqual(nonceRead.params, [original.allocatorAddress, { blockHash: hash(HEIGHT), requireCanonical: true }]);
});

test('a replacement consuming only a provisional nonce does not fail the paid order', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.state.nonce = 1n;
  f.state.pendingNonce = 1n;
  f.state.finalizedNonce = 0n;
  assert.deepEqual(await f.chain.inspect({ ...job(), signed }), { status: 'pending', included: false });
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('missing-receipt reconciliation rechecks a receipt that appears after the finalized nonce read', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.state.finalized = HEIGHT;
  f.state.finalizedNonce = 1n;
  let receiptReads = 0;
  f.state.onRpc = call => {
    if (call.method === 'eth_getTransactionReceipt' && ++receiptReads === 2) f.include(signed);
  };
  assert.deepEqual(await f.chain.inspect({ ...job(), signed }), { status: 'pending', included: true });
  f.state.onRpc = null;
  assert.equal((await f.chain.inspect({ ...job(), signed })).status, 'allocated');
});

test('a changed finalized nonce snapshot cannot terminally fail an allocation', async context => {
  const f = fixture(context);
  let now = Date.now();
  const store = f.reopenStore();
  const allocator = new DmxStripeAllocator(store, f.chain, async () => {}, () => now, () => {});
  await allocator.allocate(INPUT);
  f.state.finalized = HEIGHT;
  f.state.finalizedNonce = 1n;
  f.state.onRpc = call => {
    if (call.method === 'eth_getTransactionCount' && typeof call.params[1] === 'object') f.state.canonicalHash = hash(999);
  };
  now += 30_000;
  await allocator.tick();
  assert.equal(store.get(ORDER_ID)!.state, 'pending');
  assert.equal(f.broadcasts.length, 1);
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('allocation proof recovery persists bounded scan progress through restarts, growing heads, and provider failures', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  await reopen().allocate(INPUT);
  const original = f.reopenStore().get(ORDER_ID)!.signed!;
  f.include(original);
  f.state.receipt = null;
  f.state.finalized = 6000;
  f.state.latest = 6002;
  now += 15_000;
  await reopen().tick();
  const progress = f.reopenStore().get(ORDER_ID)!.recovery!;
  assert.deepEqual(progress, { fromBlock: 1, toBlock: 6000, blockHash: hash(6000), nextToBlock: 4000, blockRange: 2000 });
  f.state.finalized = 12000;
  f.state.latest = 12002;
  f.state.logFailures = 1;
  now += 15_000;
  await reopen().tick();
  assert.deepEqual(f.reopenStore().get(ORDER_ID)!.recovery, progress);
  now += 15_000;
  await reopen().tick();
  assert.equal(f.reopenStore().get(ORDER_ID)!.recovery!.nextToBlock, 2000);
  assert.equal(f.reopenStore().get(ORDER_ID)!.recovery!.toBlock, 6000);
  now += 15_000;
  await reopen().tick();
  assert.equal((await reopen().allocate(INPUT)).status, 'ready');
  assert.equal(f.reopenStore().get(ORDER_ID)!.recovery, null);
  assert.deepEqual(f.broadcasts, [original.rawTransaction]);
  const scans = f.calls.filter(call => call.method === 'eth_getLogs').map(call => call.params[0] as { fromBlock: string; toBlock: string });
  assert.deepEqual(scans.map(scan => [Number(BigInt(scan.fromBlock)), Number(BigInt(scan.toBlock))]),
    [[4001, 6000], [2001, 4000], [2001, 4000], [1, 2000]]);
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
});

test('allocation proof recovery reduces rejected ranges and resumes the smaller window after restart', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  await reopen().allocate(INPUT);
  const original = f.reopenStore().get(ORDER_ID)!.signed!;
  f.include(original);
  f.state.receipt = null;
  f.state.finalized = HEIGHT;
  f.state.logBlockRangeLimit = 10;
  now += 15_000;
  await reopen().tick();
  assert.equal(f.reopenStore().get(ORDER_ID)!.recovery!.blockRange, 1000);
  assert.equal(f.reopenStore().get(ORDER_ID)!.recovery!.nextToBlock, HEIGHT);
  for (let i = 0; i < 8 && f.reopenStore().get(ORDER_ID)!.state !== 'ready'; i++) {
    now += 15_000;
    await reopen().tick();
  }
  assert.equal((await reopen().allocate(INPUT)).status, 'ready');
  const scans = f.calls.filter(call => call.method === 'eth_getLogs').map(call => call.params[0] as { fromBlock: string; toBlock: string });
  const last = scans.at(-1)!;
  assert.ok(BigInt(last.toBlock) - BigInt(last.fromBlock) + 1n <= 10n);
  assert.deepEqual(f.broadcasts, [original.rawTransaction]);
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
});

test('proof recovery discards a scan anchor whose canonical hash has changed', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  await reopen().allocate(INPUT);
  const original = f.reopenStore().get(ORDER_ID)!.signed!;
  f.include(original);
  f.state.receipt = null;
  f.state.finalized = 6000;
  now += 15_000;
  await reopen().tick();
  assert.equal(f.reopenStore().get(ORDER_ID)!.recovery!.toBlock, 6000);
  f.state.blockHashes.set(6000, hash(999));
  f.state.finalized = 7000;
  now += 15_000;
  await reopen().tick();
  assert.deepEqual(f.reopenStore().get(ORDER_ID)!.recovery,
    { fromBlock: 1, toBlock: 7000, blockHash: hash(7000), nextToBlock: 5000, blockRange: 2000 });
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('a contradictory same-height finalized hash cannot confirm or activate an allocation', async context => {
  const f = fixture(context);
  const signed = await f.chain.prepare(job(), '0', '0');
  f.include(signed);
  f.state.finalized = HEIGHT;
  f.state.finalizedHash = hash(999);
  await assert.rejects(f.chain.inspect({ ...job(), signed }), /Ethereum changed/);
  await assert.rejects(f.chain.activate({ ...job(), signed, proof: { cardIds: IDS, orderId: ORDER_ID,
    transactionHash: signed.transactionHash, blockNumber: HEIGHT, blockHash: hash(HEIGHT) } }), /Ethereum changed/);
  assert.deepEqual(f.counts(), { orders: 0, active: 0 });
});

test('a provisional inventory shortage remains retryable and allocates when supply returns', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  f.state.remaining = 1n;
  f.state.finalizedRemaining = 10n;
  assert.deepEqual(await reopen().allocate(INPUT), { status: 'pending' });
  assert.equal(f.reopenStore().get(ORDER_ID)!.signed, null);
  assert.equal(f.broadcasts.length, 0);
  f.state.remaining = 10n;
  now += 15_000;
  await reopen().tick();
  const signed = f.reopenStore().get(ORDER_ID)!.signed!;
  assert.ok(signed);
  f.include(signed);
  f.state.finalized = HEIGHT;
  now += 15_000;
  await reopen().tick();
  assert.equal((await reopen().allocate(INPUT)).status, 'ready');
  assert.deepEqual(f.broadcasts, [signed.rawTransaction]);
});

test('only a canonical finalized inventory shortage terminally fails an unsigned order', async context => {
  const f = fixture(context);
  let now = Date.now();
  const store = f.reopenStore();
  const allocator = new DmxStripeAllocator(store, f.chain, async () => {}, () => now, () => {});
  f.state.remaining = 1n;
  f.state.finalizedRemaining = 1n;
  f.state.finalized = HEIGHT;
  f.state.finalizedHash = hash(999);
  assert.deepEqual(await allocator.allocate(INPUT), { status: 'pending' });
  assert.equal(store.get(ORDER_ID)!.state, 'pending');
  f.state.finalizedHash = null;
  now += 15_000;
  assert.equal((await allocator.allocate(INPUT)).status, 'failed');
  assert.equal(store.get(ORDER_ID)!.signed, null);
  assert.equal(f.broadcasts.length, 0);
});

test('credential activation attention survives restart and resumes the saved proof after repair', async context => {
  const f = fixture(context);
  let now = Date.now();
  const reopen = () => new DmxStripeAllocator(f.reopenStore(), f.reopenChain(), async () => {}, () => now, () => {});
  await reopen().allocate(INPUT);
  const original = f.reopenStore().get(ORDER_ID)!.signed!;
  f.include(original);
  f.state.finalized = HEIGHT;
  f.database.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=? WHERE token_id=?').run(now, IDS[0]);
  now += 15_000;
  const attention = await reopen().allocate(INPUT);
  assert.equal(attention.status, 'attention');
  if (attention.status !== 'attention') throw new Error('Expected attention');
  assert.match(attention.reason, /expected sale-revoked state/);
  const allocated = f.reopenStore().get(ORDER_ID)!;
  assert.equal(allocated.state, 'allocated');
  assert.equal(allocated.needsAttention, true);
  assert.ok(allocated.proof);
  now += 15_000;
  assert.deepEqual(await reopen().allocate(INPUT), attention);
  f.database.prepare('UPDATE tarot_claim_codes SET revoked_at_ms=? WHERE token_id=?').run(DMX_SEPOLIA_SALE_REVOKED_AT_MS, IDS[0]);
  f.env.ETHEREUM_DMX_SEPOLIA_ALLOCATOR_SECRET = undefined;
  now += 15_000;
  assert.equal((await reopen().allocate(INPUT)).status, 'ready');
  assert.equal(f.reopenStore().get(ORDER_ID)!.needsAttention, false);
  assert.deepEqual(f.reopenStore().get(ORDER_ID)!.proof, allocated.proof);
  assert.deepEqual(f.reopenStore().get(ORDER_ID)!.signed, original);
  assert.deepEqual(f.broadcasts, [original.rawTransaction]);
  assert.deepEqual(f.counts(), { orders: 1, active: 2 });
});
