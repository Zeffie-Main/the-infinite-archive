import { afterEach, expect, it } from "vitest";
import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogVerificationProgress } from "@mtg-tool/shared";
import { catalogVerificationRuntime, startCatalogDeepVerification } from "./catalog-deep-verify.js";

process.env.SQLITE_USE_URI = "1";
const cleanup: string[] = [];
afterEach(() => {
  for (const directory of cleanup.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function sqliteFixture(): string {
  const directory = mkdtempSync(join(tmpdir(), "ia230-deep-verify-"));
  cleanup.push(directory);
  const path = join(directory, "catalog.sqlite");
  const db = new Database(path);
  db.pragma("journal_mode = DELETE");
  db.exec("CREATE TABLE t(id INTEGER PRIMARY KEY, v TEXT)");
  db.prepare("INSERT INTO t(v) VALUES(?)").run("fixture");
  db.close();
  return path;
}

it("reports measured hash and check progress from the deep verification worker", async () => {
  const path = sqliteFixture();
  const sha256 = createHash("sha256").update(readFileSync(path)).digest("hex");
  const reported: CatalogVerificationProgress[] = [];
  try {
    await startCatalogDeepVerification(path, { job: "sqlite-integrity" }, sha256, (progress) => reported.push(progress))
      .done;
  } finally {
    // The test must not leave a cached live runtime that affects another file.
    expect(catalogVerificationRuntime()).toEqual({});
  }
  expect(reported[0]).toMatchObject({ phase: "hashing", counter: { unit: "bytes" } });
  expect(reported[0]?.counter?.total).toBeGreaterThan(0);
  expect(reported.some((progress) => progress.phase === "checking")).toBe(true);
}, 30_000);

it("keeps a failed check's reason and clears the previous measurement", async () => {
  const path = sqliteFixture();
  const rejected = startCatalogDeepVerification(path, { job: "sqlite-integrity" }, "b".repeat(64));
  await expect(rejected.done).rejects.toThrow("Catalog hash mismatch");
  const runtime = catalogVerificationRuntime();
  expect(runtime.error).toContain("Catalog hash mismatch");
  expect(runtime.progress).toBeUndefined();
}, 30_000);
