import assert from "node:assert/strict";
import type Database from "better-sqlite3";

export const importBatchHashIndexNames = {
  legacy: "import_batches_source_hash_unique",
  current: "import_batches_source_hash_idx",
} as const;

const expectedSql = {
  legacy: "create unique index import_batches_source_hash_unique on import_batches (source_namespace,content_sha256)",
  current: "create index import_batches_source_hash_idx on import_batches (source_namespace,content_sha256)",
} as const;
const normalizeSql = (sql: string) =>
  sql
    .replaceAll("`", "")
    .replaceAll('"', "")
    .replaceAll("[", "")
    .replaceAll("]", "")
    .replace(/create index if not exists/iu, "create index")
    .replace(/\s*,\s*/gu, ",")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(/;$/u, "")
    .toLowerCase();

export const importBatchHashIndexStatements = `
  DROP INDEX IF EXISTS ${importBatchHashIndexNames.legacy};
  CREATE INDEX IF NOT EXISTS ${importBatchHashIndexNames.current}
    ON import_batches (source_namespace, content_sha256);
`;

export type ImportBatchHashIndexKind = "legacy" | "current";

/**
 * Validate the exact import-batch hash index under either name. A same-named
 * unique, partial, wrong-table or wrong-column index is not accepted.
 */
export function importBatchHashIndexKind(db: Database.Database): ImportBatchHashIndexKind | undefined {
  for (const kind of ["legacy", "current"] as const) {
    const name = importBatchHashIndexNames[kind];
    const row = db.prepare("SELECT tbl_name,sql FROM sqlite_master WHERE type='index' AND name=?").get(name) as
      | { tbl_name: string; sql: string | null }
      | undefined;
    if (!row) continue;
    assert.equal(row.tbl_name, "import_batches", `Import-batch hash index ${name} is on the wrong table`);
    assert(row.sql, `Import-batch hash index ${name} has no stored SQL`);
    assert.equal(normalizeSql(row.sql), expectedSql[kind], `Import-batch hash index ${name} has unexpected SQL`);
    const list = db.prepare("PRAGMA index_list(import_batches)").all() as {
      name: string;
      unique: number;
      partial: number;
    }[];
    const entry = list.find((value) => value.name === name);
    assert(entry, `Import-batch hash index ${name} is not a table index`);
    assert.equal(entry.unique, kind === "legacy" ? 1 : 0, `Import-batch hash index ${name} has the wrong uniqueness`);
    assert.equal(entry.partial, 0, `Import-batch hash index ${name} must not be partial`);
    const columns = (db.prepare(`PRAGMA index_info(${JSON.stringify(name)})`).all() as { name: string }[]).map(
      (value) => value.name,
    );
    assert.deepEqual(
      columns,
      ["source_namespace", "content_sha256"],
      `Import-batch hash index ${name} has wrong columns`,
    );
    return kind;
  }
  return undefined;
}

export function ensureImportBatchHashIndex(db: Database.Database): void {
  assert(
    db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='import_batches'").get(),
    "Import-batch hash index requires the import_batches table",
  );
  db.exec(importBatchHashIndexStatements);
}
