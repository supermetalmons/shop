import assert from 'node:assert/strict';
import test from 'node:test';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {retrySmokeSource} from './smokeRetry.mjs';
import {readSmokeRetrySuccessor, writeSmokeRetrySuccessor} from './smokeRetryJournal.mjs';
import {writeTarotJsonOnce} from '../tarot/claimLinks.ts';

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'dmx-retry-lineage-'));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  const paths = ['original', 'retry-one', 'retry-two', 'sibling'].map(name => join(directory, name));
  paths.forEach(path => mkdirSync(path, {mode: 0o700}));
  const input = {version: 1, chainId: 11155111, cardId: 42, holder: 'holder', collection: 'collection',
    addressId: 'address', addressHash: 'address-hash', requestId: '11111111-1111-4111-8111-111111111111',
    maximumFeeWei: '1000', createdAtMs: 100};
  const expired = source => ({chainId: source.chainId, requestId: source.requestId, tokenIds: ['42'],
    state: 'failed', finalized: true, orderPublished: false, transactionHash: null, expiresAtMs: 1000});
  writeTarotJsonOnce(join(paths[0], 'source.json'), input);
  return {paths, input, expired};
}

test('only the latest successor can continue a failed retry budget', t => {
  const {paths: [parent, child, next, sibling], input, expired} = fixture(t);
  const original = readFileSync(join(parent, 'source.json'));
  const first = retrySmokeSource(input, expired(input), 2000, '200');
  writeSmokeRetrySuccessor(parent, child, input, first);
  writeTarotJsonOnce(join(child, 'source.json'), first);
  const second = retrySmokeSource(first, expired(first), 3000, '400');
  writeSmokeRetrySuccessor(child, next, first, second);
  assert.equal(second.maximumFeeWei, '400');
  assert.equal(second.spentFeeWei, '600');
  assert.deepEqual(readSmokeRetrySuccessor(child, next, first), second);
  assert.throws(() => readSmokeRetrySuccessor(parent, sibling, input), /already has a successor/);
  const stale = retrySmokeSource(input, expired(input), 4000, '200');
  assert.throws(() => writeSmokeRetrySuccessor(parent, sibling, input, stale), /conflicts/);
  assert.deepEqual(readFileSync(join(parent, 'source.json')), original);
  assert.equal(existsSync(join(sibling, 'source.json')), false);
});

test('interruption after parent reservation resumes the exact child source', t => {
  const {paths: [parent, child, , sibling], input, expired} = fixture(t);
  assert.equal(readSmokeRetrySuccessor(parent, child, input), null);
  const replacement = retrySmokeSource(input, expired(input), 2000, '200');
  writeSmokeRetrySuccessor(parent, child, input, replacement);
  assert.equal(existsSync(join(child, 'source.json')), false);
  const recovered = readSmokeRetrySuccessor(parent, child, input);
  assert.deepEqual(recovered, replacement);
  writeTarotJsonOnce(join(child, 'source.json'), recovered);
  writeSmokeRetrySuccessor(parent, child, input, recovered);
  assert.deepEqual(JSON.parse(readFileSync(join(child, 'source.json'), 'utf8')), replacement);
  assert.throws(() => readSmokeRetrySuccessor(parent, sibling, input), /already has a successor/);
});

test('successor records reject changed parents and budget or target tampering', t => {
  const {paths: [parent, child], input, expired} = fixture(t);
  const replacement = retrySmokeSource(input, expired(input), 2000, '200');
  assert.throws(() => writeSmokeRetrySuccessor(parent, parent, input, replacement), /new directory/);
  assert.throws(() => writeSmokeRetrySuccessor(parent, child, input, {...replacement, maximumFeeWei: '1000'}), /frozen operation/);
  writeSmokeRetrySuccessor(parent, child, input, replacement);
  assert.throws(() => readSmokeRetrySuccessor(parent, child, {...input, requestId: replacement.requestId}), /different parent/);
  const path = join(parent, 'successor.json');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  record.source.addressHash = 'different-address';
  writeFileSync(path, JSON.stringify(record));
  assert.throws(() => readSmokeRetrySuccessor(parent, child, input), /frozen operation/);
});
