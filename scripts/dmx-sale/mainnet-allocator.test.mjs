import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {test} from 'node:test';
import {mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PassThrough} from 'node:stream';
import {keccak256, parseTransaction, toHex} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {encryptAllocatorKey, withPasswordDescriptor} from './allocator.mjs';
import {fundMainnetAllocator, provisionMainnetAllocator} from './mainnet-allocator.mjs';
import {validateMainnetRaw, verifyMainnetAttempt} from './mainnet-transactions.mjs';
import {reconcilePriorFunding} from './mainnet-public.mjs';

const key = `0x${'11'.repeat(32)}`;
const account = privateKeyToAccount(key);
const admin = account.address.toLowerCase();
const recipient = `0x${'22'.repeat(20)}`;
const target = '1000000000000000';
const feeCap = '100000000000000';
const hash = value => `0x${BigInt(value).toString(16).padStart(64, '0')}`;

function memoryJournal() {
  const records = new Map();
  return {records, has: name => records.has(name), record: name => structuredClone(records.get(name)),
    save: (name, value) => {
      if (records.has(name)) assert.deepEqual(records.get(name), value);
      else records.set(name, structuredClone(value));
    }};
}

function fixture() {
  const journal = memoryJournal();
  const state = {chainId: 1, mined: false, finalized: 80n, baseline: 0n, balanceOverride: null,
    code: undefined, latestNonce: 20, pendingNonce: 20, deploymentReady: true,
    signed: 0, broadcasts: 0, runnerCalls: 0, attempt: null};
  const client = {
    getChainId: async () => state.chainId,
    getCode: async () => state.code,
    getBlock: async ({blockNumber, blockTag}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? state.finalized : 103n);
      return {number, hash: hash(number), baseFeePerGas: 100n};
    },
    getBlockNumber: async () => 103n,
    getBalance: async ({address, blockNumber}) => address === admin ? 10n ** 18n
      : state.balanceOverride ?? (state.mined && (blockNumber === undefined || blockNumber >= 100n)
        ? state.baseline + BigInt(state.attempt.step.value) : state.baseline),
    getTransactionCount: async ({blockTag}) => state.mined ? state.attempt.step.nonce + 1 : blockTag === 'pending' ? state.pendingNonce : state.latestNonce,
    estimateGas: async () => 21_000n,
    estimateMaxPriorityFeePerGas: async () => 2n,
    getGasPrice: async () => 202n,
    call: async () => ({data: '0x'}),
    request: async ({method}) => {
      if (!state.mined) return null;
      const {hash: transactionHash, raw, step} = state.attempt;
      if (method === 'eth_getTransactionReceipt') return {transactionHash, blockNumber: '0x64', blockHash: hash(100),
        status: '0x1', from: admin, to: recipient, gasUsed: '0x5208', effectiveGasPrice: '0x66'};
      assert.equal(method, 'eth_getTransactionByHash');
      const tx = parseTransaction(raw);
      return {hash: transactionHash, type: '0x2', chainId: '0x1', blockNumber: '0x64', blockHash: hash(100),
        from: admin, to: recipient, nonce: toHex(step.nonce), value: toHex(tx.value), input: '0x',
        gas: toHex(tx.gas), maxFeePerGas: toHex(tx.maxFeePerGas), maxPriorityFeePerGas: toHex(tx.maxPriorityFeePerGas)};
    },
  };
  const options = {client, journal, profile: {address: recipient}, fundingAdmin: admin,
    deploymentReady: () => assert.ok(state.deploymentReady, 'The frozen deployment is incomplete'),
    targetBalanceWei: target, maximumFeeWei: feeCap,
    sign: async (step, data, options) => {
      state.signed++;
      assert.equal(options.admin, admin);
      return account.signTransaction({type: 'eip1559', chainId: 1, nonce: step.nonce, to: step.to,
        value: BigInt(step.value), data, gas: BigInt(step.gasLimit), maxFeePerGas: BigInt(step.maxFeePerGas),
        maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas)});
    },
    transactionRunner: async args => {
      state.runnerCalls++;
      if (!journal.has('funding-signed')) {
        await args.beforeSign();
        const raw = await args.sign(args.step, args.data);
        await validateMainnetRaw(raw, args.admin, args.step, args.data, args.maximumFeeWei);
        journal.save('funding-signed', {admin: args.admin, step: args.step, raw, hash: keccak256(raw)});
      }
      state.attempt = journal.record('funding-signed');
      if (!state.mined) {
        await args.beforeBroadcast();
        assert.deepEqual(journal.record('funding-signed'), state.attempt);
        state.broadcasts++;
        state.mined = true;
      }
      return verifyMainnetAttempt(client, [state.attempt]);
    },
  };
  return {client, journal, state, options};
}

test('mainnet funding freezes one exact transfer and resumes through finality without a second transfer', async () => {
  const f = fixture();
  const pending = await fundMainnetAllocator(f.options);
  assert.equal(pending.funded, false);
  assert.equal(pending.pendingFinality, true);
  assert.equal(f.journal.record('funding').step.value, target);
  assert.equal(f.journal.record('funding').admin, admin);
  assert.deepEqual([f.state.signed, f.state.broadcasts], [1, 1]);
  f.state.finalized = 101n;
  const complete = await fundMainnetAllocator(f.options);
  assert.equal(complete.funded, true);
  assert.equal(complete.finalized, true);
  assert.deepEqual(await fundMainnetAllocator(f.options), complete);
  assert.deepEqual([f.state.signed, f.state.broadcasts], [1, 1]);
  assert.equal(f.journal.has('funding-complete'), true);
});

test('a finalized prefunded mainnet allocator requires no signing or transaction runner', async () => {
  const f = fixture();
  f.state.baseline = BigInt(target);
  const result = await fundMainnetAllocator(f.options);
  assert.equal(result.funded, true);
  assert.equal(result.alreadyFunded, true);
  assert.deepEqual(await fundMainnetAllocator(f.options), result);
  assert.deepEqual([f.state.signed, f.state.broadcasts, f.state.runnerCalls], [0, 0, 0]);
});

test('a later approved quote reconciles previous funding and transfers only a new deficit with a separate journal', async () => {
  const first = fixture();
  const approval = {admin, allocator: recipient, allocation: {targetWei: target, deficitWei: target},
    adminFeeCeilings: {fundAllocator: feeCap}};
  await fundMainnetAllocator({...first.options, maximumTransferWei: target});
  assert.equal(await reconcilePriorFunding(first.client, first.journal, approval, 'fund-allocator'), false);
  first.state.finalized = 101n;
  assert.equal(await reconcilePriorFunding(first.client, first.journal, approval, 'fund-allocator'), true);
  assert.equal(first.journal.has('funding-complete'), true);
  const topUp = fixture();
  topUp.state.baseline = BigInt(target);
  topUp.state.latestNonce = topUp.state.pendingNonce = first.state.attempt.step.nonce + 1;
  const current = {...topUp.options, targetBalanceWei: String(BigInt(target) + 50n), maximumTransferWei: '50'};
  await assert.rejects(fundMainnetAllocator({...current, maximumTransferWei: '49'}), /approved transfer/);
  await fundMainnetAllocator(current);
  topUp.state.finalized = 101n;
  assert.equal((await fundMainnetAllocator(current)).funded, true);
  assert.equal(topUp.journal.record('funding').step.value, '50');
  assert.equal(topUp.state.signed, 1);
  const refresh = fixture();
  refresh.state.baseline = BigInt(current.targetBalanceWei);
  assert.equal((await fundMainnetAllocator({...refresh.options, targetBalanceWei: current.targetBalanceWei,
    maximumTransferWei: '0'})).alreadyFunded, true);
  assert.equal(refresh.state.signed, 0);
});

test('live fixed-principal refills preserve the exact transfer while the gas payer spends, and resume its finalized proof', async () => {
  const f = fixture();
  f.state.baseline = 25n;
  const original = f.client.getBalance;
  f.client.getBalance = async input => input.address === admin ? original(input)
    : input.blockNumber === undefined ? 7n : f.state.mined ? 8n : 25n;
  const options = {...f.options, targetBalanceWei: undefined, fixedValueWei: '50', maximumTransferWei: '50'};
  const pending = await fundMainnetAllocator(options);
  assert.equal(pending.fixedValueWei, '50'); assert.equal(pending.funded, false);
  assert.equal(f.journal.record('funding-signed').step.value, '50');
  f.state.finalized = 101n;
  const result = await fundMainnetAllocator(options);
  assert.equal(result.fixedValueWei, '50'); assert.equal(result.funded, true);
  assert.deepEqual(await fundMainnetAllocator(options), result);
  const quote = {fundingMode: 'refill', admin, allocator: recipient, refill: {address: recipient, amountWei: '50'},
    adminFeeCeilings: {fundAllocator: feeCap}};
  assert.equal(await reconcilePriorFunding(f.client, f.journal, quote, 'fund-allocator'), true);
  await assert.rejects(fundMainnetAllocator({...options, fixedValueWei: '51'}));
  assert.deepEqual([f.state.signed, f.state.broadcasts], [1, 1]);
});

test('mainnet funding rejects wrong chain, pending administrator activity and excessive fees before signing', async () => {
  for (const configure of [f => {f.state.chainId = 11155111;}, f => {f.state.pendingNonce = 21;},
    f => {f.state.code = '0x6000';}, f => {f.options.maximumFeeWei = '1';},
    f => {f.options.targetBalanceWei = '0';}]) {
    const f = fixture(); configure(f);
    await assert.rejects(fundMainnetAllocator(f.options));
    assert.deepEqual([f.state.signed, f.state.broadcasts], [0, 0]);
  }
});

test('an incomplete frozen deployment blocks initial and resumed unsigned funding plans', async () => {
  const f = fixture();
  f.state.deploymentReady = false;
  await assert.rejects(fundMainnetAllocator(f.options), /deployment|nonce|release/i);
  assert.equal(f.journal.has('funding-signed'), false);

  const resumed = fixture();
  const runner = resumed.options.transactionRunner;
  resumed.options.transactionRunner = async () => {throw new Error('Stopped after saving the unsigned plan');};
  await assert.rejects(fundMainnetAllocator(resumed.options), /unsigned plan/);
  assert.equal(resumed.journal.has('funding'), true);
  resumed.options.transactionRunner = runner;
  resumed.state.deploymentReady = false;
  await assert.rejects(fundMainnetAllocator(resumed.options), /deployment|nonce|release/i);
  assert.deepEqual([resumed.state.signed, resumed.state.broadcasts], [0, 0]);
});

test('a completed closed deployment permits deferred funding at its current administrator nonce', async () => {
  const f = fixture();
  f.state.latestNonce = 72;
  f.state.pendingNonce = 72;
  const result = await fundMainnetAllocator(f.options);
  assert.equal(result.pendingFinality, true);
  assert.equal(f.journal.record('funding').step.nonce, 72);
  assert.equal(parseTransaction(f.journal.record('funding-signed').raw).nonce, 72);
});

test('a release freeze after signing blocks broadcast and later resumes the same saved funding bytes', async () => {
  const f = fixture();
  const sign = f.options.sign;
  f.options.sign = async (...args) => {
    const raw = await sign(...args);
    f.state.deploymentReady = false;
    return raw;
  };
  await assert.rejects(fundMainnetAllocator(f.options), /deployment/);
  const attempt = f.journal.record('funding-signed');
  assert.ok(attempt);
  assert.deepEqual([f.state.signed, f.state.broadcasts], [1, 0]);
  f.state.deploymentReady = true;
  await fundMainnetAllocator(f.options);
  assert.deepEqual(f.journal.record('funding-signed'), attempt);
  assert.deepEqual([f.state.signed, f.state.broadcasts], [1, 1]);
});

test('mainnet funding resumes only the original recipient, amount, target and fee ceiling', async () => {
  const f = fixture();
  await fundMainnetAllocator(f.options);
  for (const changes of [{profile: {address: admin}}, {targetBalanceWei: '2000000000000000'}, {maximumFeeWei: '999'}]) {
    await assert.rejects(fundMainnetAllocator({...f.options, ...changes}));
  }
  f.journal.records.get('funding').step.value = '1';
  await assert.rejects(fundMainnetAllocator(f.options));
  assert.deepEqual([f.state.signed, f.state.broadcasts], [1, 1]);
});

test('mainnet secret provisioning uses a temporary password descriptor and only stdin for the one key', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'dmx-mainnet-allocator-test-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const password = Buffer.from('local-mainnet-allocator-test-password');
  const secret = Buffer.from(key.slice(2), 'hex');
  const keystore = join(directory, 'test-keystore.json');
  writeFileSync(keystore, JSON.stringify(encryptAllocatorKey(secret, password)), {mode: 0o600});
  const unlock = run => withPasswordDescriptor(directory, password, run);
  let calls = 0;
  const start = (_command, args, {env, stdio}) => {
    calls++;
    assert.deepEqual(args.slice(1), ['workers', 'secrets', 'update', 'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET', '--worker', 'mons-shop-api', '--type', 'secret_text']);
    assert.ok(args.every(value => !value.includes(key) && !value.includes(password.toString())));
    assert.equal(env.CI, 'true');
    assert.deepEqual(stdio, ['pipe', 'ignore', 'ignore']);
    assert.deepEqual(readdirSync(directory), ['test-keystore.json']);
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdin.on('data', input => assert.equal(input.toString(), key));
    child.stdin.on('end', () => child.emit('close', 0, null));
    return child;
  };
  try {
    assert.deepEqual(await provisionMainnetAllocator({address: admin, keystore}, start, unlock),
      {address: admin, secretName: 'ETHEREUM_DMX_MAINNET_ALLOCATOR_SECRET', provisioned: true});
    assert.equal(calls, 1);
    assert.deepEqual(readdirSync(directory), ['test-keystore.json']);
    await assert.rejects(provisionMainnetAllocator({address: recipient, keystore}, start, unlock));
    assert.equal(calls, 1);
    const link = join(directory, 'linked-keystore');
    symlinkSync(keystore, link);
    await assert.rejects(provisionMainnetAllocator({address: admin, keystore: link}, start, unlock), /Unsafe/);
    assert.equal(calls, 1);
  } finally {secret.fill(0); password.fill(0);}
});
