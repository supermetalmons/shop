import assert from 'node:assert/strict';
import test from 'node:test';
import {keccak256, toHex, zeroAddress} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {activationData, activationPin, activeActivationPin, DmxRedemptionActivation, readActivationState, validateActivationAttempt} from './activation.mjs';
import collection from '../../releases/dmx-mainnet-v1/deployments.json' with {type: 'json'};
import legacy from '../../releases/dmx-sale-mainnet-v2/deployment.json' with {type: 'json'};

const key = `0x${'42'.repeat(32)}`;
const account = privateKeyToAccount(key);
const address = n => `0x${n.toString(16).padStart(40, '0')}`;
const blockHash = n => `0x${n.toString(16).padStart(64, '0')}`;

function fixture(chainId = 11155111) {
  const tokenCode = '0x6001';
  const saleCode = '0x6002';
  const pin = {network: chainId === 1 ? 'mainnet' : 'sepolia', chainId, collection: address(1), controller: address(2),
    admin: account.address.toLowerCase(), quoteSigner: address(3), collectionRuntime: keccak256(tokenCode), controllerRuntime: keccak256(saleCode)};
  const records = new Map();
  const journal = {has: name => records.has(name), record: name => structuredClone(records.get(name)), save(name, value) {
    if (records.has(name)) assert.deepEqual(records.get(name), value);
    else records.set(name, structuredClone(value));
  }};
  const state = {paused: true, saleOpen: chainId !== 1, nonce: 3, pendingNonce: 3, finalized: 100n,
    collectionOwner: pin.controller, controllerOwner: pin.admin, signer: pin.quoteSigner,
    controller: pin.controller, quote: 10n, tokenCode, receipt: null, signs: 0, waits: 0, failWait: false};
  const block = number => ({number, hash: blockHash(number), baseFeePerGas: 2n});
  const client = {
    getChainId: async () => chainId,
    getBlock: async ({blockNumber, blockTag} = {}) => block(blockNumber ?? (blockTag === 'finalized' ? state.finalized : 104n)),
    getCode: async ({address: target}) => target === pin.collection ? state.tokenCode : saleCode,
    multicall: async () => [state.collectionOwner, zeroAddress, state.signer, address(5), false, state.paused, 50n, 600n,
      state.controllerOwner, zeroAddress, pin.collection, state.saleOpen, 1000n, address(6)],
    getTransactionCount: async ({blockTag}) => blockTag === 'pending' ? state.pendingNonce : state.nonce,
    estimateGas: async () => 40_000n,
    getGasPrice: async () => state.quote,
    estimateMaxPriorityFeePerGas: async () => 1n,
    getBalance: async () => 10n ** 18n,
    call: async () => ({data: '0x'}),
    request: async ({method}) => {
      assert.equal(method, 'eth_getTransactionReceipt');
      return state.receipt;
    },
  };
  const sign = async step => {
    ++state.signs;
    return account.signTransaction({type: chainId === 1 ? 'eip1559' : 'legacy', chainId, nonce: step.nonce,
      to: pin.controller, data: activationData, gas: BigInt(step.gasLimit), value: 0n,
      ...(chainId === 1 ? {maxFeePerGas: BigInt(step.maxFeePerGas), maxPriorityFeePerGas: BigInt(step.maxPriorityFeePerGas)}
        : {gasPrice: BigInt(step.gasPrice)})});
  };
  const wait = async (_client, attempts, options) => {
    ++state.waits;
    assert.equal(options.chainId, chainId);
    if (state.failWait) throw new Error('response lost after signing');
    if (state.receipt) return;
    await options.beforeBroadcast();
    state.receipt = {status: '0x1', transactionHash: attempts[0].hash, blockNumber: '0x65', blockHash: blockHash(101n),
      from: pin.admin, to: pin.controller, gasUsed: toHex(35_000n), effectiveGasPrice: toHex(10n)};
    state.paused = false;
    state.nonce++;
    state.pendingNonce++;
  };
  const operation = new DmxRedemptionActivation({client, pin, journal, sign, wait, directory: '/private/fixture',
    discover: async () => ({chainId, collectionAddress: pin.collection, controllerAddress: state.controller,
      ...(pin.predecessor && {v3:true})})});
  return {operation, client, pin, journal, records, state, sign};
}

test('both network pins preserve the accepted collection and current V2 controller', () => {
  assert.equal(activationPin('mainnet').controller, '0x710028a55e9c7170f2ba5b95ddcd73f7a1da9f53');
  assert.equal(activationPin('sepolia').controller, '0xf7750baf04a70f849ef27da0f2237c8bf750898e');
  assert.throws(() => activationPin('local'));
});

test('active mainnet follows the release binding while V2 operations keep their historical pin', () => {
  const settings = {ETHEREUM_DMX_MAINNET_SALE_VERSION: '3', ETHEREUM_DMX_MAINNET_SALE_ADDRESS: address(21)};
  const release = {chainId: 1, controller: address(21), controllerOwner: legacy.controllerOwner, collection: legacy.collection,
    runtimeKeccak256: blockHash(91), predecessor: legacy.controller};
  const next = activeActivationPin('mainnet', settings, () => release);
  assert.deepEqual(next, {...activationPin('mainnet'), predecessor: legacy.controller, controller: address(21), controllerRuntime: blockHash(91)});
  assert.deepEqual(activeActivationPin('sepolia', settings, assert.fail), activationPin('sepolia'));
  assert.deepEqual(activeActivationPin('mainnet', {ETHEREUM_DMX_MAINNET_SALE_VERSION:'2',
    ETHEREUM_DMX_MAINNET_SALE_ADDRESS: legacy.controller}, assert.fail), activationPin('mainnet'));
  for (const changed of [{chainId: 11155111}, {controller: legacy.controller}, {controllerOwner: address(41)},
    {collection: address(7)}, {predecessor: address(10)}, {runtimeKeccak256: blockHash(0)}, {runtimeKeccak256: legacy.runtimeKeccak256}]) {
    assert.throws(() => activeActivationPin('mainnet', settings, () => ({...release, ...changed})));
  }
  assert.throws(() => activeActivationPin('mainnet', settings, () => { throw new Error('missing release'); }), /missing release/);
  assert.throws(() => activeActivationPin('mainnet', {...settings, ETHEREUM_DMX_MAINNET_SALE_VERSION:'4'}, () => release));
});

test('V3 activation pins predecessor, initialized stock and pricing revision at one block', async () => {
  const f = fixture(1);
  f.pin.predecessor = legacy.controller;
  const original = f.client.multicall;
  const values = [legacy.controller, 461n, 7n];
  f.client.multicall = async ({contracts}) => {
    assert.deepEqual(contracts.slice(-3).map(c => c.functionName), ['predecessor', 'initialCount', 'pricingRevision']);
    assert.ok(contracts.slice(-3).every(c => c.address === f.pin.controller));
    return [...await original(), ...values];
  };
  const plan = await f.operation.prepare('1000000000000000');
  assert.equal(plan.baseline.controls.pricingRevision, '7');
  assert.equal(plan.baseline.controls.initialCount, 461);
  values[2] = 8n;
  await assert.rejects(f.operation.activate(), /controls changed/);
  assert.equal(f.state.signs, 0);
  values[1] = 0n;
  await assert.rejects(readActivationState(f.client, f.pin), /handoff/);
  values[0] = address(13);
  await assert.rejects(readActivationState(f.client, f.pin), /predecessor/);
});

test('a completed V2 journal can be verified at its historical block after the current controller changes', async t => {
  const f = fixture(1);
  const pin = f.pin;
  for (const [field, value] of Object.entries({contractAddress: pin.collection, admin: pin.admin, quoteSigner: pin.quoteSigner,
    runtimeKeccak256: pin.collectionRuntime})) t.mock.property(collection.collection, field, value);
  t.mock.property(legacy, 'controller', pin.controller);
  t.mock.property(legacy, 'runtimeKeccak256', pin.controllerRuntime);
  await f.operation.prepare('1000000000000000');
  await assert.rejects(f.operation.verify({historical:true}), /completed V2/);
  f.state.finalized = 102n;
  const result = await f.operation.activate();
  assert.equal(result.complete, true);
  f.state.controller = address(99);
  const oldCall = f.client.multicall;
  f.client.multicall = async ({blockNumber}) => {
    assert.equal(blockNumber, 101n);
    return oldCall();
  };
  await assert.rejects(f.operation.verify(), /storefront controller changed/);
  assert.deepEqual(await f.operation.verify({historical:true}), {...result, historical:true});
  f.records.get('activation-complete').blockHash = blockHash(999);
  await assert.rejects(f.operation.verify({historical:true}), /evidence changed/);
  assert.equal(f.state.signs, 1);
  assert.equal(f.state.waits, 1);
});

for (const chainId of [11155111, 1]) {
  test(`activation on ${chainId} is prepared without signing and requires finalized verification`, async () => {
    const f = fixture(chainId);
    await f.operation.prepare('1000000000000000');
    assert.equal(f.state.signs, 0);
    assert.equal(f.state.waits, 0);
    assert.equal((await f.operation.verify()).prepared, true);
    const pending = await f.operation.activate();
    assert.equal(pending.complete, false);
    assert.equal(f.state.signs, 1);
    f.state.finalized = 102n;
    const result = await f.operation.activate();
    assert.equal(result.complete, true);
    assert.equal(result.saleOpen, chainId !== 1);
    assert.equal(f.state.signs, 1);
    assert.deepEqual(f.journal.record('activation-complete'), result);
    const count = f.records.size;
    assert.deepEqual(await f.operation.verify(), result);
    assert.equal(f.records.size, count);
  });

  test(`activation on ${chainId} saves signed bytes before failure and reuses them`, async () => {
    const f = fixture(chainId);
    await f.operation.prepare('1000000000000000');
    f.state.failWait = true;
    await assert.rejects(f.operation.activate(), /response lost/);
    const signed = f.journal.record('activate-signed');
    f.state.failWait = false;
    await f.operation.activate();
    assert.equal(f.state.signs, 1);
    assert.deepEqual(f.journal.record('activate-signed'), signed);
  });

  test(`activation on ${chainId} rejects wrong chain, target, value, nonce and calldata`, async () => {
    const f = fixture(chainId);
    const plan = await f.operation.prepare('1000000000000000');
    const raw = await f.sign(plan.step);
    await validateActivationAttempt({raw, hash: keccak256(raw), step: plan.step}, plan);
    for (const change of [{chainId: chainId === 1 ? 11155111 : 1}, {to: address(99)}, {value: 1n}, {nonce: 4}, {data: '0x12345678'}]) {
      const altered = await account.signTransaction({chainId, type: chainId === 1 ? 'eip1559' : 'legacy',
        nonce: plan.step.nonce, to: f.pin.controller, value: 0n, data: activationData, gas: BigInt(plan.step.gasLimit),
        ...(chainId === 1 ? {maxFeePerGas: BigInt(plan.step.maxFeePerGas), maxPriorityFeePerGas: BigInt(plan.step.maxPriorityFeePerGas)}
          : {gasPrice: BigInt(plan.step.gasPrice)}), ...change});
      await assert.rejects(validateActivationAttempt({raw: altered, hash: keccak256(altered), step: plan.step}, plan));
    }
  });
}

test('activation refuses changed control, ownership, signer, runtime, identity, nonces and fees', async () => {
  for (const mutation of [
    state => { state.saleOpen = false; }, state => { state.collectionOwner = address(99); },
    state => { state.controllerOwner = address(99); }, state => { state.signer = address(99); },
    state => { state.tokenCode = '0x6003'; }, state => { state.controller = address(99); },
    state => { state.nonce++; state.pendingNonce++; }, state => { state.pendingNonce++; },
    state => { state.quote = 10n ** 18n; },
  ]) {
    const f = fixture();
    await f.operation.prepare('1000000000000000');
    mutation(f.state);
    await assert.rejects(f.operation.activate());
    assert.equal(f.state.signs, 0);
  }
});

test('readiness rejects wrong RPC chain and already active or insufficient-budget preparation', async () => {
  const f = fixture();
  await assert.rejects(readActivationState({...f.client, getChainId: async () => 1}, f.pin), /Wrong activation chain/);
  f.state.paused = false;
  await assert.rejects(f.operation.prepare('1000000000000000'), /already active/);
  f.state.paused = true;
  await assert.rejects(f.operation.prepare('1'), /fee ceiling/);
  assert.equal(f.state.signs, 0);
});

test('verification rejects a reverted receipt or control changes without creating new transactions', async () => {
  for (const mutation of [state => { state.receipt.status = '0x0'; }, state => { state.saleOpen = false; }]) {
    const f = fixture();
    await f.operation.prepare('1000000000000000');
    await f.operation.activate();
    f.state.finalized = 102n;
    mutation(f.state);
    await assert.rejects(f.operation.verify());
    assert.equal(f.state.signs, 1);
    assert.equal(f.state.waits, 1);
  }
});
