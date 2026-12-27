import assert from 'node:assert/strict';
import test from 'node:test';
import { afterDmxSubmission, captureDmxSubmissionAnchor } from '../../../src/ethereum/dmxSubmissionAnchor.ts';
import type { EIP1193Provider } from '../../../src/wallet/injectedEthereumProviders.ts';

const buyer = '0x' + 'ab'.repeat(20);
const relayer = '0x' + 'cd'.repeat(20);
const original = '0x' + 'aa'.repeat(32);
const replacement = '0x' + 'bb'.repeat(32);
const head = { number: '0x1e', hash: original };
const anchor = { firstBlock: 30, firstBlockHash: original, nonceFloor: '0x4' };
const observation = { blockNumber: 30, blockHash: replacement, settled: true, sender: buyer, buyer, nonce: '0x4' };
const noRpc: EIP1193Provider = { request: async () => { throw new Error('Unexpected RPC request'); } };

function captureProvider(latest: unknown, confirmed: unknown, count: unknown) {
  const requests: Array<[string, unknown]> = [];
  const provider: EIP1193Provider = { request: async ({ method, params }) => {
    requests.push([method, params]);
    const tag = Array.isArray(params) ? params[0] : undefined;
    if (method === 'eth_getTransactionCount') return count;
    assert.equal(method, 'eth_getBlockByNumber');
    return tag === 'latest' ? latest : confirmed;
  } };
  return { provider, requests };
}

test('capture pins the buyer nonce to the observed head and confirms its hash before submission', async () => {
  const { provider, requests } = captureProvider(head, head, '0x4');
  assert.deepEqual(await captureDmxSubmissionAnchor(provider, buyer), anchor);
  assert.deepEqual(requests, [
    ['eth_getBlockByNumber', ['latest', false]], ['eth_getTransactionCount', [buyer, '0x1e']],
    ['eth_getBlockByNumber', ['0x1e', false]],
  ]);
});

test('capture rejects a changed or unavailable head, malformed numbers and invalid wallet nonces', async () => {
  for (const [latest, confirmed, count] of [
    [head, { ...head, hash: replacement }, '0x4'], [head, null, '0x4'], [head, { ...head, number: '0x1f' }, '0x4'],
    [null, head, '0x4'], [{ number: '0x20000000000000', hash: original }, head, '0x4'],
    [{ ...head, hash: '0x01' }, head, '0x4'], [head, head, '0x'], [head, head, '-1'],
  ]) {
    await assert.rejects(captureDmxSubmissionAnchor(captureProvider(latest, confirmed, count).provider, buyer), /Ethereum wallet state/);
  }
  await assert.rejects(captureDmxSubmissionAnchor(noRpc, '0x' + '0'.repeat(40)), /wallet address/);
});

test('legacy anchors require a later block; the saved buyer nonce floor applies only to the buyer', async () => {
  const legacy = {firstBlock: 30, nonceFloor: '0x4'};
  const later = {...observation, blockNumber: 31, settled: false};
  assert.equal(await afterDmxSubmission(noRpc, legacy, later), true);
  assert.equal(await afterDmxSubmission(noRpc, legacy, observation), false);
  assert.equal(await afterDmxSubmission(noRpc, legacy, {...later, nonce: '0x3'}), false);
  assert.equal(await afterDmxSubmission(noRpc, legacy, {...later, sender: relayer, nonce: '0x0'}), true);
  assert.equal(await afterDmxSubmission(noRpc, {firstBlock: 30}, {...later, nonce: '0x0'}), true);
});

test('the same height requires a different finalized canonical hash and the buyer nonce floor', async () => {
  const { provider, requests } = captureProvider(null, { number: '0x1e', hash: replacement }, null);
  assert.equal(await afterDmxSubmission(provider, anchor, observation), true);
  assert.equal(await afterDmxSubmission(provider, anchor, {...observation, sender: relayer, nonce: '0x0'}), true);
  assert.deepEqual(requests, Array.from({length: 2}, () => ['eth_getBlockByNumber', ['0x1e', false]]));
  for (const change of [{ settled: false }, { blockHash: original }, { blockNumber: 29 }]) {
    assert.equal(await afterDmxSubmission(noRpc, anchor, {...observation, ...change}), false);
  }
  assert.equal(await afterDmxSubmission(noRpc, {firstBlock: 30, firstBlockHash: original}, observation), false);
});

test('an absent, malformed or different current block cannot validate a same-height replacement', async () => {
  for (const current of [null, {}, head, {number: '0x1d', hash: replacement}, {number: '30', hash: replacement}]) {
    const {provider} = captureProvider(null, current, null);
    assert.equal(await afterDmxSubmission(provider, anchor, observation), false);
  }
});

test('malformed observation fields never qualify, including a forged sender that would bypass the nonce floor', async () => {
  const later = {...observation, blockNumber: 31};
  for (const invalid of [{ blockHash: '0x11' }, { sender: 'invalid' }, { sender: '0x' + '0'.repeat(40) }, { buyer: 'invalid' }, { nonce: '3' },
    { blockNumber: -1 }, { blockNumber: Number.MAX_SAFE_INTEGER + 1 }, { settled: 'yes' }]) {
    assert.equal(await afterDmxSubmission(noRpc, anchor, {...later, ...invalid} as typeof later), false);
  }
});


for (const blockNumber of [30, 31]) {
  test('an orphaned anchor permits a lower buyer nonce only against its finalized canonical history at receipt height ' + blockNumber, async () => {
    const parent = '0x' + 'cc'.repeat(32), later = '0x' + 'dd'.repeat(32);
    let headHash = replacement, floor = '0x3', parentHash = parent, reorgOnCount = false;
    const checks: unknown[] = [];
    const provider: EIP1193Provider = {request: async ({method, params}) => {
      const args = Array.isArray(params) ? params : [];
      if (method === 'eth_getBlockByNumber') {
        if (args[0] === '0x1e') return {number: '0x1e', hash: headHash, parentHash: parent};
        assert.equal(args[0], '0x1d');
        return {number: '0x1d', hash: parentHash};
      }
      assert.equal(method, 'eth_getTransactionCount');
      checks.push(args);
      if (reorgOnCount) headHash = later;
      return floor;
    }};
    const candidate = { ...observation, blockNumber, blockHash: blockNumber === 30 ? replacement : later, nonce: '0x3' };
    assert.equal(await afterDmxSubmission(provider, anchor, candidate), true);
    assert.deepEqual(checks, [[buyer, blockNumber === 30 ? '0x1d' : '0x1e']]);
    floor = '0x4';
    assert.equal(await afterDmxSubmission(provider, anchor, candidate), false);
    floor = '0x3';
    headHash = original;
    assert.equal(await afterDmxSubmission(provider, anchor, candidate), false);
    headHash = replacement; parentHash = later;
    if (blockNumber === 30) assert.equal(await afterDmxSubmission(provider, anchor, candidate), false);
    parentHash = parent; reorgOnCount = true;
    assert.equal(await afterDmxSubmission(provider, anchor, candidate), false);
    assert.equal(await afterDmxSubmission(noRpc, anchor, {...candidate, settled: false}), false);
    assert.equal(await afterDmxSubmission(noRpc, {firstBlock: 30, nonceFloor: '0x4'}, candidate), false);
  });
}
