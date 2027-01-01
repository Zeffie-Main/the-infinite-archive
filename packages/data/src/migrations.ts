import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { readMigrationFiles } from "drizzle-orm/migrator";
import type { DatabaseConnection } from "./database.js";

export const CURRENT_SCHEMA_VERSION = 30;
export const DEFAULT_MIGRATIONS_FOLDER = fileURLToPath(new URL("../drizzle", import.meta.url));

export interface MigrationOptions {
  migrationsFolder?: string;
}

/** Frozen historical authority for schema-15 conversion and its offline fixtures. */
export function migrateSchema15Fixture(connection: DatabaseConnection): void {
  if (getSchemaVersion(connection) !== 0) throw new Error("Historical fixture migration requires an empty database.");
  const migrations = readMigrationFiles({ migrationsFolder: DEFAULT_MIGRATIONS_FOLDER }).slice(0, 15);
  connection.sqlite
    .transaction(() => {
      connection.sqlite.exec(
        'CREATE TABLE "__drizzle_migrations" (id SERIAL PRIMARY KEY, hash text NOT NULL, created_at numeric)',
      );
      for (const migration of migrations) {
        for (const sql of migration.sql) connection.sqlite.exec(sql);
        connection.sqlite
          .prepare('INSERT INTO "__drizzle_migrations" (hash,created_at) VALUES (?,?)')
          .run(migration.hash, migration.folderMillis);
      }
      if (getSchemaVersion(connection) !== 15) throw new Error("Historical migration did not finish at schema 15.");
    })
    .immediate();
}

export function getSchemaVersion(connection: DatabaseConnection): number {
  const metadataTable = connection.sqlite
    .prepare("select 1 as present from sqlite_master where type = 'table' and name = 'app_metadata'")
    .get() as { present: number } | undefined;

  if (!metadataTable) return 0;

  const row = connection.sqlite.prepare("select value from app_metadata where key = 'schema_version'").get() as
    | { value: string }
    | undefined;

  if (!row || !/^\d+$/.test(row.value)) {
    throw new Error("Database schema version is missing or invalid.");
  }

  const version = Number(row.value);
  if (!Number.isSafeInteger(version)) {
    throw new Error("Database schema version is outside the supported integer range.");
  }
  return version;
}

export function assertCompatibleSchema(connection: DatabaseConnection): number {
  const version = getSchemaVersion(connection);
  if (version > CURRENT_SCHEMA_VERSION) {
    throw new Error(
      `Database schema version ${version} is newer than this application supports (${CURRENT_SCHEMA_VERSION}).`,
    );
  }
  return version;
}

export function migrateDatabase(connection: DatabaseConnection, options: MigrationOptions = {}): number {
  assertCompatibleSchema(connection);
  // A rebuild drops its parent table, and the PRAGMA is a no-op inside Drizzle's
  // transaction; 0018's guard checks foreign keys there so a violation rolls back.
  connection.sqlite.pragma("foreign_keys = OFF");
  try {
    migrate(connection.db, {
      migrationsFolder: options.migrationsFolder ?? DEFAULT_MIGRATIONS_FOLDER,
    });
  } finally {
    connection.sqlite.pragma("foreign_keys = ON");
  }

  const version = getSchemaVersion(connection);
  if (version !== CURRENT_SCHEMA_VERSION) {
    throw new Error(`Migration finished at schema version ${version}; expected ${CURRENT_SCHEMA_VERSION}.`);
  }
  return version;
}
