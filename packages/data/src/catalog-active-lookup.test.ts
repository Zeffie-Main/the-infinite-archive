import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import type { DatabaseConnection } from "./database.js";

function connection(sqlite: Database.Database): DatabaseConnection {
  return { sqlite, db: undefined as never, close() {} } as unknown as DatabaseConnection;
}
function readView(sqlite: Database.Database): DatabaseConnection {
  const value = connection(sqlite);
  Object.defineProperty(value, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  return value;
}

describe("catalog exact lookup tables", () => {
  it("uses the base table when the connection is not a split read view", () => {
    const sqlite = new Database(":memory:");
    try {
      expect(catalogLookupTables(connection(sqlite), "printings")).toEqual(["printings"]);
    } finally {
      sqlite.close();
    }
  });

  it("uses the active projection first and keeps the full view as historical fallback", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.exec("CREATE TEMP VIEW active_search_printings AS SELECT 1 AS printing_id");
      expect(catalogLookupTables(readView(sqlite), "printings")).toEqual([
        "active_search_printings",
        "printings",
      ]);
    } finally {
      sqlite.close();
    }
  });

  it("falls back when a marker-only fixture has no active projection", () => {
    const sqlite = new Database(":memory:");
    try {
      expect(catalogLookupTables(readView(sqlite), "printings")).toEqual(["printings"]);
    } finally {
      sqlite.close();
    }
  });

  it("never treats a same-named base table as an active projection", () => {
    const sqlite = new Database(":memory:");
    try {
      sqlite.exec("CREATE TABLE active_search_printings(printing_id TEXT)");
      expect(catalogLookupTables(readView(sqlite), "printings")).toEqual(["printings"]);
    } finally {
      sqlite.close();
    }
  });

});
