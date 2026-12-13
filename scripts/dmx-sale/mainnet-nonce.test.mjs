import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {resolve} from 'node:path';
import test from 'node:test';
import {keccak256} from 'viem';
import {privateKeyToAccount} from 'viem/accounts';
import {replacementJournal, withMainnetNonce} from './adminNonce.mjs';

const owner = privateKeyToAccount('0x' + '11'.repeat(32));
const other = privateKeyToAccount('0x' + '22'.repeat(32));
const admin = owner.address.toLowerCase();
const step = {nonce: 18};
const tier = 'dmx-sale-mainnet-v3/tiers/revision-6';
const refill = 'dmx-sale-mainnet-public-v1/fund-relayer/quote';
const activation = 'custom/redemption';

function fixture(t) {
  const operations = mkdtempSync(resolve(tmpdir(), 'dmx-nonce-'));
  t.after(() => rmSync(operations, {recursive:true, force:true}));
  const journal = path => {
    const directory = resolve(operations, path);
    mkdirSync(directory, {recursive:true});
    return replacementJournal(directory);
  };
  const guard = (path, name, options = {}, work = () => true) =>
    withMainnetNonce({journal: journal(path), admin, step, name, ...options}, work, operations);
  async function save(path, name, {wallet = owner, chainId = 1, supersedes, data = '0x01'} = {}) {
    const raw = await wallet.signTransaction({chainId, type:'eip1559', nonce:step.nonce, to:other.address, data,
      gas:50000n, maxFeePerGas:200n, maxPriorityFeePerGas:2n});
    const hash = keccak256(raw);
    journal(path).save(name + '-signed', {raw, hash, step, supersedes});
    return hash;
  }
  return {guard, save};
}

for (const [path, name] of [[tier,'configure'], [refill,'funding'], [activation,'activate']]) {
  test('signed ' + name + ' reserves its administrator nonce across restarts', async t => {
    const {guard, save} = fixture(t);
    await save(path, name);
    assert.ok(await guard(path, name));
    const competing = path === tier ? refill : tier;
    const action = path === tier ? 'funding' : 'configure';
    await assert.rejects(guard(competing, action, {}, assert.fail), /nonce 18 is reserved/);
    assert.ok(await guard(competing, action, {step:{nonce:19}}));
  });
}

test('the mainnet lock covers signing until durable storage, and ignores other networks and senders', async t => {
  const {guard, save} = fixture(t);
  await save(activation, 'activate', {chainId:11155111});
  await save(refill, 'funding', {wallet:other});
  await guard(tier, 'configure', {}, async () => {
    await assert.rejects(guard(refill, 'funding', {}, assert.fail), /Another metadata operation/);
    await save(tier, 'configure');
  });
  await assert.rejects(guard(refill, 'funding', {}, assert.fail), /reserved/);
});

test('tier supersession follows only the reviewed chain in one revision journal', async t => {
  const {guard, save} = fixture(t);
  const first = await save(tier, 'configure');
  await assert.rejects(guard(tier, 'configure-retry-1', {supersedes:keccak256('0xff')}), /matching signed tier/);
  await assert.rejects(guard(tier + '1', 'configure-retry-1', {supersedes:first}), /matching signed tier/);
  const second = await guard(tier, 'configure-retry-1', {supersedes:first},
    () => save(tier, 'configure-retry-1', {supersedes:first, data:'0x02'}));
  assert.ok(await guard(tier, 'configure-retry-1', {supersedes:first}));
  assert.ok(await guard(tier, 'configure-retry-2', {supersedes:second}));
  await assert.rejects(guard(tier, 'configure'), /reserved/);
  await save(refill, 'funding', {data:'0x03'});
  await assert.rejects(guard(tier, 'configure-retry-2', {supersedes:second}), /reserved/);
});
