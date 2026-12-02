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
  observedPriceWei: '123', redemptionsPaused: false});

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

test('default live discovery supplies the required storefront Origin', async t => {
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://api.mons.shop/ethereum/dmx-sale/config');
    assert.equal(new Headers(options.headers).get('Origin'), 'https://mons.shop');
    assert.equal(options.redirect, 'error');
    return Response.json({chainId: 11155111, collectionAddress: collection, controllerAddress: oldRelease.controller});
  });
  const runner = new ReplacementRelease({client: {}, journal: {}});
  assert.equal((await runner.fetchConfig()).controllerAddress, oldRelease.controller);
});

function journal(initial = {}) {
  const records = structuredClone(initial);
  return {records, files: () => Object.keys(records).map(name => name + '.json'), has: name => Object.hasOwn(records, name),
    record: name => structuredClone(records[name]), save: (name, value) => {
      if (Object.hasOwn(records, name)) assert.deepEqual(records[name], value);
      else records[name] = structuredClone(value);
    }};
}

test('replacement source pins the live predecessor and keeps allocator separate from administration', () => {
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

function preparedRunner() {
  const store = journal();
  let blockHash = hash('1');
  const client = {getChainId: async () => 11155111, getBlockNumber: async () => 103n,
    getBlock: async ({blockNumber, blockTag} = {}) => ({number: blockNumber ?? (blockTag === 'finalized' ? 90n : 100n),
      hash: blockHash, timestamp: 2000n}), getTransactionCount: async () => 20};
  const runner = new ReplacementRelease({client, journal: store, sign: () => assert.fail('read-only operation signed'),
    readBuild: () => ({artifact, standardInput}), readCredentials: () => ({integrity: 'a'.repeat(64), controls: 'b'.repeat(64), activated: 0, activatedIds: []}),
    fetchConfig: async () => ({chainId: 11155111, collectionAddress: collection, controllerAddress: oldRelease.controller})});
  runner.collectionState = async block => ({owner: oldRelease.controller, pendingOwner: zeroAddress,
    signer: release.quoteSigner, mintingPaused: false, redemptionsPaused: false, issuedIds: [],
    block: Number(block.number), blockHash: block.hash});
  runner.oldState = async () => ({remaining: ids.length, priceWei: '123', open: true, balanceWei: '0', tokenBalance: 0});
  return {runner, store, client, changeHash: value => { blockHash = value; }};
}

test('preparation freezes observed price and resumes original identity without rediscovering the live route', async () => {
  const {runner, store} = preparedRunner();
  const prepared = await runner.prepare(allocator);
  assert.equal(prepared.priceWei, '123');
  assert.equal(store.records.source.observedPriceWei, '123');
  const before = structuredClone(store.records);
  runner.fetchConfig = () => assert.fail('resume must not replace identity');
  await runner.prepare(allocator);
  assert.deepEqual(store.records, before);
  await assert.rejects(runner.prepare('0x' + '2'.repeat(40)), /original allocation operator/);
});

test('preparation rejects an unexpected live controller without writing a source journal', async () => {
  const {runner, store} = preparedRunner();
  runner.fetchConfig = async () => ({chainId: 11155111, collectionAddress: collection, controllerAddress: allocator});
  await assert.rejects(runner.prepare(allocator), /pinned predecessor/);
  assert.equal(store.has('source'), false);
});

test('preparation refuses the NFC relayer before freezing any replacement files', async () => {
  const {runner, store} = preparedRunner();
  await assert.rejects(runner.prepare(DMX_SEPOLIA_SALE_RELAYER), /NFC claim relayer/);
  assert.deepEqual(store.files(), []);
});

test('credential activation cannot start before opening and never excuses changed original credentials', async () => {
  const {runner, store} = preparedRunner();
  await runner.prepare(allocator);
  const source = store.record('source');
  runner.readCredentials = () => ({integrity: source.credentialIntegrity, controls: source.credentialControls,
    activated: 1, activatedIds: [ids[0]]});
  await assert.rejects(runner.checkCredentials(source), /before replacement opening/);
  await runner.checkCredentials(source, true);
  runner.readCredentials = () => ({integrity: 'changed', controls: source.credentialControls, activated: 1, activatedIds: [ids[0]]});
  await assert.rejects(runner.checkCredentials(source, true), /identity changed/);
});

test('snapshot cannot expose a pool until the close transaction is finalized', async () => {
  const {runner, store, client} = preparedRunner();
  await runner.prepare(allocator);
  runner.validateJournal = async () => ({source: store.record('source'), names: ['close']});
  store.save('close-signed', {hash: hash('2'), step: {nonce: 20, to: oldRelease.controller, gasPrice: '1000', gasLimit: '100000'}});
  client.request = async () => ({transactionHash: hash('2'), blockNumber: '0x64', blockHash: hash('1'), status: '0x1',
    from: admin, to: oldRelease.controller, gasUsed: '0x5208', effectiveGasPrice: '0x3e8'});
  await assert.rejects(runner.snapshot(), /no successful canonical receipt/);
  assert.equal(store.has('inventory'), false);
});

test('snapshot verifies the original close and rejects orphaned frozen inventory', async () => {
  const {runner, store, client, changeHash} = preparedRunner();
  await runner.prepare(allocator);
  runner.validateJournal = async () => ({source: store.record('source'), names: ['close']});
  store.save('close-signed', {hash: hash('2'), step: {nonce: 20, to: oldRelease.controller, gasPrice: '1000', gasLimit: '100000'}});
  client.request = async () => ({transactionHash: hash('2'), blockNumber: '0x50', blockHash: hash('1'), status: '0x1',
    from: admin, to: oldRelease.controller, gasUsed: '0x5208', effectiveGasPrice: '0x3e8'});
  runner.oldState = async () => ({remaining: ids.length, priceWei: '123', open: false, balanceWei: '0', tokenBalance: 0});
  const result = await runner.snapshot();
  assert.equal(result.snapshotFinalized, true);
  assert.equal(result.initialCount, ids.length);
  assert.equal(JSON.stringify(result).includes('issuedIds'), false);
  assert.equal(JSON.stringify(result).includes('"ids"'), false);
  await runner.checkSnapshot(runner.inventory());
  changeHash(hash('4'));
  await assert.rejects(runner.checkSnapshot(runner.inventory()), /reorganized/);
});

test('frozen snapshot rejects altered issuance or receipt custody even with a canonical block hash', async () => {
  const {runner, store} = preparedRunner();
  await runner.prepare(allocator);
  runner.canonicalProof = async () => ({hash: hash('2')});
  const inventory = {chainId: 11155111, collection, oldController: oldRelease.controller, block: 80, blockHash: hash('1'),
    closeHash: hash('2'), ids: ids.slice(1), issuedIds: [ids[0]], idsHash: digest(ids.slice(1)), priceWei: '123',
    oldBalanceWei: '0', oldTokenBalance: 0, oldReceiptIds: []};
  runner.oldState = async () => ({remaining: ids.length - 1, priceWei: '123', open: false, balanceWei: '0', tokenBalance: 0});
  await assert.rejects(runner.checkSnapshot(inventory), /Frozen issuance/);
});

function chainStageRunner({signedThrough = 'open', minedThrough = signedThrough} = {}) {
  const source = fixtureSource();
  const controller = replacementAddress(source);
  const names = replacementSteps.slice(0, replacementSteps.indexOf(signedThrough) + 1);
  const blockHash = number => '0x' + Number(number).toString(16).padStart(64, '0');
  const heights = [75, 81, 82, 83, 84, 90];
  const changedHashes = new Map();
  let head = 103n;
  let custodyChange = {block: Infinity, balanceWei: '0', tokenBalance: 0, receiptOwner: allocator};
  const inventory = {chainId: 11155111, collection, oldController: source.oldController,
    block: 80, blockHash: blockHash(80), closeHash: hash('1'),
    ids: ids.slice(1), issuedIds: [ids[0]], idsHash: digest(ids.slice(1)), priceWei: '123',
    oldBalanceWei: '100', oldTokenBalance: 1, oldReceiptIds: [999_999 + ids[0]]};
  const attempts = Object.fromEntries(names.map((name, i) => [name, {hash: hash(String(i + 1)), raw: `0x0${i + 1}`,
    step: {nonce: source.startNonce + i, to: replacementCall(name, source, inventory, artifact).to,
      gasPrice: '1000', gasLimit: '100000', maximumFeeWei: '100000000'}}]));
  const receipts = new Map(replacementSteps.slice(0, replacementSteps.indexOf(minedThrough) + 1).map((name, i) => [name, {
    transactionHash: attempts[name].hash, blockNumber: '0x' + heights[i].toString(16), blockHash: blockHash(heights[i]),
    status: '0x1', from: admin, to: attempts[name].step.to, gasUsed: '0x5208', effectiveGasPrice: '0x3e8',
    ...(name === 'deploy' ? {contractAddress: controller} : {}),
  }]));
  const store = journal({source, inventory, 'controller-artifact': artifact, 'compiler-input': standardInput,
    ...Object.fromEntries(names.map(name => [name + '-signed', attempts[name]]))});
  const mined = (name, number) => receipts.has(name) && BigInt(receipts.get(name).blockNumber) <= number;
  const broadcasts = [];
  const client = {
    getChainId: async () => 11155111,
    getBlockNumber: async () => head,
    getBlock: async ({blockNumber, blockTag} = {}) => {
      const number = blockNumber ?? (blockTag === 'finalized' ? head - 1n : head);
      return {number, hash: changedHashes.get(Number(number)) ?? blockHash(number), timestamp: 2000n};
    },
    getCode: async () => '0x00',
    getTransactionCount: async () => source.startNonce + receipts.size,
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
      if (method === 'eth_getTransactionReceipt') return receipts.get(name) ?? null;
      assert.equal(method, 'eth_getTransactionByHash');
      return receipts.has(name) ? {hash: attempts[name].hash, blockHash: receipts.get(name).blockHash,
        blockNumber: receipts.get(name).blockNumber} : null;
    },
    sendRawTransaction: async ({serializedTransaction}) => {
      const name = names.find(value => attempts[value].raw === serializedTransaction);
      assert.ok(name && !receipts.has(name));
      broadcasts.push(serializedTransaction);
      const number = head + 1n;
      receipts.set(name, {transactionHash: attempts[name].hash, blockNumber: '0x' + number.toString(16),
        blockHash: blockHash(number), status: '0x1', from: admin, to: attempts[name].step.to,
        gasUsed: '0x5208', effectiveGasPrice: '0x3e8'});
      head = number + 3n;
      return attempts[name].hash;
    },
  };
  const runner = new ReplacementRelease({client, journal: store, sign: () => assert.fail('Saved transaction was signed again')});
  const loaded = {source, inventory, artifact, names};
  runner.validateJournal = async () => loaded;
  runner.checkCredentials = async () => ({activated: 0, activatedIds: []});
  runner.collectionState = async block => ({signer: release.quoteSigner, mintingPaused: false, redemptionsPaused: false,
    owner: mined('accept', block.number) ? controller : source.oldController,
    pendingOwner: mined('nominate', block.number) && !mined('accept', block.number) ? controller : zeroAddress,
    issuedIds: inventory.issuedIds});
  runner.oldState = async block => ({open: false, remaining: inventory.ids.length, priceWei: '123',
    balanceWei: Number(block.number) >= custodyChange.block ? custodyChange.balanceWei : inventory.oldBalanceWei,
    tokenBalance: Number(block.number) >= custodyChange.block ? custodyChange.tokenBalance : inventory.oldTokenBalance});
  return {runner, client, store, loaded, broadcasts, attempts,
    changeCustody: (block, patch = {}) => {custodyChange = {...custodyChange, block, ...patch};},
    orphan: name => {changedHashes.set(Number(BigInt(receipts.get(name).blockNumber)), hash('f'));}};
}

test('handoff resumes a saved unsent acceptance without mistaking its signature for completion', async () => {
  const state = chainStageRunner({signedThrough: 'accept', minedThrough: 'nominate'});
  assert.equal((await state.runner.runStep('nominate')).step, 'nominate');
  assert.deepEqual(state.broadcasts, []);
  assert.equal((await state.runner.runStep('accept')).step, 'accept');
  assert.deepEqual(state.broadcasts, [state.attempts.accept.raw]);
  assert.equal(state.store.record('accept-verified').hash, state.attempts.accept.hash);
  await state.runner.runStep('nominate');
  await state.runner.runStep('accept');
  assert.deepEqual(state.broadcasts, [state.attempts.accept.raw]);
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
  assert.deepEqual(state.broadcasts, []);
});

test('cutover custody still rejects withdrawals or released receipts at the opening block', async () => {
  const withdrawal = chainStageRunner();
  withdrawal.changeCustody(90);
  await assert.rejects(withdrawal.runner.verify(), /proceeds were withdrawn before cutover/);
  const release = chainStageRunner();
  release.changeCustody(90, {balanceWei: '100', tokenBalance: 1});
  await assert.rejects(release.runner.verify(), /receipt custody changed before cutover/);
});

test('an unmined opening signature cannot relax pre-cutover custody checks', async () => {
  const state = chainStageRunner({signedThrough: 'open', minedThrough: 'allocator'});
  state.changeCustody(95);
  await assert.rejects(state.runner.runStep('allocator'), /proceeds were withdrawn before cutover/);
  assert.deepEqual(state.broadcasts, []);
});

test('an orphaned opening cannot authorize later custody changes', async () => {
  const state = chainStageRunner();
  state.changeCustody(91);
  state.orphan('open');
  await assert.rejects(state.runner.verify(), /open has no successful canonical receipt/);
  assert.deepEqual(state.broadcasts, []);
});
