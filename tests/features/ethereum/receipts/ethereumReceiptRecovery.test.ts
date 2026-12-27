import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmod, link, mkdir, mkdtemp, readFile, readdir, realpath, rm, rmdir, stat, symlink, writeFile } from 'node:fs/promises';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import { withMetadataLock } from '../../../../scripts/ethereum-metadata/lock.ts';
import { ensureReceiptDirectory, operationPaths } from '../../../../scripts/ethereum-receipts/files.ts';
import { runReceiptOperation } from '../../../../scripts/ethereum-receipts/operation.ts';
import { recoverReceiptJournalTemporaryFiles } from '../../../../scripts/ethereum-receipts/recovery.ts';
import { receiptMetadataFixture } from '../../../helpers/ethereumReceiptMetadataFixture.ts';

async function directoryFor(t: TestContext): Promise<string> {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'receipt-recovery-')));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await ensureReceiptDirectory(directory);
  return directory;
}
const recover = (directory: string) => withMetadataLock(operationPaths(directory).lock,
  () => recoverReceiptJournalTemporaryFiles(directory));

function interruptWriter(directory: string, relative: string, linked: boolean, replace = false): number {
  const lockModule = new URL('../../../../scripts/ethereum-metadata/lock.ts', import.meta.url).href;
  const journalModule = new URL('../../../../scripts/shared/durableJsonJournal.ts', import.meta.url).href;
  const paths = operationPaths(directory);
  const script = `import { link } from 'node:fs/promises';
    import { withMetadataLock } from ${JSON.stringify(lockModule)};
    import { writeDurableJsonJournalAsync } from ${JSON.stringify(journalModule)};
    await withMetadataLock(${JSON.stringify(paths.lock)}, () => withMetadataLock(${JSON.stringify(join(paths.metadata, '.lock'))},
      () => writeDurableJsonJournalAsync({filePath:${JSON.stringify(join(directory, relative))},
        value:{signature:'synthetic interrupted signature'},mode:${JSON.stringify(replace ? 'replace' : 'create')}},
        {link:async (...args) => {if (${linked}) await link(...args); process.exit(86);},rename:async()=>process.exit(86)})));`;
  const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
    { encoding: 'utf8', timeout: 10000 });
  assert.equal(child.status, 86, child.stderr);
  return child.pid;
}

test('interrupted journal writers recover unlinked and canonical hard-linked temporaries without promoting bytes', async t => {
  for (const relative of ['plan.json', 'chain/authorization.private.json', 'metadata/journal.json']) {
    for (const linked of [false, true]) await t.test(`${relative}: ${linked ? 'linked' : 'unlinked'}`, async child => {
      const directory = await directoryFor(child), path = join(directory, relative);
      interruptWriter(directory, relative, linked);
      const before = linked ? await readFile(path) : null;
      await recover(directory);
      const parent = relative.includes('/') ? join(directory, relative.split('/')[0]) : directory;
      assert.ok(!(await readdir(parent)).some(name => name.endsWith('.tmp')));
      await assert.rejects(stat(join(directory, 'metadata/.lock')), { code: 'ENOENT' });
      if (linked) {
        assert.deepEqual(await readFile(path), before);
        assert.equal((await stat(path)).nlink, 1);
      } else await assert.rejects(stat(path), { code: 'ENOENT' });
    });
  }
});

test('interrupted replacement writes preserve the prior canonical journal exactly', async t => {
  const directory = await directoryFor(t), relative = 'metadata/progress.json', path = join(directory, relative);
  const original = '{"version":1,"completed":["1000001"]}\n';
  await writeFile(path, original, { mode: 0o600 });
  interruptWriter(directory, relative, false, true);
  await recover(directory);
  assert.equal(await readFile(path, 'utf8'), original);
  assert.deepEqual(await readdir(join(directory, 'metadata')), ['progress.json']);
});

test('startup recovery removes interrupted journals and a stale nested lock before finalization inventory', async t => {
  const fixture = await receiptMetadataFixture(t, { applied: true });
  fixture.advance();
  interruptWriter(fixture.directory, 'chain/authorization.private.json', false);
  const result = await runReceiptOperation('finalize', { directory: fixture.directory }, { metadata: fixture.dependencies }) as { status: string };
  assert.equal(result.status, 'complete');
  assert.deepEqual((await readdir(fixture.directory)).sort(), ['chain', 'final.json', 'plan.json']);
});

test('empty and partial ownership writes remain recoverable before a lock is acquired', async t => {
  for (const parent of ['', 'metadata']) for (const partial of ['', '{"id":']) {
    await t.test(`${parent || 'root'}: ${partial ? 'partial' : 'empty'}`, async child => {
      const fixture = await receiptMetadataFixture(child, { applied: true });
      fixture.advance();
      const paths = operationPaths(fixture.directory), containing = join(fixture.directory, parent);
      const lockModule = new URL('../../../../scripts/ethereum-metadata/lock.ts', import.meta.url).href;
      const script = `import fs from 'node:fs/promises';
        import { syncBuiltinESMExports } from 'node:module';
        const original = fs.open;
        fs.open = async (path, ...args) => {
          const handle = await original(path, ...args);
          if (String(path).startsWith(${JSON.stringify(join(containing, '..lock-'))}) && String(path).includes('.owner-')) {
            await handle.writeFile(${JSON.stringify(partial)});
            await handle.sync();
            process.exit(86);
          }
          return handle;
        };
        syncBuiltinESMExports();
        const { withMetadataLock } = await import(${JSON.stringify(lockModule)});
        await withMetadataLock(${JSON.stringify(paths.lock)}, async () => {
          if (${Boolean(parent)}) await withMetadataLock(${JSON.stringify(join(paths.metadata, '.lock'))}, async () => {});
        });`;
      const interrupted = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script],
        { encoding: 'utf8', timeout: 10000 });
      assert.equal(interrupted.status, 86, interrupted.stderr);
      const temporary = (await readdir(containing)).find(name => name.startsWith('..lock-'))!;
      assert.ok(temporary);
      const [staging] = await readdir(join(containing, temporary));
      assert.match(staging, /\.json\.owner-[a-f0-9]{64}-\d+\.tmp$/);
      assert.equal(await readFile(join(containing, temporary, staging), 'utf8'), partial);
      const result = await runReceiptOperation('finalize', { directory: fixture.directory }, { metadata: fixture.dependencies }) as { status: string };
      assert.equal(result.status, 'complete');
      await assert.rejects(stat(join(containing, temporary)), { code: 'ENOENT' });
    });
  }
});

test('partial ownership staging preserves active and foreign acquisition attempts', async t => {
  for (const parent of ['', 'metadata']) for (const foreign of [false, true]) {
    await t.test(`${parent || 'root'}: ${foreign ? 'foreign' : 'active'}`, async child => {
      const directory = await directoryFor(child), containing = join(directory, parent);
      const temporary = await mkdtemp(join(containing, '..lock-'));
      const hostHash = createHash('sha256').update(foreign ? `${hostname()}-foreign` : hostname()).digest('hex');
      const marker = join(temporary, `${randomUUID()}.json.owner-${hostHash}-${process.pid}.tmp`);
      await writeFile(marker, '{', { mode: 0o600 });
      await assert.rejects(recover(directory), /Another host|Another process/);
      assert.equal(await readFile(marker, 'utf8'), '{');
    });
  }
});

test('an unpublished owner staging file is never accepted as an acquired metadata lock', async t => {
  const directory = await directoryFor(t), paths = operationPaths(directory);
  const lock = join(paths.metadata, '.lock');
  await mkdir(lock, { mode: 0o700 });
  const hostHash = createHash('sha256').update(hostname()).digest('hex');
  const marker = join(lock, `${randomUUID()}.json.owner-${hostHash}-${process.pid}.tmp`);
  await writeFile(marker, '', { mode: 0o600 });
  await assert.rejects(recover(directory), /Unrecognized receipt recovery lock/);
  assert.equal(await readFile(marker, 'utf8'), '');
});

test('recovery preserves active and foreign nested metadata locks and all pending journals', async t => {
  for (const foreign of [false, true]) await t.test(foreign ? 'foreign' : 'active', async child => {
    const directory = await directoryFor(child), paths = operationPaths(directory);
    const id = randomUUID(), lock = join(paths.metadata, '.lock'), marker = join(lock, `${id}.json`);
    await mkdir(lock, { mode: 0o700 });
    const owner = JSON.stringify({ id, host: foreign ? `${hostname()}-foreign` : hostname(), pid: process.pid });
    await writeFile(marker, owner, { mode: 0o600 });
    const temporary = join(paths.chain, `authorization.private.json.${randomUUID()}.tmp`);
    await writeFile(temporary, 'synthetic password-free partial journal', { mode: 0o600 });
    await assert.rejects(recover(directory), /Another metadata operation owns/);
    assert.equal(await readFile(marker, 'utf8'), owner);
    assert.equal(await readFile(temporary, 'utf8'), 'synthetic password-free partial journal');
  });
});

test('recovery rejects unknown, public, symlink and unrelated hard-linked journal temporaries without deleting them', async t => {
  for (const scenario of ['unknown', 'public', 'symlink', 'hardlink', 'canonical-symlink']) await t.test(scenario, async child => {
    const directory = await directoryFor(child), paths = operationPaths(directory);
    const outside = join(directory, 'preserved.txt');
    await writeFile(outside, 'preserve these bytes', { mode: 0o600 });
    const name = `${scenario === 'unknown' ? 'unknown.json' : 'authorization.private.json'}.${randomUUID()}.tmp`;
    const temporary = join(paths.chain, name);
    if (scenario === 'symlink') await symlink(outside, temporary);
    else if (scenario === 'hardlink') await link(outside, temporary);
    else {
      await writeFile(temporary, 'partial synthetic journal', { mode: 0o600 });
      if (scenario === 'public') await chmod(temporary, 0o644);
      if (scenario === 'canonical-symlink') await symlink(outside, paths.authorization);
    }
    await assert.rejects(recover(directory), /Unrecognized|Unsafe|unknown hard link/);
    assert.ok((await readdir(paths.chain)).includes(name));
    assert.equal(await readFile(outside, 'utf8'), 'preserve these bytes');
  });
});

test('recovery removes only empty or inactive local lock acquisition directories', async t => {
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)']);
  assert.equal(exited.status, 0);
  for (const parent of ['', 'metadata']) {
    for (const scenario of ['empty', 'inactive', 'active', 'foreign', 'unknown', 'symlink']) await t.test(`${parent || 'root'}: ${scenario}`, async child => {
      const directory = await directoryFor(child), containing = join(directory, parent);
      const temporary = await mkdtemp(join(containing, '..lock-'));
      if (scenario === 'symlink') {
        await rmdir(temporary);
        await symlink(join(directory, 'chain'), temporary);
      } else if (scenario === 'unknown') await writeFile(join(temporary, 'unknown.txt'), 'preserve', { mode: 0o600 });
      else if (scenario !== 'empty') {
        const id = randomUUID();
        await writeFile(join(temporary, `${id}.json`), JSON.stringify({ id,
          host: scenario === 'foreign' ? `${hostname()}-foreign` : hostname(),
          pid: scenario === 'active' ? process.pid : exited.pid }), { mode: 0o644 });
      }
      if (scenario === 'empty' || scenario === 'inactive') {
        await recover(directory);
        await assert.rejects(stat(temporary), { code: 'ENOENT' });
      } else {
        await assert.rejects(recover(directory), /Another|Unrecognized|Unsafe/);
        assert.ok((await readdir(containing)).some(name => join(containing, name) === temporary));
      }
    });
  }
});

test('recovery requires the operation lock and leaves an already-pruned metadata directory absent', async t => {
  const directory = await directoryFor(t), paths = operationPaths(directory);
  await rmdir(paths.metadata);
  await assert.rejects(recoverReceiptJournalTemporaryFiles(directory), /requires the operation lock/);
  await recover(directory);
  await assert.rejects(stat(paths.metadata), { code: 'ENOENT' });
});
