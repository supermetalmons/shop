import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { observeFenceReadiness, operatorNonceView, validateReadiness } from './credentials.mjs';
import { DMX_SEPOLIA_SALE_RELAYER, pendingOccupancyDigest } from '../../shared/ethereum/dmxSepoliaClaimFence.ts';
import { collection, ids, idsHash, root } from './sepolia.mjs';

test('readiness leaves a missing credential root untouched', t => {
  const directory = mkdtempSync(resolve(tmpdir(), 'dmx-readiness-'));
  t.after(() => rmSync(directory, {recursive: true}));
  const credentialRoot = resolve(directory, 'absent');
  const result = spawnSync(process.execPath, ['scripts/dmx-sale/credentials.mjs', 'readiness', '--credential-root', credentialRoot], {
    cwd: root, encoding: 'utf8', env: {...process.env, ETHEREUM_TAROT_RPC_URL: 'https://127.0.0.1:1'},
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /ENOENT/);
  assert.equal(existsSync(credentialRoot), false);
});

test('readiness requires a matching fence attestation and returns only aggregate evidence', () => {
  const ready = {version: 1, chainId: 11155111, collection, poolSha256: idsHash, count: 499, sponsorshipEnabled: true,
    relayerAddress: '0x0af969392e7598e577c2623bbef9c141fb505c3d', signedReservedPending: 0, chainRecoveryRequired: 0,
    latestNonce: '3', pendingNonce: '4', pendingOccupancySha256: 'b'.repeat(64), journalNextNonce: '4', nonceStatus: 'ready'};
  const status = {tokenId: 1, code: 'private', config: {chainId: 11155111, testnet: true, enabled: true, contractAddress: collection},
    saleFence: {...ready, unrelated: 'private'}};
  assert.deepEqual(validateReadiness(status, 1), ready);
  const paused = {...ready, sponsorshipEnabled: false};
  assert.deepEqual(validateReadiness({...status, config: {...status.config, enabled: false}, saleFence: paused}, 1), paused);
  for (const saleFence of [undefined, {...ready, version: 2}, {...ready, poolSha256: '0'.repeat(64)},
    {...ready, collection: '0x' + '00'.repeat(20)}, {...ready, relayerAddress: collection},
    {...ready, signedReservedPending: -1}, {...ready, chainRecoveryRequired: 0.5}, {...ready, nonceStatus: undefined},
    {...ready, journalNextNonce: '3'}, {...ready, latestNonce: '5'}, {...ready, pendingOccupancySha256: undefined},
    {...ready, pendingOccupancySha256: null}, {...ready, latestNonce:'4'}, {...ready, nonceStatus:'retry'}]) {
    assert.throws(() => validateReadiness({...status, saleFence}, 1), /attestation/);
  }
  assert.throws(() => validateReadiness({...status, tokenId: ids[0]}, ids[0]), /attestation/);
});

test('operator RPC must match the attested Sepolia nonce interval on both sides of the journal observation', async () => {
  const attested = {nonceStatus: 'ready', latestNonce: '1', pendingNonce: '2', journalNextNonce: '2', pendingOccupancySha256: 'a'.repeat(64)};
  const matching = {nonce: 1, pendingNonce: 2, pendingOccupancySha256: attested.pendingOccupancySha256};
  assert.equal(await observeFenceReadiness(async () => attested, async () => matching), attested);
  const stale = await observeFenceReadiness(async () => attested, async () => ({nonce: 2, pendingNonce: 3}));
  assert.equal(stale.nonceStatus, 'retry');
  const counters = [{nonce: 1, pendingNonce: 1}, matching];
  assert.equal((await observeFenceReadiness(async () => attested, async () => counters.shift())).nonceStatus, 'retry');
});

const hash = n => '0x' + n.toString(16).padStart(64, '0');

function operatorFixture() {
  const state = {latest: 5, pending: 7, height: '0x41', head: hash(65), parent: hash(65), reads: 0,
    transactions: [
      {from: '0x' + '0'.repeat(40), nonce: '0x5', hash: hash(700)},
      {from: DMX_SEPOLIA_SALE_RELAYER, nonce: '0x6', hash: hash(666)},
      {from: DMX_SEPOLIA_SALE_RELAYER, nonce: '0x5', hash: hash(555)},
    ]};
  const client = {
    getTransactionCount: async ({address, blockTag}) => {
      assert.equal(address, DMX_SEPOLIA_SALE_RELAYER);
      return blockTag === 'latest' ? state.latest : state.pending;
    },
    request: async ({method, params}) => {
      assert.equal(method, 'eth_getBlockByNumber');
      state.reads++;
      if (params[0] === 'latest') { assert.equal(params[1], false); return {number: state.height, hash: state.head}; }
      assert.deepEqual(params, ['pending', true]);
      return {number: '0x42', parentHash: state.parent, transactions: state.transactions};
    },
  };
  return {state, view: () => operatorNonceView(client)};
}

test('an empty fresh operator interval needs no pending block; occupied intervals bind canonical head and nonce-ordered relayer hashes', async () => {
  const f = operatorFixture();
  const digest = pendingOccupancyDigest('5', '7', [{nonce:'5', hash:hash(555)}, {nonce:'6', hash:hash(666)}], hash(65));
  const expected = {nonce:5, pendingNonce:7, pendingOccupancySha256:digest};
  assert.deepEqual(await f.view(), expected);
  assert.equal(f.state.reads, 2);
  f.state.transactions.reverse();
  f.state.transactions.push({from:'0x' + '1'.repeat(40), nonce:'0x5', hash:hash(999)});
  assert.deepEqual(await f.view(), expected);
  f.state.pending = 5;
  const reads = f.state.reads;
  assert.deepEqual(await f.view(), {nonce:5, pendingNonce:5, pendingOccupancySha256:pendingOccupancyDigest('5','5',[])});
  assert.equal(f.state.reads, reads);
});

test('equal counters cannot verify readiness with a replaced, missing or unstable operator pending view', async () => {
  const attested = {sponsorshipEnabled:true, signedReservedPending:0, chainRecoveryRequired:0, latestNonce:'5', pendingNonce:'7',
    journalNextNonce:'7', nonceStatus:'ready', pendingOccupancySha256:pendingOccupancyDigest('5','7', [
      {nonce:'5', hash:hash(555)}, {nonce:'6', hash:hash(666)}], hash(65))};
  for (const change of [
    state => { state.transactions[1].hash = hash(123); },
    state => { state.transactions.pop(); },
    state => { state.transactions[1].nonce = '0x5'; },
    state => { state.transactions = state.transactions.map(tx => tx.hash); },
    state => { state.parent = hash(64); },
    state => { state.parent = state.head = hash(66); },
    state => { state.transactions[0].from = null; },
  ]) {
    const f = operatorFixture();
    const read = () => observeFenceReadiness(async () => attested, f.view);
    assert.equal((await read()).nonceStatus, 'ready');
    change(f.state);
    const changed = await read();
    assert.equal(changed.nonceStatus, 'retry');
    assert.equal(changed.pendingOccupancySha256, null);
    assert.ok(!JSON.stringify(changed).includes(hash(555)));
  }
  const moving = operatorFixture();
  const shifted = await observeFenceReadiness(async () => {
    moving.state.transactions[1].hash = hash(123);
    return attested;
  }, moving.view);
  assert.equal(shifted.nonceStatus, 'retry');
});
