import type Database from "better-sqlite3";

export function hasTradesTable(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='trades'").get();
}

export const addTradesSql = `CREATE TABLE trades (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL,
  revision INTEGER NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  sides_json TEXT NOT NULL,
  CONSTRAINT trades_name_check CHECK (length(trim(name)) BETWEEN 1 AND 100),
  CONSTRAINT trades_revision_check CHECK (typeof(revision) = 'integer' AND revision BETWEEN 0 AND 9007199254740991),
  CONSTRAINT trades_sides_check CHECK (json_valid(sides_json))
)`;
