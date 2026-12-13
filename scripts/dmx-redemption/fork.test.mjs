import assert from 'node:assert/strict';
import test from 'node:test';
import {decodeFunctionData, encodeAbiParameters} from 'viem';
import {activationAbi} from './activation.mjs';
import {checkV3ForkContinuity, ensureForkRedemptionsPaused, redemptionReadOnlyProxy} from './fork.mjs';

test('V3 fork checks the predecessor stock and custody alongside current discount usage', async () => {
  const pin = {controller:'active', predecessor:'old', collection:'cards'};
  const calls = [];
  const state = {saleOpen:false, remaining:461n, totalDiscountedMints:5n, balanceOf:32n};
  const view = async (address, abi, name, args) => {
    assert.ok(abi.some(item => item.name === name));
    calls.push([address, name, args]);
    return state[name];
  };
  assert.equal(await checkV3ForkContinuity({}, assert.fail), undefined);
  assert.deepEqual(await checkV3ForkContinuity(pin, view), {previousStock:461, custody:32, discounted:5});
  assert.deepEqual(calls, [['old','saleOpen',undefined], ['old','remaining',undefined], ['cards','balanceOf',['old']],
    ['active','totalDiscountedMints',undefined]]);
  state.saleOpen = true;
  await assert.rejects(checkV3ForkContinuity(pin, view), /remain closed/);
});

test('the redemption fork upstream permits reads and rejects every public signing or broadcast method', async () => {
  const forwarded = [];
  const proxy = await redemptionReadOnlyProxy({request: async value => { forwarded.push(value); return '0x1'; }});
  const call = async method => {
    const response = await fetch(proxy.rpcUrl, {method: 'POST', headers: {'Content-Type': 'application/json'},
      body: JSON.stringify({jsonrpc: '2.0', id: 1, method, params: []})});
    return response.json();
  };
  try {
    assert.equal((await call('eth_chainId')).result, '0x1');
    for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_sign', 'personal_sign',
      'anvil_setBalance', 'anvil_impersonateAccount', 'wallet_sendCalls']) {
      assert.equal((await call(method)).error.code, -32601);
    }
    assert.deepEqual(forwarded, [{method: 'eth_chainId', params: []}]);
    assert.equal(proxy.counts.blockedRequests, 7);
  } finally { proxy.stop(); }
});


for (const initiallyPaused of [true, false]) {
  test(`the local fork establishes a paused start from ${initiallyPaused ? 'paused' : 'active'} redemption without changing sale controls`, async () => {
    const pin = {admin: '0x' + '11'.repeat(20), controller: '0x' + '22'.repeat(20), collection: '0x' + '33'.repeat(20)};
    const state = {paused: initiallyPaused, saleOpen: true, signer: 'unchanged'};
    const writes = [];
    const anvil = {rpcUrl: 'http://127.0.0.1:8545', rpc: async (method, params) => {
      if (method === 'eth_sendTransaction') {
        const [tx] = params;
        assert.equal(tx.from, pin.admin);
        assert.equal(tx.to, pin.controller);
        assert.equal(tx.value, '0x0');
        const call = decodeFunctionData({abi: activationAbi, data: tx.data});
        assert.equal(call.functionName, 'setRedemptionsPaused');
        assert.deepEqual(call.args, [true]);
        state.paused = true;
        writes.push(tx);
        return '0x' + '44'.repeat(32);
      }
      if (method === 'eth_getTransactionReceipt') return {status: '0x1'};
      assert.equal(method, 'eth_call');
      assert.equal(params[0].to, pin.collection);
      return encodeAbiParameters([{type: 'bool'}], [state.paused]);
    }};
    assert.equal(await ensureForkRedemptionsPaused(anvil, pin, initiallyPaused), !initiallyPaused);
    assert.deepEqual(state, {paused: true, saleOpen: true, signer: 'unchanged'});
    assert.equal(writes.length, initiallyPaused ? 0 : 1);
  });
}

test('fork setup rejects a public RPC endpoint before any local normalization write', async () => {
  let called = false;
  await assert.rejects(ensureForkRedemptionsPaused({rpcUrl: 'https://rpc.example.com', rpc: async () => { called = true; }}, {}, false), /loopback|local|127\.0\.0\.1/i);
  assert.equal(called, false);
});
