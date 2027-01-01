export const addDeckEntryCategorySql =
  "ALTER TABLE deck_entries ADD COLUMN category TEXT CONSTRAINT deck_entries_category_check CHECK (category IS NULL OR length(trim(category)) BETWEEN 1 AND 60)";
