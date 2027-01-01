import type Database from "better-sqlite3";

export function hasDeckVersionChecksTable(db: Database.Database): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='deck_version_checks'").get();
}

export const addDeckVersionChecksSql = `CREATE TABLE deck_version_checks (
	deck_id text NOT NULL,
	version_id text NOT NULL,
	validation_json text,
	validated_at text,
	validation_identity text,
	bracket_json text,
	bracket_at text,
	bracket_identity text,
	bracket_spellbook_attempted integer DEFAULT false NOT NULL,
	PRIMARY KEY(deck_id, version_id),
	FOREIGN KEY (deck_id,version_id) REFERENCES deck_versions(deck_id,id) ON UPDATE no action ON DELETE cascade
);`;
