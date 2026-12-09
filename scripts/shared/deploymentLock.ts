import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { writeDurableFile } from './durableFile.ts';

export function acquireDeploymentLock(lockPath: string, operation: string): () => void {
  mkdirSync(dirname(lockPath), { recursive: true });
  const contents = JSON.stringify({ pid: process.pid, token: randomUUID() });
  const release = () => {
    if (existsSync(lockPath) && readFileSync(lockPath, 'utf8') === contents) rmSync(lockPath);
  };
  try {
    writeDurableFile({ filePath: lockPath, source: contents, mode: 'create',
      verificationMessage: `Could not verify deployment lock: ${lockPath}` });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`Another ${operation} may be running. Lock: ${lockPath}\nRemove a stale lock only after verifying its process has stopped; keep the deployment journal.`);
    }
    release();
    throw error;
  }
  return release;
}
