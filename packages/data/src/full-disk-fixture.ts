import type Database from "better-sqlite3";

/**
 * Test-only: cap the database at its current page count so the next page it
 * needs fails with SQLITE_FULL, then restore the connection's normal limit.
 */
export async function withFullDisk<T>(sqlite: Database.Database, fn: () => T | Promise<T>): Promise<T> {
  const pages = sqlite.pragma("page_count", { simple: true }) as number;
  sqlite.pragma(`max_page_count=${pages}`);
  try {
    return await fn();
  } finally {
    sqlite.pragma("max_page_count=1073741823");
  }
}
