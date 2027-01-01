import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import assert from "node:assert/strict";
import { afterEach, expect, it } from "vitest";
import { backupManifestPath, createVerifiedBackup, restoreVerifiedBackup, sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { auditSchema15, assertSameLogicalDatabase } from "./catalog-migration-audit.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";

const directories: string[] = [];
async function setup() {
  const directory = await mkdtemp(join(tmpdir(), "mtg-slice5-audit-test-"));
  directories.push(directory);
  const path = await createMigrationFixture(directory);
  return { directory, path };
}
afterEach(async () => {
  for (const directory of directories.splice(0)) {
    const child = relative(resolve(tmpdir()), resolve(directory));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-audit-test-"));
    await rm(directory, { recursive: true, force: true });
  }
});

it("inventories all 29 schema-15 tables, 12 cross-boundary FKs and six immutable triggers without writes", async () => {
  const { path } = await setup();
  const hash = await sha256File(path);
  const db = openDatabase(path, { readonly: true, fileMustExist: true });
  try {
    const before = db.sqlite.prepare("SELECT total_changes() n").get();
    const audit = auditSchema15(db);
    expect(audit.tables).toHaveLength(29);
    expect(audit.crossBoundaryForeignKeys).toHaveLength(12);
    expect(audit.triggers).toHaveLength(6);
    expect(audit.crossBoundaryForeignKeys.find(fk => fk.table === "deck_presentations")?.columns)
      .toEqual([{ from: "artwork_printing_id", to: "printing_id" }, { from: "artwork_face_index", to: "face_index" }]);
    expect(db.sqlite.prepare("SELECT total_changes() n").get()).toEqual(before);
  } finally { db.close(); }
  expect(await sha256File(path)).toBe(hash);
});

it("reconciles all rows, history, explicit unknowns, art provenance and sequence values after verified restore", async () => {
  const { path, directory } = await setup();
  const db = openDatabase(path, { readonly: true, fileMustExist: true });
  try {
    const before = auditSchema15(db);
    const backup = join(directory, "backup.sqlite");
    await createVerifiedBackup(db, backup);
    const destination = join(directory, "restored.sqlite");
    await restoreVerifiedBackup(backup, destination);
    const copy = openDatabase(destination, { readonly: true, fileMustExist: true });
    try {
      assertSameLogicalDatabase(before, auditSchema15(copy));
      expect(copy.sqlite.prepare("SELECT count(*) n FROM price_observations WHERE amount_state='unknown'").get()).toEqual({ n: 1 });
      expect(copy.sqlite.prepare("SELECT source_snapshot_id FROM printing_images WHERE face_index=1").get())
        .toEqual({ source_snapshot_id: "legacy-source" });
      expect(copy.sqlite.prepare("SELECT catalog_source_snapshot_id FROM commander_rules_profiles").get())
        .toEqual({ catalog_source_snapshot_id: "legacy-source" });
    } finally { copy.close(); }
  } finally { db.close(); }
});

it("rejects row changes even when counts are unchanged", async () => {
  const { path } = await setup();
  const db = openDatabase(path);
  try {
    const before = auditSchema15(db);
    db.sqlite.exec("UPDATE inventory_lots SET quantity=quantity+1 WHERE id='old-lot'");
    expect(() => assertSameLogicalDatabase(before, auditSchema15(db))).toThrow("Row/provenance");
  } finally { db.close(); }
});

it("refuses an unclassified table and an unsupported application version", async () => {
  const { path } = await setup();
  const db = openDatabase(path);
  try {
    db.sqlite.exec("CREATE TABLE future_unclassified(id TEXT)");
    expect(() => auditSchema15(db)).toThrow("Unclassified");
    db.sqlite.exec("UPDATE app_metadata SET value='16' WHERE key='schema_version'");
    expect(() => auditSchema15(db)).toThrow("schema 15");
  } finally { db.close(); }
});

it("detects missing immutable-history triggers even when rows match", async () => {
  const { path } = await setup();
  const db = openDatabase(path);
  try {
    const before = auditSchema15(db);
    db.sqlite.exec("DROP TRIGGER deck_versions_immutable_update");
    expect(() => assertSameLogicalDatabase(before, auditSchema15(db))).toThrow("Schema/index/trigger");
  } finally { db.close(); }
});

it("fails closed on exact-face foreign-key corruption", async () => {
  const { path } = await setup();
  const db = openDatabase(path);
  try {
    db.sqlite.pragma("foreign_keys=OFF");
    db.sqlite.exec("UPDATE deck_presentations SET artwork_face_index=20");
    db.sqlite.pragma("foreign_keys=ON");
    expect(() => auditSchema15(db)).toThrow("foreign-key");
  } finally { db.close(); }
});

it("refuses restore overwrite and leaves a mismatched-hash destination absent", async () => {
  const { path, directory } = await setup();
  const db = openDatabase(path, { readonly: true, fileMustExist: true });
  try {
    const backup = join(directory, "backup.sqlite");
    await createVerifiedBackup(db, backup);
    const hash = await sha256File(path);
    await expect(restoreVerifiedBackup(backup, path)).rejects.toThrow("overwrite");
    expect(await sha256File(path)).toBe(hash);
    const manifestPath = backupManifestPath(backup);
    const manifest = JSON.parse(await readFile(manifestPath, "utf8"));
    manifest.databaseSha256 = "0".repeat(64);
    await writeFile(manifestPath, JSON.stringify(manifest));
    const destination = join(directory, "invalid.sqlite");
    await expect(restoreVerifiedBackup(backup, destination)).rejects.toThrow("hash");
    await expect(readFile(destination)).rejects.toMatchObject({ code: "ENOENT" });
  } finally { db.close(); }
});
