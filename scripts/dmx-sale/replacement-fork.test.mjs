import assert from 'node:assert/strict';
import test from 'node:test';
import { dispatchForkRead, remainingForkCards } from './replacement-fork.mjs';
import { ids } from './sepolia.mjs';

const call = method => ({jsonrpc: '2.0', id: 1, method, params: []});

test('replacement fork forwards only the existing read-only allowlist and rejects whole mixed batches', async () => {
  const forwarded = [];
  const forward = async payload => { forwarded.push(payload); return {result: 'read'}; };
  assert.deepEqual(await dispatchForkRead(call('eth_getStorageAt'), forward), {result: 'read'});
  for (const method of ['eth_sendTransaction', 'eth_sendRawTransaction', 'eth_sign', 'personal_sign', 'anvil_setBalance', 'anvil_impersonateAccount']) {
    assert.equal((await dispatchForkRead(call(method), forward)).error.code, -32601);
    const denied = await dispatchForkRead([call('eth_chainId'), call(method)], forward);
    assert.ok(denied.every(result => result.error.code === -32601));
  }
  assert.equal(forwarded.length, 1);
});

test('replacement fork derives exact unissued original supply and rejects mismatched snapshots', () => {
  const flags = ids.map((_, index) => index < 4);
  assert.deepEqual(remainingForkCards(flags, ids.length - 4), ids.slice(4));
  assert.throws(() => remainingForkCards(flags, ids.length));
  assert.throws(() => remainingForkCards(flags.slice(1), ids.length - 5));
  assert.throws(() => remainingForkCards(ids.map(() => true), 0));
});
