import assert from 'node:assert/strict';
import test from 'node:test';
import {dispatchForkRead, forkReadsOnly, localForkRpc, requireLocalForkEndpoint} from './forkRpc.mjs';

const call = method => ({jsonrpc: '2.0', id: 1, method, params: []});

test('mainnet fork allows only state reads and rejects transaction, signer, and node-control methods', async () => {
  const forwarded = [];
  const forward = async payload => { forwarded.push(payload); return {result: 'read'}; };
  for (const method of ['eth_chainId', 'eth_getBlockByNumber', 'eth_getStorageAt', 'eth_getBalance', 'eth_getCode',
    'eth_getAccountInfo', 'eth_getProof', 'eth_getTransactionCount', 'eth_getTransactionReceipt']) {
    assert.equal(forkReadsOnly(call(method)), true);
    assert.deepEqual(await dispatchForkRead(call(method), forward), {result: 'read'});
  }
  assert.equal(forkReadsOnly({jsonrpc: '2.0', id: 1, method: 'eth_blockNumber'}), true);
  const reads = forwarded.length;
  for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_sendUnsignedTransaction',
    'eth_sign', 'eth_signTransaction', 'eth_signTypedData', 'eth_signTypedData_v4', 'personal_sign',
    'personal_sendTransaction', 'personal_unlockAccount', 'wallet_sendCalls', 'wallet_sendTransaction',
    'anvil_setBalance', 'anvil_impersonateAccount', 'anvil_setNonce', 'anvil_reset', 'anvil_mine',
    'evm_mine', 'evm_setNextBlockTimestamp', 'miner_start', 'debug_setHead', 'eth_call', 'eth_estimateGas']) {
    assert.equal(forkReadsOnly(call(method)), false);
    assert.equal((await dispatchForkRead(call(method), forward)).error.code, -32601);
    const denied = await dispatchForkRead([call('eth_chainId'), call(method)], forward);
    assert.ok(denied.every(result => result.error.code === -32601));
  }
  for (const payload of [[], null, {}, {...call('eth_chainId'), jsonrpc: '1.0'}, {...call('eth_chainId'), params: {}},
    Array.from({length: 101}, () => call('eth_chainId'))]) assert.equal(forkReadsOnly(payload), false);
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
