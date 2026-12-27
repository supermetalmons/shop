import { DatabaseSync } from 'node:sqlite';
import { DATABASE_SCHEMA_TARGETS } from '../../../../scripts/shared/databaseSchemaManifest.ts';
import { readD1Migrations, replayD1Migrations } from '../../../../scripts/shared/d1MigrationReplay.ts';

const { ops, data } = DATABASE_SCHEMA_TARGETS;
const opsMigrations = readD1Migrations(ops.migrationsDirectory, ops.label);
const dataMigrations = readD1Migrations(data.migrationsDirectory, data.label);
let currentOpsSchema: Uint8Array | undefined;

export const opsMigrationNames = opsMigrations.map(migration => migration.name);
export const dataMigrationNames = dataMigrations.map(migration => migration.name);

export function createDataTestDatabase(): DatabaseSync {
  return replayD1Migrations(dataMigrations);
}

export function createOpsTestDatabase(
  throughVersion = opsMigrations.length,
  afterMigration?: (db: DatabaseSync, version: number) => void,
): DatabaseSync {
  if (afterMigration || throughVersion !== opsMigrations.length) {
    return replayD1Migrations(opsMigrations.slice(0, throughVersion), (db, _migration, index) => {
      afterMigration?.(db, index + 1);
    });
  }
  if (!currentOpsSchema) {
    using database = replayD1Migrations(opsMigrations);
    currentOpsSchema = database.serialize();
  }
  const database = new DatabaseSync(':memory:');
  database.exec('PRAGMA foreign_keys = ON');
  database.deserialize(currentOpsSchema);
  return database;
}
