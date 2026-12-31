import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { decodeDeployData, decodeFunctionData, keccak256, parseAbi, zeroAddress } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { admin, collection, digest, ids, idsHash, release } from './sepolia.mjs';
import { ReplacementRelease } from './replacement.mjs';
import { DMX_SEPOLIA_SALE_RELAYER } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { boundedFees, perTxCap, transactionGasCap } from './deployment.mjs';
import { frozenInventoryCheck, oldControllerAbi, replacementAddress, replacementCall, replacementProofCheck,
  replacementGasCap, replacementSignedSteps, replacementSourceCheck, replacementSteps, replacementSupply,
  validateReplacementAttempts, validateReplacementRaw } from './replacementSupport.mjs';

const oldRelease = JSON.parse(readFileSync(new URL('../../releases/dmx-sale-sepolia-v1/deployment.json', import.meta.url), 'utf8'));
const hash = byte => '0x' + byte.repeat(64);
const allocator = '0x' + '1'.repeat(40);
const artifact = {abi: parseAbi(['constructor(address collection_, address admin_, uint256[] cardIds, uint256 unitPriceWei)',
  'function acceptCollectionOwnership()', 'function setAllocationOperator(address)', 'function setSaleOpen(bool)']),
  bytecode: {object: '0x60006000'}, deployedBytecode: {object: '0x00'}};
const standardInput = {language: 'Solidity'};
const fixtureSource = () => ({version: 2, chainId: 11155111, collection, admin,
  oldController: oldRelease.controller, oldRuntimeHash: oldRelease.runtimeHash, reservedIdsHash: idsHash,
  allocator, startNonce: 20, artifactHash: digest(artifact), compilerInputHash: digest(standardInput),
  observedPriceWei: '123', redemptionsPaused: true});

test('Glamsterdam deployment total gas may exceed the execution cap without changing monetary limits or V1 defaults', async () => {
  const estimate = 20_171_456n;
  assert.throws(() => boundedFees(estimate, 1000n), /transaction cap/);
  assert.equal(replacementGasCap('deploy'), 32_000_000n);
  assert.equal(replacementGasCap('open'), transactionGasCap);
  const fees = boundedFees(estimate, 1000n, replacementGasCap('deploy'));
  assert.ok(BigInt(fees.gasLimit) >= estimate && BigInt(fees.gasLimit) <= 32_000_000n);
  assert.ok(BigInt(fees.maximumFeeWei) <= perTxCap);
  assert.throws(() => boundedFees(32_000_001n, 1000n, replacementGasCap('deploy')), /transaction cap/);
  assert.throws(() => boundedFees(estimate, 1_000_000_000n, replacementGasCap('deploy')), /fee ceiling/);
  const account = privateKeyToAccount(generatePrivateKey());
  const source = {...fixtureSource(), admin: account.address.toLowerCase()};
  const call = replacementCall('deploy', source, {ids: [2, 7], priceWei: '123'}, artifact);
  const step = {...fees, nonce: source.startNonce + 1, to: null, dataHash: keccak256(call.data)};
  const raw = await account.signTransaction({type: 'legacy', chainId: 11155111, nonce: step.nonce,
    data: call.data, value: 0n, gas: BigInt(step.gasLimit), gasPrice: BigInt(step.gasPrice)});
  await validateReplacementRaw(raw, source, 'deploy', step, call);
});

function journal(initial = {}) {
  const records = structuredClone(initial);
  return {records, files: () => Object.keys(records).map(name => name + '.json'), has: name => Object.hasOwn(records, name),
    record: name => structuredClone(records[name])};
}

test('replacement source pins the original predecessor and keeps allocator separate from administration', () => {
  const source = fixtureSource();
  const pin = {collection, admin, oldController: oldRelease.controller, runtimeHash: oldRelease.runtimeHash, idsHash};
  replacementSourceCheck(source, pin);
  for (const bad of [{chainId: 1}, {collection: allocator}, {oldController: allocator}, {oldRuntimeHash: hash('1')},
    {allocator: admin}, {allocator: zeroAddress}, {allocator: replacementAddress(source)},
    {allocator: DMX_SEPOLIA_SALE_RELAYER}, {startNonce: -1}]) {
    assert.throws(() => replacementSourceCheck({...source, ...bad}, pin));
  }
});

test('replacement calls close and nominate through old controller and keep the exact frozen price', () => {
  const source = fixtureSource();
  const inventory = {ids: [2, 7, 9], priceWei: '567'};
  const close = replacementCall('close', source, undefined, artifact);
  assert.equal(close.to, source.oldController);
  assert.deepEqual(decodeFunctionData({abi: oldControllerAbi, data: close.data}), {functionName: 'setSaleOpen', args: [false]});
  const nominate = replacementCall('nominate', source, inventory, artifact);
  assert.equal(nominate.to, source.oldController);
  const nomination = decodeFunctionData({abi: oldControllerAbi, data: nominate.data});
  assert.equal(nomination.functionName, 'transferCollectionOwnership');
  assert.equal(nomination.args[0].toLowerCase(), replacementAddress(source));
  const deploy = replacementCall('deploy', source, inventory, artifact);
  assert.equal(deploy.to, null);
  const constructor = decodeDeployData({abi: artifact.abi, bytecode: artifact.bytecode.object, data: deploy.data}).args;
  assert.deepEqual([constructor[0].toLowerCase(), constructor[1].toLowerCase(), ...constructor.slice(2)],
    [collection, admin, [2n, 7n, 9n], 567n]);
  const configure = replacementCall('allocator', source, inventory, artifact);
  assert.equal(configure.to, replacementAddress(source));
  assert.deepEqual(decodeFunctionData({abi: artifact.abi, data: configure.data}),
    {functionName: 'setAllocationOperator', args: [allocator]});
});

test('frozen unsold inventory cannot omit or restore an original reserved card', () => {
  const source = fixtureSource();
  const inventory = {chainId: 11155111, collection, oldController: source.oldController, block: 100, blockHash: hash('1'),
    closeHash: hash('2'), ids: [2, 7], issuedIds: [9], idsHash: digest([2, 7]), priceWei: '123',
    oldBalanceWei: '0', oldTokenBalance: 1, oldReceiptIds: [1_000_008]};
  frozenInventoryCheck(inventory, source, [2, 7, 9], digest);
  for (const bad of [{ids: [2], idsHash: digest([2])}, {ids: [2, 7, 9], idsHash: digest([2, 7, 9])},
    {issuedIds: [9, 9]}, {priceWei: '0'}, {oldReceiptIds: [1_000_001]}, {closeHash: 'missing'}]) {
    assert.throws(() => frozenInventoryCheck({...inventory, ...bad}, source, [2, 7, 9], digest));
  }
});

test('each signed replacement step binds chain, exact call, consecutive nonce, signer and fee', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const source = {...fixtureSource(), admin: account.address.toLowerCase()};
  const inventory = {ids: [2, 7], priceWei: '123'};
  for (const [index, name] of replacementSteps.entries()) {
    const call = replacementCall(name, source, inventory, artifact);
    const tx = {type: 'legacy', chainId: 11155111, nonce: source.startNonce + index,
      ...(call.to ? {to: call.to} : {}), data: call.data, value: 0n, gas: 100_000n, gasPrice: 1000n};
    const step = {nonce: tx.nonce, to: call.to, dataHash: keccak256(call.data), gasLimit: '100000',
      gasPrice: '1000', maximumFeeWei: '100000000'};
    const raw = await account.signTransaction(tx);
    await validateReplacementRaw(raw, source, name, step, call);
    for (const bad of [{chainId: 1}, {nonce: tx.nonce + 1}, {value: 1n}, {data: '0x01'}, {gasPrice: 1001n}]) {
      await assert.rejects(validateReplacementRaw(await account.signTransaction({...tx, ...bad}), source, name, step, call));
    }
    await assert.rejects(validateReplacementRaw(raw, {...source, admin}, name, step, call));
  }
});

test('replacement journals reject missing predecessors or historical alternatives', () => {
  assert.deepEqual(replacementSignedSteps(['source.json', 'close-signed.json', 'close-signed-1.json', 'deploy-signed.json']), ['close', 'deploy']);
  assert.throws(() => replacementSignedSteps(['deploy-signed.json']));
  assert.throws(() => replacementSignedSteps(['close-signed.json', 'close-signed-2.json']));
});

test('restored replacement attempts retain exact calls and a linked fee replacement history', async () => {
  const account = privateKeyToAccount(generatePrivateKey());
  const source = {...fixtureSource(), admin: account.address.toLowerCase()};
  const call = replacementCall('close', source, undefined, artifact);
  const sign = async price => {
    const raw = await account.signTransaction({type: 'legacy', chainId: 11155111, nonce: source.startNonce,
      to: call.to, data: call.data, gas: 100_000n, gasPrice: price});
    return {raw, hash: keccak256(raw), step: {nonce: source.startNonce, to: call.to, dataHash: keccak256(call.data),
      gasLimit: '100000', gasPrice: String(price), maximumFeeWei: String(100_000n * price)}};
  };
  const first = await sign(1000n);
  const second = {...await sign(1200n), replaces: first.hash};
  const store = journal({'close-signed': first, 'close-signed-1': second});
  await validateReplacementAttempts(['close'], store, source, undefined, artifact);
  store.records['close-signed-1'].replaces = hash('1');
  await assert.rejects(validateReplacementAttempts(['close'], store, source, undefined, artifact));
});

test('supply reconciliation handles native mints and both claimed and unclaimed allocations', () => {
  const order = hash('3');
  const result = replacementSupply({ids: [2, 7, 9, 12]}, [2, 7], [hash('0'), order, order, hash('0')], 1, 2);
  assert.equal(result.nativeIssued, 1);
  assert.equal(result.allocated, 2);
  assert.equal(result.allocatedUnissued, 1);
  assert.deepEqual(result.allocations.get(order), [7, 9]);
  assert.throws(() => replacementSupply({ids: [2, 7, 9, 12]}, [2, 7], [hash('0'), order, order, hash('0')], 2, 2));
  assert.throws(() => replacementSupply({ids: [2, 7]}, [], [order, order], 0, 1));
});

test('replacement proof requires its saved transaction, nonce and actual paid gas', () => {
  const attempts = [{hash: hash('1'), step: {nonce: 20, gasPrice: '1000', gasLimit: '100000'}}];
  const proof = {hash: hash('1'), nonce: 20, block: 123, blockHash: hash('2'), gasUsed: 80_000, feeWei: '80000000'};
  replacementProofCheck(proof, attempts);
  for (const bad of [{hash: hash('3')}, {nonce: 21}, {gasUsed: 100_001}, {feeWei: '0'}, {blockHash: 'unknown'}]) {
    assert.throws(() => replacementProofCheck({...proof, ...bad}, attempts));
  }
});

test('historical verification requires a complete deployment journal', async () => {
  const runner = new ReplacementRelease({journal: journal({'close-signed': {}})});
  await assert.rejects(runner.verify(), /complete signed Sepolia V2 release/);
});

function chainStageRunner() {
  const source = fixtureSource();
  const controller = replacementAddress(source);
  const names = replacementSteps;
  const blockHash = number => '0x' + Number(number).toString(16).padStart(64, '0');
  const heights = [75, 81, 82, 83, 84, 90];
  const changedHashes = new Map();
  const head = 103n;
  let custodyChange = {block: Infinity, balanceWei: '0', tokenBalance: 0, receiptOwner: allocator};
  const inventory = {chainId: 11155111, collection, oldController: source.oldController,
    block: 80, blockHash: blockHash(80), closeHash: hash('1'),
    ids: ids.slice(1), issuedIds: [ids[0]], idsHash: digest(ids.slice(1)), priceWei: '123',
    oldBalanceWei: '100', oldTokenBalance: 1, oldReceiptIds: [999_999 + ids[0]]};
  const attempts = Object.fromEntries(names.map((name, i) => [name, {hash: hash(String(i + 1)), raw: `0x0${i + 1}`,
    step: {nonce: source.startNonce + i, to: replacementCall(name, source, inventory, artifact).to,
      gasPrice: '1000', gasLimit: '100000', maximumFeeWei: '100000000'}}]));
  const receipts = new Map(names.map((name, i) => [name, {
    transactionHash: attempts[name].hash, blockNumber: '0x' + heights[i].toString(16), blockHash: blockHash(heights[i]),
    status: '0x1', from: admin, to: attempts[name].step.to, gasUsed: '0x5208', effectiveGasPrice: '0x3e8',
    ...(name === 'deploy' ? {contractAddress: controller} : {}),
  }]));
  const store = journal({source, inventory, 'controller-artifact': artifact, 'compiler-input': standardInput,
    ...Object.fromEntries(names.map(name => [name + '-signed', attempts[name]]))});
  const mined = (name, number) => receipts.has(name) && BigInt(receipts.get(name).blockNumber) <= number;
  const client = {
    getChainId: async () => 11155111,
    getBlockNumber: async () => head,
    getBlock: async ({blockNumber, blockTag} = {}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? head - 1n : head);
      return {number, hash: changedHashes.get(Number(number)) ?? blockHash(number), timestamp: 2000n};
    },
    getCode: async () => '0x00',
    multicall: async ({blockNumber, contracts}) => {
      if (contracts[0]?.functionName === 'ownerOf') return contracts.map(() =>
        Number(blockNumber) >= custodyChange.block ? custodyChange.receiptOwner : source.oldController);
      if (contracts[0]?.functionName === 'allocationOrderOf') return contracts.map(() => hash('0'));
      return [collection, admin, zeroAddress, 123n, 15n, BigInt(inventory.ids.length), mined('open', blockNumber),
        mined('allocator', blockNumber) ? source.allocator : zeroAddress, 0n];
    },
    request: async ({method, params}) => {
      const name = names.find(value => attempts[value].hash === params[0]);
      assert.ok(name, 'Unknown test transaction');
      assert.equal(method, 'eth_getTransactionReceipt');
      return receipts.get(name) ?? null;
    },
  };
  const runner = new ReplacementRelease({client, journal: store,
    readCredentials: () => ({integrity: source.credentialIntegrity, controls: source.credentialControls, activated: 0, activatedIds: []})});
  const loaded = {source, inventory, artifact, names};
  runner.validateJournal = async () => loaded;
  runner.collectionState = async block => ({signer: release.quoteSigner, mintingPaused: false, redemptionsPaused: source.redemptionsPaused,
    owner: mined('accept', block.number) ? controller : source.oldController,
    pendingOwner: mined('nominate', block.number) && !mined('accept', block.number) ? controller : zeroAddress,
    issuedIds: inventory.issuedIds});
  runner.oldState = async block => ({open: false, remaining: inventory.ids.length, priceWei: '123',
    balanceWei: Number(block.number) >= custodyChange.block ? custodyChange.balanceWei : inventory.oldBalanceWei,
    tokenBalance: Number(block.number) >= custodyChange.block ? custodyChange.tokenBalance : inventory.oldTokenBalance});
  return {runner, store, inventory,
    changeCustody: (block, patch = {}) => {custodyChange = {...custodyChange, block, ...patch};},
    orphan: name => {changedHashes.set(Number(BigInt(receipts.get(name).blockNumber)), hash('f'));}};
}

test('the historical snapshot must retain canonical issuance and custody', async () => {
  const stale = chainStageRunner();
  stale.inventory.blockHash = hash('f');
  await assert.rejects(stale.runner.verify(), /Frozen inventory was reorganized/);
  const changed = chainStageRunner();
  const original = changed.runner.collectionState;
  changed.runner.collectionState = async block => ({...await original(block), issuedIds: []});
  await assert.rejects(changed.runner.verify(), /Frozen issuance/);
  const released = chainStageRunner();
  released.changeCustody(80, {balanceWei: '100', tokenBalance: 1});
  await assert.rejects(released.runner.verify(), /Frozen receipt custody/);
});

test('current credentials must match the release and all activations must have paid allocations', async () => {
  const state = chainStageRunner();
  const credentials = await state.runner.readCredentials();
  state.runner.readCredentials = () => ({...credentials, integrity: 'changed'});
  await assert.rejects(state.runner.verify(), /identity changed/);
  state.runner.readCredentials = () => ({...credentials, activated: 1, activatedIds: [ids[1]]});
  await assert.rejects(state.runner.verify(), /no matching controller allocation/);
});

test('redemption activation after the snapshot preserves historical verification', async () => {
  const state = chainStageRunner();
  const original = state.runner.collectionState;
  state.runner.collectionState = async block => ({...await original(block), redemptionsPaused: block.number <= 90n});
  assert.equal((await state.runner.verify()).complete, true);
});

test('later custody changes preserve the immutable cutover proof and report current holdings', async () => {
  const state = chainStageRunner();
  state.changeCustody(91);
  const before = structuredClone(state.store.records);
  const result = await state.runner.verify();
  assert.equal(result.complete, true);
  assert.equal(result.transactionsFinalized, true);
  assert.equal(result.retainedOldReceipts, 1);
  assert.equal(result.retainedOldProceedsWei, '100');
  assert.equal(result.cutoverBlock, 90);
  assert.equal(result.currentOldReceipts, 0);
  assert.equal(result.currentOldProceedsWei, '0');
  assert.deepEqual(state.store.records, before);
});

test('cutover custody still rejects withdrawals or released receipts at the opening block', async () => {
  const withdrawal = chainStageRunner();
  withdrawal.changeCustody(90);
  await assert.rejects(withdrawal.runner.verify(), /proceeds were withdrawn before cutover/);
  const release = chainStageRunner();
  release.changeCustody(90, {balanceWei: '100', tokenBalance: 1});
  await assert.rejects(release.runner.verify(), /receipt custody changed before cutover/);
});

test('an orphaned opening cannot authorize later custody changes', async () => {
  const state = chainStageRunner();
  state.changeCustody(91);
  state.orphan('open');
  await assert.rejects(state.runner.verify(), /open has no successful canonical receipt/);
});
