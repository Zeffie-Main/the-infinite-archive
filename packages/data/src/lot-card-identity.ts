// A lot's card (oracle_id) as every reader sees it. The stored oracle_id always wins; otherwise the
// stored printing registry row proves it (IA-156: the registry, never live catalog `printings`, so
// a catalog refresh cannot change a saved result). An unknown or absent registry row gives NULL,
// which never equals a deck entry's card. Same expression the allocation trigger and audit use.

import type Database from "better-sqlite3";

/** `lotAlias` is the alias (or table name) of an `inventory_lots` row in the surrounding query. */
export function lotCardSql(lotAlias: string, sqlite?: Database.Database): string {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/u.test(lotAlias)) throw new Error("Invalid inventory lot alias");
  // Single-database facet stores have no split catalog registry.
  if (
    sqlite &&
    !sqlite.prepare("SELECT 1 FROM sqlite_master WHERE name='catalog_printing_identities' AND type='table'").get()
  )
    return `${lotAlias}.oracle_id`;
  return `coalesce(${lotAlias}.oracle_id,(SELECT r.oracle_id FROM catalog_printing_identities r WHERE r.printing_id=${lotAlias}.printing_id))`;
}
