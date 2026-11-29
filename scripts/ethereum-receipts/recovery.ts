import assert from 'node:assert/strict';
import { lstat, open, readdir, rmdir, unlink } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import { hostname } from 'node:os';
import { join } from 'node:path';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { parseOwnershipStagingName } from '../shared/ownershipFile.ts';
import { assertReceiptDirectory, operationPaths, readReceiptJson } from './files.ts';

const journalNames = {
  root: new Set(['plan.json', 'final.json']),
  chain: new Set(['authorization.private.json', 'transaction.private.json', 'submission.json', 'proof.json', 'observation.json']),
  metadata: new Set(['journal.json', 'application.json', 'progress.json', 'verification.json', 'observation.json']),
};
const uuid = '[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}';
const temporaryName = new RegExp(`^(.+)\\.(${uuid})\\.tmp$`);
const markerName = new RegExp(`^${uuid}\\.json$`);
type LockOwner = { id: string; host: string; pid: number };
type RecoveryLock = { owner: LockOwner; marker: string };

async function statIfPresent(path: string): Promise<Stats | null> {
  try { return await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
}
function requirePrivateFile(entry: Stats, uid: number): void {
  assert.ok(entry.isFile() && !entry.isSymbolicLink() && entry.uid === uid && (entry.mode & 0o077) === 0 &&
    entry.size <= 32 * 1024 * 1024, 'Unsafe receipt journal temporary or canonical file');
}
async function requireLock(path: string, uid: number, owned: boolean, staging = false): Promise<RecoveryLock | null> {
  const entry = await statIfPresent(path);
  if (!entry) { assert.ok(!owned, 'Receipt recovery requires the operation lock'); return null; }
  assert.ok(entry.isDirectory() && !entry.isSymbolicLink() && entry.uid === uid && (entry.mode & 0o077) === 0,
    'Unsafe receipt recovery lock');
  const entries = await readdir(path);
  if (!entries.length) { assert.ok(!owned, 'Receipt recovery requires an owned lock'); return null; }
  const staged = staging && entries.length === 1 ? parseOwnershipStagingName(entries[0]) : null;
  assert.ok(entries.length === 1 && (markerName.test(entries[0]) || staged && markerName.test(staged.target)),
    'Unrecognized receipt recovery lock');
  const marker = await lstat(join(path, entries[0]));
  assert.ok(marker.isFile() && !marker.isSymbolicLink() && marker.uid === uid && (marker.mode & (staged ? 0o077 : 0o022)) === 0 &&
    marker.nlink === 1 && marker.size <= 1024, 'Unsafe receipt recovery lock marker');
  if (staged) {
    assert.ok(staged.local, 'Another host owns receipt lock temporary files');
    return { owner: { id: staged.target.slice(0, -5), host: hostname(), pid: staged.pid }, marker: entries[0] };
  }
  const owner = await readReceiptJson<LockOwner>(join(path, entries[0]));
  assert.ok(owner && `${owner.id}.json` === entries[0] && typeof owner.host === 'string' &&
    Number.isSafeInteger(owner.pid) && owner.pid > 0 && owner.pid <= 0x7fffffff, 'Unrecognized receipt recovery lock owner');
  if (owned) assert.ok(owner.host === hostname() && owner.pid === process.pid, 'Receipt recovery requires ownership of the operation lock');
  return { owner, marker: entries[0] };
}
function sameFile(left: Stats, right: Stats): boolean { return left.dev === right.dev && left.ino === right.ino; }

export async function recoverReceiptJournalTemporaryFiles(directory: string): Promise<void> {
  await assertReceiptDirectory(directory);
  const paths = operationPaths(directory), uid = process.getuid?.();
  assert.ok(uid !== undefined, 'Receipt recovery requires local file ownership');
  await requireLock(paths.lock, uid, true);
  const directories: { path: string; names: Set<string> }[] = [];
  for (const key of ['root', 'chain', 'metadata'] as const) {
    const entry = await statIfPresent(paths[key]);
    if (!entry) continue;
    assert.ok(entry.isDirectory() && !entry.isSymbolicLink() && entry.uid === uid && (entry.mode & 0o077) === 0,
      'Unsafe receipt journal directory');
    directories.push({ path: paths[key], names: journalNames[key] });
  }
  const clean = async () => {
    const pending: { path: string; entry: Stats; directory: string }[] = [];
    const locks: { path: string; entry: Stats; directory: string; lock: RecoveryLock | null }[] = [];
    for (const directory of directories) for (const name of await readdir(directory.path)) {
      if (name.startsWith('..lock-')) {
        assert.ok(directory.path !== paths.chain && /^\.\.lock-[A-Za-z0-9]{6}$/.test(name), 'Unrecognized receipt lock temporary');
        const path = join(directory.path, name), entry = await lstat(path);
        const lock = await requireLock(path, uid, false, true), owner = lock?.owner;
        if (owner) {
          assert.equal(owner.host, hostname(), 'Another host owns receipt lock temporary files');
          let active = true;
          try { process.kill(owner.pid, 0); }
          catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error; active = false; }
          assert.ok(!active, 'Another process owns receipt lock temporary files');
        }
        locks.push({ path, entry, directory: directory.path, lock });
        continue;
      }
      if (!name.endsWith('.tmp')) continue;
      const match = temporaryName.exec(name);
      assert.ok(match && directory.names.has(match[1]), 'Unrecognized receipt journal temporary');
      const path = join(directory.path, name), entry = await lstat(path);
      requirePrivateFile(entry, uid);
      const canonical = await statIfPresent(join(directory.path, match[1]));
      if (canonical) requirePrivateFile(canonical, uid);
      assert.ok(entry.nlink === 1 || entry.nlink === 2 && canonical && sameFile(entry, canonical),
        'Receipt journal temporary has an unknown hard link');
      pending.push({ path, entry, directory: directory.path });
    }
    for (const item of locks) {
      assert.ok(sameFile(await lstat(item.path), item.entry), 'Receipt lock temporary changed during recovery');
      assert.deepEqual(await requireLock(item.path, uid, false, true), item.lock, 'Receipt lock temporary owner changed during recovery');
      if (item.lock) await unlink(join(item.path, item.lock.marker));
      await rmdir(item.path);
    }
    for (const item of pending) {
      const current = await lstat(item.path);
      requirePrivateFile(current, uid);
      assert.ok(sameFile(current, item.entry) && current.nlink === item.entry.nlink && current.size === item.entry.size &&
        current.mtimeMs === item.entry.mtimeMs, 'Receipt journal temporary changed during recovery');
      await unlink(item.path);
    }
    for (const directory of new Set([...pending, ...locks].map(item => item.directory))) {
      const handle = await open(directory, 'r');
      try { await handle.sync(); } finally { await handle.close(); }
    }
  };
  if (directories.some(directory => directory.path === paths.metadata)) {
    const lock = join(paths.metadata, '.lock');
    await requireLock(lock, uid, false);
    await withMetadataLock(lock, async () => { await requireLock(lock, uid, true); await clean(); });
  } else await clean();
}
