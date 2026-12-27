import assert from 'node:assert/strict';
import { mkdir, readFile, readdir, rename, stat, symlink, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { finalizeReceiptOperation, verifyFinalReceiptOperation } from '../../../../scripts/ethereum-receipts/finalize.ts';
import { runReceiptOperation } from '../../../../scripts/ethereum-receipts/operation.ts';
import { receiptMetadataFixture, receiptFixtureRecipient } from '../../../helpers/ethereumReceiptMetadataFixture.ts';

const privateTransaction = JSON.stringify({ raw: 'synthetic-private-transaction', signature: 'synthetic-private-signature' });

async function addPrivateEvidence(directory: string): Promise<void> {
  for (const [name, value] of [
    ['authorization.private.json', { signature: 'synthetic-private-signature' }],
    ['transaction.private.json', JSON.parse(privateTransaction)],
    ['submission.json', { transactionHash: `0x${'a'.repeat(64)}` }],
  ] as const) await writeFile(join(directory, 'chain', name), JSON.stringify(value), { mode: 0o600 });
}

async function files(directory: string, relative = ''): Promise<string[]> {
  const result: string[] = [];
  for (const entry of await readdir(join(directory, relative), { withFileTypes: true })) {
    const name = relative ? `${relative}/${entry.name}` : entry.name;
    if (entry.isDirectory()) result.push(...await files(directory, name));
    else result.push(name);
  }
  return result.sort();
}

test('finalization preserves extra metadata, allows receipt transfers and remains verifiable and idempotent', async t => {
  const extraMetadata = { external_url: 'https://mons.shop/receipt', properties: { artist: 'Example' } };
  const fixture = await receiptMetadataFixture(t, { applied: true, receiptMetadata: extraMetadata });
  await addPrivateEvidence(fixture.directory);
  const orphan = join(fixture.directory, 'chain/.signer-Ab12Cd');
  await mkdir(orphan, { mode: 0o700 });
  await writeFile(join(orphan, 'password'), 'synthetic interrupted signer password', { mode: 0o600 });
  fixture.advance();
  fixture.state.chain!.observation.currentOwners[0].owner = receiptFixtureRecipient;
  const result = await runReceiptOperation('finalize', { directory: fixture.directory }, { metadata: fixture.dependencies }) as
    Awaited<ReturnType<typeof finalizeReceiptOperation>>;
  assert.equal(result.status, 'complete');
  await assert.rejects(stat(orphan), { code: 'ENOENT' });
  assert.ok(result.prunedFiles >= 6);
  assert.deepEqual(await files(fixture.directory), ['chain/proof.json', 'final.json', 'plan.json']);
  const body = await readFile(join(fixture.directory, 'final.json'), 'utf8');
  assert.ok(!body.includes('synthetic-private-signature') && !body.includes('synthetic-private-transaction'));
  assert.ok(!body.includes('afterJson') && !body.includes('beforeJson'));
  assert.equal((await stat(join(fixture.directory, 'final.json'))).mode & 0o777, 0o600);
  const checked = await verifyFinalReceiptOperation(fixture.directory, fixture.dependencies);
  assert.deepEqual(checked.pendingCleanupFiles, []);
  assert.equal(checked.observation.currentOwners[0].owner, receiptFixtureRecipient);
  assert.equal(checked.record.metadataVerification.objectCount, fixture.plan.tokenIds.length);
  assert.equal(checked.record.chain.finalized, true);
  for (const receiptId of fixture.plan.receiptIds) {
    const metadata = JSON.parse((await fixture.storage.get(`111k/${receiptId}.json`)).body);
    assert.equal(metadata.external_url, extraMetadata.external_url);
    assert.deepEqual(metadata.properties, extraMetadata.properties);
  }
  assert.ok(fixture.state.chainCalls.some(call => call.requireFinalized === true && call.writeObservation === false));
  const repeated = await finalizeReceiptOperation(fixture.directory, fixture.dependencies);
  assert.equal(repeated.prunedFiles, 0);
  assert.equal(repeated.recordSha256, result.recordSha256);
  assert.deepEqual(await files(fixture.directory), ['chain/proof.json', 'final.json', 'plan.json']);
});

test('incomplete publication, insufficient observation, reorg and missing finality preserve recovery journals', async t => {
  for (const scenario of ['publication', 'observation', 'reorg', 'finality'] as const) {
    await t.test(scenario, async child => {
      const fixture = await receiptMetadataFixture(child, { applied: scenario !== 'publication' });
      await addPrivateEvidence(fixture.directory);
      if (scenario !== 'observation') fixture.advance();
      if (scenario === 'reorg') fixture.state.chainError = new Error('Redemption receipt is not canonical');
      if (scenario === 'finality') fixture.state.chain!.observation.finalized = false;
      await assert.rejects(finalizeReceiptOperation(fixture.directory, fixture.dependencies),
        /publication|appl|interval|305|canonical|finalized/i);
      assert.equal(await readFile(join(fixture.directory, 'chain/transaction.private.json'), 'utf8'), privateTransaction);
      assert.ok((await files(fixture.directory)).includes('metadata/journal.json'));
      await assert.rejects(readFile(join(fixture.directory, 'final.json')), { code: 'ENOENT' });
    });
  }
});

test('unknown files and preexisting symlinks prevent pruning without changing the unknown files', async t => {
  for (const scenario of ['unknown', 'symlink'] as const) {
    await t.test(scenario, async child => {
      const fixture = await receiptMetadataFixture(child, { applied: true });
      fixture.advance();
      await addPrivateEvidence(fixture.directory);
      const outside = join(fixture.temporary, 'outside.txt');
      await writeFile(outside, 'preserve this file');
      if (scenario === 'unknown') await writeFile(join(fixture.directory, 'notes.txt'), 'user notes');
      else {
        await unlink(join(fixture.directory, 'chain/transaction.private.json'));
        await symlink(outside, join(fixture.directory, 'chain/transaction.private.json'));
      }
      await assert.rejects(finalizeReceiptOperation(fixture.directory, fixture.dependencies), /unknown|unsafe|symlink/i);
      assert.equal(await readFile(outside, 'utf8'), 'preserve this file');
      assert.ok((await files(fixture.directory)).includes('metadata/journal.json'));
      if (scenario === 'unknown') assert.equal(await readFile(join(fixture.directory, 'notes.txt'), 'utf8'), 'user notes');
    });
  }
});

test('cleanup rechecks retained evidence, pending file hashes and unknown additions immediately before deletion', async t => {
  for (const scenario of ['plan', 'proof', 'journal', 'unknown'] as const) {
    await t.test(scenario, async child => {
      const fixture = await receiptMetadataFixture(child, { applied: true });
      fixture.advance();
      await addPrivateEvidence(fixture.directory);
      let removals = 0;
      await assert.rejects(finalizeReceiptOperation(fixture.directory, { ...fixture.dependencies,
        beforePrune: async () => {
          const relative = scenario === 'plan' ? 'plan.json' : scenario === 'proof' ? 'chain/proof.json'
            : scenario === 'journal' ? 'metadata/journal.json' : 'new-user-file.txt';
          const filename = join(fixture.directory, relative);
          const previous = scenario === 'unknown' ? '' : await readFile(filename, 'utf8');
          await writeFile(filename, previous + '\n', { mode: 0o600 });
        }, removeFile: async filename => { removals++; await unlink(filename); },
      }), /changed|unknown/i);
      assert.equal(removals, 0);
      assert.equal(await readFile(join(fixture.directory, 'chain/transaction.private.json'), 'utf8'), privateTransaction);
    });
  }
});

test('replacing an evidence parent with a symlink cannot redirect cleanup outside the operation', async t => {
  const fixture = await receiptMetadataFixture(t, { applied: true });
  fixture.advance();
  await addPrivateEvidence(fixture.directory);
  const outside = join(fixture.temporary, 'external-chain');
  let removals = 0;
  await assert.rejects(finalizeReceiptOperation(fixture.directory, { ...fixture.dependencies,
    beforePrune: async () => {
      await rename(join(fixture.directory, 'chain'), outside);
      await symlink(outside, join(fixture.directory, 'chain'), 'dir');
    }, removeFile: async filename => { removals++; await unlink(filename); },
  }), /unsafe|symlink|private|directory/i);
  assert.equal(removals, 0);
  assert.equal(await readFile(join(outside, 'transaction.private.json'), 'utf8'), privateTransaction);
  assert.ok(await readFile(join(outside, 'proof.json'), 'utf8'));
});

test('interrupted pruning resumes from the durable completion record without recreating private payloads', async t => {
  const fixture = await receiptMetadataFixture(t, { applied: true });
  fixture.advance();
  await addPrivateEvidence(fixture.directory);
  let removals = 0;
  await assert.rejects(finalizeReceiptOperation(fixture.directory, { ...fixture.dependencies,
    removeFile: async filename => {
      if (++removals === 2) throw new Error('simulated interrupted cleanup');
      await unlink(filename);
    },
  }), /simulated interrupted cleanup/);
  const before = await readFile(join(fixture.directory, 'final.json'), 'utf8');
  assert.equal(removals, 2);
  const pending = await runReceiptOperation('verify', { directory: fixture.directory }, { metadata: fixture.dependencies }) as
    Awaited<ReturnType<typeof verifyFinalReceiptOperation>>;
  assert.equal(pending.status, 'cleanup-pending');
  assert.ok(pending.pendingCleanupFiles.includes('chain/transaction.private.json'));
  assert.ok(pending.pendingCleanupFiles.includes('metadata/journal.json'));
  assert.equal(await readFile(join(fixture.directory, 'final.json'), 'utf8'), before);
  const result = await finalizeReceiptOperation(fixture.directory, fixture.dependencies);
  assert.equal(result.status, 'complete');
  assert.equal(await readFile(join(fixture.directory, 'final.json'), 'utf8'), before);
  assert.deepEqual(await files(fixture.directory), ['chain/proof.json', 'final.json', 'plan.json']);
  const completed = await verifyFinalReceiptOperation(fixture.directory, fixture.dependencies);
  assert.equal(completed.status, 'complete');
  assert.deepEqual(completed.pendingCleanupFiles, []);
});
