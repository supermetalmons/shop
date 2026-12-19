import type { D1Migration } from './d1MigrationReplay.ts';
import type { databases } from '../../cloud/workers/api/resources.ts';

export function snapshotApiReleaseDatabase(root: string): {
  accountId: string;
  apiWorkerName: string;
  databases: typeof databases;
  migrations: Record<keyof typeof databases, D1Migration[]>;
  manifestHashes: Record<keyof typeof databases, string>;
};
export function verifyApiReleaseDatabase(root: string, output: string): ReturnType<typeof snapshotApiReleaseDatabase>;
