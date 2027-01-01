import type { DatabaseConnection } from "./database.js";

/** Historical primary rows remain for recovery, but no longer represent owned cards. */
export function isRetiredPrimary(connection: DatabaseConnection, sourceNamespace: string): boolean {
  if (sourceNamespace !== "primary-collection") return false;
  const db = connection.sqlite;
  return Boolean(
    db.prepare("SELECT 1 FROM pragma_table_info('named_collections') WHERE name='retired_at'").get() &&
      db
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace=? AND retired_at IS NOT NULL")
        .get(sourceNamespace),
  );
}
