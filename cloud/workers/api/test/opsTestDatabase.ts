import type { DatabaseSync } from 'node:sqlite';
import { DATABASE_SCHEMA_TARGETS } from '../../../../scripts/shared/databaseSchemaManifest.ts';
import { readD1Migrations, replayD1Migrations } from '../../../../scripts/shared/d1MigrationReplay.ts';

const { migrationsDirectory, label } = DATABASE_SCHEMA_TARGETS.ops;
const migrations = readD1Migrations(migrationsDirectory, label);

export function createOpsTestDatabase(
  throughVersion = migrations.length,
  afterMigration?: (db: DatabaseSync, version: number) => void,
): DatabaseSync {
  return replayD1Migrations(migrations.slice(0, throughVersion), (db, _migration, index) => {
    afterMigration?.(db, index + 1);
  });
}
