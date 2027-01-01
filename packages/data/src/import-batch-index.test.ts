import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import {
  ensureImportBatchHashIndex,
  importBatchHashIndexKind,
  importBatchHashIndexNames,
} from "./import-batch-index.js";

function database(): Database.Database {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE import_batches(id TEXT PRIMARY KEY, source_namespace TEXT, content_sha256 TEXT)");
  return db;
}

describe("import-batch hash index", () => {
  it("accepts the exact legacy unique index and the exact current non-unique index", () => {
    const db = database();
    try {
      db.exec(
        "CREATE UNIQUE INDEX `import_batches_source_hash_unique` ON `import_batches` (`source_namespace`,`content_sha256`)",
      );
      expect(importBatchHashIndexKind(db)).toBe("legacy");
      ensureImportBatchHashIndex(db);
      expect(importBatchHashIndexKind(db)).toBe("current");
      ensureImportBatchHashIndex(db);
      expect(importBatchHashIndexKind(db)).toBe("current");
    } finally {
      db.close();
    }
  });

  it("rejects a same-named unique, partial or wrong-column current index", () => {
    for (const sql of [
      `CREATE UNIQUE INDEX ${importBatchHashIndexNames.current} ON import_batches (source_namespace, content_sha256)`,
      `CREATE INDEX ${importBatchHashIndexNames.current} ON import_batches (source_namespace) WHERE source_namespace IS NOT NULL`,
      `CREATE INDEX ${importBatchHashIndexNames.current} ON import_batches (source_namespace)`,
    ]) {
      const db = database();
      try {
        db.exec(sql);
        expect(() => importBatchHashIndexKind(db)).toThrow(/unexpected SQL/u);
      } finally {
        db.close();
      }
    }
  });

  it("rejects a same-named index on another table", () => {
    const db = database();
    try {
      db.exec("CREATE TABLE other(source_namespace TEXT, content_sha256 TEXT)");
      db.exec(`CREATE UNIQUE INDEX ${importBatchHashIndexNames.legacy} ON other (source_namespace, content_sha256)`);
      expect(() => importBatchHashIndexKind(db)).toThrow(/wrong table/u);
    } finally {
      db.close();
    }
  });

  it("rejects other drift instead of accepting a merely named index", () => {
    const db = database();
    try {
      db.exec("CREATE UNIQUE INDEX `import_batches_source_hash_unique` ON `import_batches` (`source_namespace`)");
      expect(() => importBatchHashIndexKind(db)).toThrow(/unexpected SQL/u);
    } finally {
      db.close();
    }
  });
});
