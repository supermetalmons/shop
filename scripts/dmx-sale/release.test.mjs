import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeTarotJsonOnce } from '../tarot/claimLinks.ts';
import { appendReplacement, latestProof, readAttempts, saveProof } from './releaseRecovery.mjs';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { getContractAddress, keccak256 } from 'viem';
import { checkPurchaseControls } from './acceptance.mjs';
import { boundedFees, transactionGasCap } from './deployment.mjs';
import { validateRaw } from './release.mjs';

test('a release signature binds nonce, destination, exact payload, fees, Sepolia and the admin', async () => {
  const wallet = privateKeyToAccount(generatePrivateKey());
  const admin = wallet.address.toLowerCase();
  const nonce = 10;
  const plan = {admin, address: getContractAddress({from: admin, nonce: BigInt(nonce)}).toLowerCase(), nonce};
  const to = '0x' + 'a'.repeat(40);
  const data = '0xabcd';
  const tx = {type: 'legacy', gas: 30_000n, gasPrice: 1_000n, value: 0n, chainId: 11155111, nonce, data, to};
  const step = {nonce, to, dataHash: keccak256(data), gasLimit: '30000', gasPrice: '1000', maximumFeeWei: '30000000'};
  const raw = await wallet.signTransaction(tx);
  await validateRaw(raw, plan, step);
  for (const mutation of [{nonce: nonce + 1}, {to: null}, {chainId: 1}, {data: '0x03'}, {gas: 100_000n}, {gasPrice: 2_000n}, {value: 1n}]) {
    await assert.rejects(validateRaw(await wallet.signTransaction({...tx, ...mutation}), plan, step));
  }
});

test('deployment quotes fit transaction gas and authorized fee ceilings', () => {
  const fees = boundedFees(16_600_000n, 100n);
  assert.equal(BigInt(fees.gasLimit), transactionGasCap);
  assert.equal(BigInt(fees.maximumFeeWei), transactionGasCap * BigInt(fees.gasPrice));
  assert.throws(() => boundedFees(transactionGasCap + 1n, 100n));
  assert.throws(() => boundedFees(10_000_000n, 10_000_000_000n));
});

test('the live-sized deployment remains inside its fee ceiling after the gas clamp', () => {
  const fee = boundedFees(16_630_825n, 180_000_000n);
  assert.equal(fee.gasLimit, '16777216');
  assert.equal(fee.maximumFeeWei, (16_777_216n * 270_000_000n).toString());
});

function testJournal(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dmx-sale-recovery-'));
  t.after(() => rmSync(dir, {recursive: true}));
  const filename = name => join(dir, name + '.json');
  return {has: name => existsSync(filename(name)), record: name => JSON.parse(readFileSync(filename(name), 'utf8')),
    save: (name, value) => writeTarotJsonOnce(filename(name), value)};
}

test('legacy signed records survive replacement retries and stale fee requests', async t => {
  const journal = testJournal(t);
  const original = {hash: 'a', raw: 'first', step: {gasPrice: '1000', gasLimit: '50000', maximumFeeWei: '50000000', nonce: 10}};
  journal.save('open-signed', original);
  const request = {hash: 'a', price: 1500n};
  let signed = 0;
  const replacement = step => { signed++; return {hash: 'b', raw: 'second', step}; };
  const append = (request, signPending = replacement) => appendReplacement('open', readAttempts('open', journal), request, 0n, journal, signPending);
  await append(request, () => null);
  assert.equal(readAttempts('open', journal).length, 1);
  await append(request);
  await append(request);
  await assert.rejects(append({...request, price: 2000n}), /already has/);
  await assert.rejects(append({hash: 'wrong', price: 1300n}), /recent/);
  assert.equal(signed, 1);
  assert.deepEqual(readAttempts('open', journal)[0], original);
  assert.equal(readAttempts('open', journal)[1].replaces, original.hash);
  await append({hash: 'b', price: 2000n}, step => ({hash: 'c', raw: 'third', step}));
  await assert.rejects(append(request), /superseded/);
  assert.equal(signed, 1);
});

test('legacy verification evidence is retained when a winner is canonically re-included or changes', t => {
  const journal = testJournal(t);
  const first = {hash: 'a', blockHash: 'block-1', feeWei: '20'};
  journal.save('deploy-verified', first);
  saveProof('deploy', first, journal);
  const revised = {...first, blockHash: 'block-2'};
  saveProof('deploy', revised, journal);
  saveProof('deploy', revised, journal);
  const alternative = {hash: 'b', blockHash: 'block-3', feeWei: '25'};
  saveProof('deploy', alternative, journal);
  assert.deepEqual(latestProof('deploy', journal), alternative);
  assert.deepEqual(journal.record('deploy-verified'), first);
  assert.deepEqual(journal.record('deploy-verified-1'), revised);
  assert.ok(!journal.has('deploy-verified-3'));
  assert.throws(() => saveProof('deploy', {...alternative, feeWei: '77'}, journal), /inconsistent/i);
});


test('sellout evidence checks the inventory connection action and skips price verification', async () => {
  let clicked = false;
  const page = {
    locator: () => ({
      filter: ({hasText}) => ({waitFor: async () => assert.match('Connect wallet', hasText)}),
      isEnabled: async () => true,
      click: async () => { clicked = true; },
    }),
    getByRole: role => ({
      filter: ({hasText}) => ({waitFor: async () => {
        assert.equal(role, 'status');
        assert.ok(clicked);
        assert.match('No Ethereum wallet found.', hasText);
      }}),
    }),
  };
  assert.deepEqual(await checkPurchaseControls(page, 0),
    {maximumSelectable: 0, displayedPriceVerified: false, inventoryConnectActionVerified: true});
});
