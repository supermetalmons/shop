import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeJsonOnce } from '../shared/durableJsonJournal.ts';
import { appendReplacement, readAttempts } from './releaseRecovery.mjs';
import { boundedFees, transactionGasCap } from './deployment.mjs';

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
    save: (name, value) => writeJsonOnce(filename(name), value)};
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
