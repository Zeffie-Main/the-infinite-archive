import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { createVerifiedBackup, CURRENT_SCHEMA_VERSION, getSchemaVersion, openDatabase } from "@mtg-tool/data";

export interface PreMigrationBackupOptions {
  databasePath: string;
  dataRoot: string;
  /** The launch is an update: the version record was older or absent. */
  upgrade: boolean;
  now?: () => Date;
}

/**
 * Back up a store that is about to be migrated by the ordinary buildApp open.
 * Reads the schema without migrating, so a current store takes no backup.
 */
export async function backupBeforePendingMigration(options: PreMigrationBackupOptions): Promise<string | undefined> {
  if (!options.upgrade || !existsSync(options.databasePath)) return undefined;

  const inspection = openDatabase(options.databasePath, { readonly: true, fileMustExist: true });
  let schemaVersion: number;
  try {
    schemaVersion = getSchemaVersion(inspection);
  } finally {
    inspection.close();
  }
  // Version 0 has no application tables to lose; a newer store is refused by buildApp.
  if (schemaVersion <= 0 || schemaVersion >= CURRENT_SCHEMA_VERSION) return undefined;

  const now = options.now ?? (() => new Date());
  const stamp = now().toISOString().replaceAll(":", "-");
  const backupPath = join(options.dataRoot, "backups", `pre-update-${stamp}-${randomUUID().slice(0, 8)}.sqlite`);
  const connection = openDatabase(options.databasePath, { fileMustExist: true });
  try {
    await createVerifiedBackup(connection, backupPath, now);
  } finally {
    connection.close();
  }
  return backupPath;
}
