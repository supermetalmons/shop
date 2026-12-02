import assert from 'node:assert/strict';
import test from 'node:test';
import {decodeAbiParameters, parseAbiParameters} from 'viem';
import {dispatchMainnetV2ForkRead, localForkRpc, mainnetV2CreationData, mainnetV2ForkReadsOnly,
  requireLocalForkEndpoint} from './mainnet-v2-fork.mjs';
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
