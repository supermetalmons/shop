import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { parseDeploymentRegistry } from './deploymentRegistrySource.ts';
import type { DeploymentDropRegistry } from './deploymentRegistryTypes.ts';
import {
  isOptimisticTextFilePostCommitVerificationError,
  writeOptimisticTextFile,
  type OptimisticTextFileWriteIo,
} from './optimisticTextFile.ts';

export function acquireDeploymentRegistryMutationLock(args: {
  root: string;
  operation: string;
}): () => boolean {
  const lockPath = join(
    args.root,
    '.cache',
    'deployment-registry-mutation.lock',
  );
  const token = `${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const payload = `${JSON.stringify(
    {
      operation: args.operation,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      token,
    },
    null,
    2,
  )}\n`;
  mkdirSync(dirname(lockPath), { recursive: true });
  try {
    writeFileSync(lockPath, payload, {
      encoding: 'utf8',
      mode: 0o600,
      flag: 'wx',
    });
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code !== 'EEXIST') throw err;
    let owner = 'owner details unavailable';
    try {
      const existing = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        operation?: unknown;
        pid?: unknown;
        startedAt?: unknown;
      };
      owner =
        `operation=${String(existing.operation ?? 'unknown')}, ` +
        `pid=${String(existing.pid ?? 'unknown')}, ` +
        `startedAt=${String(existing.startedAt ?? 'unknown')}`;
    } catch {}
    throw new Error(
      `Another deployment-registry operation may still be running (${owner}).\n` +
        `Lock: ${lockPath}\n` +
        `Concurrent deploy/wipe operations are blocked so proof and registry files cannot race.\n` +
        `If no matching process is running, remove this stale lock file and rerun.`,
    );
  }

  let released = false;
  return () => {
    if (released) return true;
    try {
      if (!existsSync(lockPath)) {
        released = true;
        return true;
      }
      const current = JSON.parse(readFileSync(lockPath, 'utf8')) as {
        token?: unknown;
      };
      if (current.token !== token) {
        released = true;
        try {
          console.warn(
            `⚠️  Preserved deployment-registry lock because its owner changed: ${lockPath}`,
          );
        } catch {}
        return true;
      }
      unlinkSync(lockPath);
      released = true;
      return true;
    } catch (err) {
      try {
        console.warn(
          `⚠️  Failed to remove deployment-registry lock ${lockPath}: ${
            err instanceof Error ? err.message : String(err)
          }`,
        );
      } catch {}
      return false;
    }
  };
}

export async function readDeploymentDropRegistry(filePath: string): Promise<DeploymentDropRegistry> {
  const sourceContent = await readFile(filePath, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') throw new Error(`Missing canonical deployment registry: ${filePath}`, { cause: error });
    throw error;
  });
  return { ...parseDeploymentRegistry(sourceContent, filePath), sourceContent };
}

export class DeploymentRegistryPostCommitVerificationError extends Error {
  constructor(filePath: string, cause: unknown) {
    const detail = cause instanceof Error ? cause.message : String(cause);
    super(
      `Canonical deployment registry was durably committed, but post-commit verification failed for ${filePath}: ${detail}`,
      { cause },
    );
    this.name = 'DeploymentRegistryPostCommitVerificationError';
  }
}

export function isDeploymentRegistryPostCommitVerificationError(
  error: unknown,
): error is DeploymentRegistryPostCommitVerificationError {
  return error instanceof DeploymentRegistryPostCommitVerificationError;
}

export function writeDeploymentRegistryFile(args: {
  filePath: string;
  expectedContent: string;
  nextContent: string;
}, ioOverrides: Partial<OptimisticTextFileWriteIo> = {}): void {
  try {
    writeOptimisticTextFile(
      {
        ...args,
        targetLabel: 'canonical deployment registry',
      },
      ioOverrides,
    );
  } catch (error) {
    if (isOptimisticTextFilePostCommitVerificationError(error)) {
      throw new DeploymentRegistryPostCommitVerificationError(
        args.filePath,
        error.cause,
      );
    }
    throw error;
  }
}
