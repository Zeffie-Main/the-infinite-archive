import assert from "node:assert/strict";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { openDatabase } from "./database.js";

const smokeRecords = sqliteTable("native_driver_smoke", {
  id: integer("id").primaryKey(),
  value: text("value").notNull(),
});

export function runNativeDriverSmoke(): void {
  const database = openDatabase(":memory:");

  try {
    database.sqlite.exec(`
      CREATE TABLE native_driver_smoke (
        id INTEGER PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT
    `);
    database.db.insert(smokeRecords).values({ id: 1, value: "windows-native-ok" }).run();
    const row = database.db.select().from(smokeRecords).get();
    assert.deepEqual(row, { id: 1, value: "windows-native-ok" });
    assert.equal(database.sqlite.pragma("foreign_keys", { simple: true }), 1);
  } finally {
    database.close();
  }
}
