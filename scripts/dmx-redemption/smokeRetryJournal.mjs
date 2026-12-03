import assert from 'node:assert/strict';
import {lstatSync, readFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {writeTarotJsonOnce} from '../tarot/claimLinks.ts';
import {smokeRetryBudget} from './smokeRetry.mjs';

function validateSource(input, source) {
  assert.match(source.requestId, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
  assert.notEqual(source.requestId, input.requestId, 'A retry needs a new request');
  assert.ok(Number.isSafeInteger(source.createdAtMs) && source.createdAtMs >= input.createdAtMs);
  assert.deepEqual(source, {...input, ...smokeRetryBudget(input, source.retryGasFeeWei ?? '0'),
    requestId: source.requestId, createdAtMs: source.createdAtMs, retryOf: input.requestId},
  'The replacement changed the frozen operation');
}

export function readSmokeRetrySuccessor(parentDirectory, targetDirectory, input) {
  const path = resolve(parentDirectory, 'successor.json');
  const stat = lstatSync(path, {throwIfNoEntry: false});
  if (!stat) return null;
  assert.ok(stat.isFile() && !stat.isSymbolicLink() && (stat.mode & 0o077) === 0, 'Unsafe retry successor record');
  const record = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(record.version, 1);
  assert.equal(record.parentRequestId, input.requestId, 'The successor belongs to a different parent');
  assert.equal(record.directory, resolve(targetDirectory), 'This attempt already has a successor; resume its directory');
  validateSource(input, record.source);
  return record.source;
}

export function writeSmokeRetrySuccessor(parentDirectory, targetDirectory, input, source) {
  assert.notEqual(resolve(parentDirectory), resolve(targetDirectory), 'Use a new directory for the retry');
  validateSource(input, source);
  writeTarotJsonOnce(resolve(parentDirectory, 'successor.json'), {
    version: 1, parentRequestId: input.requestId, directory: resolve(targetDirectory), source,
  });
}
