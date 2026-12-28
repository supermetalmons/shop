import assert from 'node:assert/strict';
import { lstatSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { withMetadataLock } from '../ethereum-metadata/lock.ts';
import { cfBinary } from './cloudflareCli.ts';
import { syncParentDirectory } from './durableFile.ts';
import { initializeOperationsDirectory } from './localArtifacts.ts';

const cliLock = join(import.meta.dirname, '../../.operations/worker-publisher.lock');

export async function withWorkerPublication(work: (directory: string) => void | Promise<void>) {
  const root = join(initializeOperationsDirectory(join(import.meta.dirname, '../..')), 'worker-releases');
  if (mkdirSync(root, { recursive: true, mode: 0o700 })) syncParentDirectory(root);
  const stat = lstatSync(root);
  assert.ok(stat.isDirectory() && !(stat.mode & 0o077), 'Expected a private Worker releases directory.');
  await withMetadataLock(join(root, 'publish.lock'), async () => {
    // A publication or audit process can outlive the runner that started it.
    await withMetadataLock(cliLock, async () => {});
    await work(root);
  });
}

export function publicationArgs(args: string[]) {
  return [import.meta.filename, String(process.pid), ...args];
}

if (import.meta.main) {
  const parent = Number(process.argv[2]);
  await withMetadataLock(cliLock, async () => {
    assert.equal(process.ppid, parent, 'The release runner exited before publication.');
    const audit = process.argv[3] === 'check:commerce-d1';
    const entry = audit ? join(process.cwd(), 'scripts/ops/checkCommerceD1.ts') : cfBinary;
    if (!audit) process.env.CF_DELEGATION = '1';
    process.argv.splice(1, audit ? 3 : 2, entry);
    await import(pathToFileURL(entry).href);
  });
}
