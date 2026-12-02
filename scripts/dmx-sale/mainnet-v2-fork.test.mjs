import assert from 'node:assert/strict';
import test from 'node:test';
import {decodeAbiParameters, decodeFunctionData, encodeFunctionResult, keccak256, parseAbi, parseAbiParameters, toHex, zeroAddress} from 'viem';
import {dispatchMainnetV2ForkRead, localForkRpc, mainnetV2CreationData, mainnetV2ForkReadsOnly,
  requireLocalForkEndpoint, existingMainnetV2ForkController} from './mainnet-v2-fork.mjs';
import {admin, collection, reservedIds, unitPriceWei} from './mainnet-state.mjs';

const call = method => ({jsonrpc: '2.0', id: 1, method, params: []});

test('mainnet fork allows only state reads and rejects transaction, signer, and node-control methods', async () => {
  const forwarded = [];
  const forward = async payload => { forwarded.push(payload); return {result: 'read'}; };
  for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_getStorageAt', 'eth_getBalance', 'eth_getCode',
    'eth_getAccountInfo', 'eth_getProof', 'eth_getTransactionCount', 'eth_getTransactionReceipt']) {
    assert.equal(mainnetV2ForkReadsOnly(call(method)), true);
    assert.deepEqual(await dispatchMainnetV2ForkRead(call(method), forward), {result: 'read'});
  }
  assert.equal(mainnetV2ForkReadsOnly({jsonrpc: '2.0', id: 1, method: 'eth_blockNumber'}), true);
  const reads = forwarded.length;
  for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_sendUnsignedTransaction',
    'eth_sign', 'eth_signTransaction', 'eth_signTypedData', 'eth_signTypedData_v4', 'personal_sign',
    'personal_sendTransaction', 'personal_unlockAccount', 'wallet_sendCalls', 'wallet_sendTransaction',
    'anvil_setBalance', 'anvil_impersonateAccount', 'anvil_setNonce', 'anvil_reset', 'anvil_mine',
    'evm_mine', 'evm_setNextBlockTimestamp', 'miner_start', 'debug_setHead', 'eth_call', 'eth_estimateGas']) {
    assert.equal(mainnetV2ForkReadsOnly(call(method)), false);
    assert.equal((await dispatchMainnetV2ForkRead(call(method), forward)).error.code, -32601);
    const denied = await dispatchMainnetV2ForkRead([call('eth_chainId'), call(method)], forward);
    assert.ok(denied.every(result => result.error.code === -32601));
  }
  for (const payload of [[], null, {}, {...call('eth_chainId'), jsonrpc: '1.0'}, {...call('eth_chainId'), params: {}},
    Array.from({length: 101}, () => call('eth_chainId'))]) assert.equal(mainnetV2ForkReadsOnly(payload), false);
  assert.equal(forwarded.length, reads);
});

test('local mutations cannot use an upstream endpoint or follow an endpoint change', async () => {
  for (const url of ['https://eth-mainnet.example', 'http://localhost:8545', 'http://127.0.0.2:8545',
    'https://127.0.0.1:8545', 'http://user@127.0.0.1:8545', 'http://127.0.0.1:8545/upstream',
    'http://127.0.0.1:8545/?target=mainnet']) assert.throws(() => requireLocalForkEndpoint(url), /loopback Anvil/);
  const calls = [];
  const anvil = {rpcUrl: 'http://127.0.0.1:34567', rpc: async (method, params) => { calls.push({method, params}); return 'local'; }};
  const rpc = localForkRpc(anvil);
  assert.equal(await rpc('eth_sendTransaction', [{}]), 'local');
  anvil.rpcUrl = 'https://eth-mainnet.example';
  assert.throws(() => rpc('eth_sendTransaction', [{}]), /loopback Anvil/);
  assert.equal(calls.length, 1);
});

test('the rehearsal builds the current four-argument V2 constructor at 0.12 ETH from the mainnet reserve', () => {
  const inputs = ['address', 'address', 'uint256[]', 'uint256'].map((type, index) => ({type, name: `arg${index}`}));
  const artifact = {abi: [{type: 'constructor', inputs, stateMutability: 'nonpayable'}], bytecode: {object: '0x6000'}};
  const creation = mainnetV2CreationData(artifact);
  const args = decodeAbiParameters(parseAbiParameters('address, address, uint256[], uint256'), `0x${creation.slice(6)}`);
  assert.equal(args[0].toLowerCase(), collection);
  assert.equal(args[1].toLowerCase(), admin);
  assert.deepEqual(args[2].map(Number), reservedIds);
  assert.equal(args[3], BigInt(unitPriceWei));
  assert.equal(args[3], 120000000000000000n);
  assert.throws(() => mainnetV2CreationData({...artifact, abi: [{...artifact.abi[0], inputs: inputs.slice(0, 3)}]}), /V2 constructor/);
});

function deployedFixture() {
  const controller = `0x${'22'.repeat(20)}`, allocator = `0x${'33'.repeat(20)}`;
  const runtime = '0x6001600055';
  const abi = parseAbi(['function owner() view returns(address)', 'function pendingOwner() view returns(address)',
    'function collection() view returns(address)', 'function allocationOperator() view returns(address)',
    'function PRICE() view returns(uint256)', 'function MAX_QUANTITY() view returns(uint256)',
    'function remaining() view returns(uint256)', 'function allocatedCount() view returns(uint256)',
    'function saleOpen() view returns(bool)']);
  const release = {chainId: 1, contractName: 'DMXSaleControllerV2', collection, controller, controllerOwner: admin,
    collectionOwner: controller, unitPriceWei, allTransactionsFinalized: true, allocationOperator: allocator,
    runtimeKeccak256: keccak256(runtime), transactions: Object.fromEntries(['deploy', 'nominate', 'accept', 'allocator']
      .map((name, index) => [name, {block: index + 10, blockHash: `0x${String(index + 1).repeat(64)}`, finalized: true}]))};
  const anchor = {number: '0x64', hash: `0x${'a'.repeat(64)}`};
  const artifact = {abi, deployedBytecode: {object: runtime, immutableReferences: {}}};
  const state = {collectionOwner: controller, collectionPendingOwner: zeroAddress, runtime,
    controller: {collection, owner: admin, pendingOwner: zeroAddress, PRICE: BigInt(unitPriceWei), MAX_QUANTITY: 15n,
      remaining: 499n, allocatedCount: 0n, saleOpen: false, allocationOperator: allocator}};
  const calls = [];
  const rpc = async (method, params) => {
    calls.push({method, params});
    if (method === 'eth_getCode') {assert.equal(params[0], controller); return state.runtime;}
    if (method === 'eth_getBlockByNumber') {
      const proof = Object.values(release.transactions).find(proof => toHex(proof.block) === params[0]);
      assert.ok(proof); return {number: params[0], hash: proof.blockHash};
    }
    assert.equal(method, 'eth_call', 'Controller detection must not mutate the local fork');
    const request = params[0];
    const {functionName} = decodeFunctionData({abi, data: request.data});
    const value = request.to === collection ? functionName === 'owner' ? state.collectionOwner : state.collectionPendingOwner
      : state.controller[functionName];
    return encodeFunctionResult({abi, functionName, result: value});
  };
  return {rpc, calls, state, artifact, anchor, release, controller, allocator};
}

test('post-handoff rehearsal reuses the verified closed V2 and its existing allocator at the current anchor', async () => {
  const f = deployedFixture();
  assert.deepEqual(await existingMainnetV2ForkController(f.rpc, f.artifact, f.anchor, f.release), {
    controller: f.controller, allocator: f.allocator, runtime: f.state.runtime,
  });
  assert.equal(f.calls.filter(call => call.method === 'eth_getBlockByNumber').length, 4);
  assert.ok(f.calls.every(call => ['eth_call', 'eth_getCode', 'eth_getBlockByNumber'].includes(call.method)));
});

test('pre-handoff rehearsal retains the local deployment route without requiring a deployed controller', async () => {
  const f = deployedFixture();
  f.state.collectionOwner = admin;
  assert.equal(await existingMainnetV2ForkController(f.rpc, f.artifact, f.anchor, f.release), null);
  assert.deepEqual(f.calls.map(call => call.method), ['eth_call', 'eth_call']);
});

test('current-anchor reuse rejects changed ownership, runtime, price, sale, inventory, and allocator controls', async () => {
  for (const mutate of [
    f => { f.state.collectionOwner = `0x${'44'.repeat(20)}`; },
    f => { f.state.collectionPendingOwner = admin; },
    f => { f.state.runtime = '0x6000'; },
    f => { f.artifact.deployedBytecode.object = '0x6000'; },
    f => { f.state.controller.collection = f.controller; },
    f => { f.state.controller.owner = f.allocator; },
    f => { f.state.controller.pendingOwner = f.allocator; },
    f => { f.state.controller.PRICE = 1n; },
    f => { f.state.controller.MAX_QUANTITY = 14n; },
    f => { f.state.controller.saleOpen = true; },
    f => { f.state.controller.remaining = 498n; },
    f => { f.state.controller.allocatedCount = 1n; },
    f => { f.state.controller.allocationOperator = zeroAddress; },
    f => { f.release.allocationOperator = zeroAddress; },
    f => { f.anchor.number = '0x0c'; },
    f => { f.release.transactions.accept.finalized = false; },
  ]) {
    const f = deployedFixture();
    mutate(f);
    await assert.rejects(existingMainnetV2ForkController(f.rpc, f.artifact, f.anchor, f.release));
  }
});

test('current-anchor reuse rejects a noncanonical published handoff before local transactions', async () => {
  const f = deployedFixture();
  const rpc = async (method, params) => method === 'eth_getBlockByNumber'
    ? {number: params[0], hash: `0x${'f'.repeat(64)}`} : f.rpc(method, params);
  await assert.rejects(existingMainnetV2ForkController(rpc, f.artifact, f.anchor, f.release), /not canonical/);
});
