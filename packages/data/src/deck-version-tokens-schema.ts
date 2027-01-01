export const addDeckVersionTokensSql = "ALTER TABLE deck_versions ADD COLUMN tokens_json TEXT NOT NULL DEFAULT '[]'";
