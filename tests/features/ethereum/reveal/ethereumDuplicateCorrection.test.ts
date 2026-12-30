import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { duplicateCorrectionMain } from '../../../../scripts/ops/ethereumDuplicateCorrection.ts';
import { duplicateCorrectionIdentity as identity } from '../../../../shared/ethereum/installedDuplicateCorrection.ts';
import { parseDuplicateCorrectionRequest, type DuplicateCorrectionRequest, type DuplicateCorrectionResult } from '../../../../shared/ethereum/duplicateCorrection.ts';

const args = ['--deployment-id', identity.deploymentId];
const counts = { groups: 1, paintings: 2, revealed: 0, reserved: 0, keptFree: 1, toReplace: 0, replaced: 1, conflicts: 0, extraRevealed: 0 };

test('duplicate history checks the original identity and returns only aggregates without changing the journal', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'duplicate-correction-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, 'journal.json');
  const trace: string[] = [];
  const send = async (request: DuplicateCorrectionRequest): Promise<DuplicateCorrectionResult> => {
    trace.push(request.action);
    assert.deepEqual(request, { ...identity, action: request.action });
    return { ...identity, phase: 'complete', registryRevision: 18, catalogRevision: 4, privateIds: [1],
      ledger: { applied: true, appliedAtMs: 1, definitionSha256: identity.definitionSha256, operationId: identity.operationId,
        catalogRevision: 3, totals: counts, pools: [], blocks: [], privateAssignments: ['do not disclose'] } } as DuplicateCorrectionResult;
  };
  await duplicateCorrectionMain(['status', ...args], send);
  const journal = JSON.stringify(identity);
  await writeFile(path, journal);
  const result = await duplicateCorrectionMain(['verify', ...args, '--journal', path, '--expected-revision', '12'], send);
  assert.equal(result.ledger.applied, true);
  assert.equal(result.catalogRevision, 4);
  assert.ok(!JSON.stringify(result).includes('private'));
  assert.equal(await readFile(path, 'utf8'), journal);
  await writeFile(path, JSON.stringify({ ...identity, expectedRevision: 11 }));
  await assert.rejects(duplicateCorrectionMain(['inspect', ...args, '--journal', path], send), /revision/);
  assert.deepEqual(trace, ['inspect', 'verify']);
});

test('private duplicate correction commands and RPC reject obsolete writes and other identities', async () => {
  const forbidden = async () => assert.fail('Unexpected RPC');
  for (const argv of [['apply', ...args], ['inspect', ...args, '--write'], ['apply', '--write'],
    ['status', '--deployment-id', 'v17'], ['verify', ...args, '--expected-revision', '11']]) {
    await assert.rejects(duplicateCorrectionMain(argv, forbidden), /Usage|Unknown option/);
  }
  for (const invalid of [{ action: 'apply' }, { definitionSha256: 'a'.repeat(64) }, { tokenIds: [] }]) {
    assert.throws(() => parseDuplicateCorrectionRequest({ ...identity, action: 'inspect', ...invalid },
      identity), /identity/);
  }
});
