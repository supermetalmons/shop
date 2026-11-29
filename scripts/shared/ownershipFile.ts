import { createHash } from 'node:crypto';
import { open, rename, rm } from 'node:fs/promises';
import { hostname } from 'node:os';
import { dirname } from 'node:path';

const hostHash = () => createHash('sha256').update(hostname()).digest('hex');

export function parseOwnershipStagingName(name: string): { target: string; pid: number; local: boolean } | null {
  const match = /^([A-Za-z0-9.-]+)\.owner-([a-f0-9]{64})-([1-9]\d{0,9})\.tmp$/.exec(name);
  if (!match) return null;
  const pid = Number(match[3]);
  return pid <= 0x7fffffff ? { target: match[1], pid, local: match[2] === hostHash() } : null;
}

export async function writeOwnershipFile(path: string, value: unknown): Promise<void> {
  const temporary = `${path}.owner-${hostHash()}-${process.pid}.tmp`;
  const handle = await open(temporary, 'wx', 0o600);
  try {
    try { await handle.writeFile(JSON.stringify(value), 'utf8'); await handle.sync(); }
    finally { await handle.close(); }
    await rename(temporary, path);
    const parent = await open(dirname(path), 'r');
    try { await parent.sync(); } finally { await parent.close(); }
  } finally { await rm(temporary, { force: true }); }
}
