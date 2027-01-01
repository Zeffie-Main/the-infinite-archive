import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, link, mkdtemp, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, expect, it as vitestIt } from "vitest";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { migrateSchema15Fixture } from "../src/migrations.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { convertVerifiedCatalogBackup, productionConversionManifest, restoreProductionConversion, verifyProductionConversion } from "./catalog-production-conversion.js";

// The converter itself refuses to run off native Windows, so every case here is Windows-only.
const it = vitestIt.skipIf(process.platform !== "win32");

const roots: string[] = [];
async function setup(configure?: (db: Database.Database) => void) {
  const root = await mkdtemp(join(tmpdir(), "mtg-production-conversion-test-")); roots.push(root);
  const fixture = await createMigrationFixture(root);
  const source = openDatabase(fixture);
  try { configure?.(source.sqlite); await createVerifiedBackup(source, join(root, "verified.sqlite")); } finally { source.close(); }
  return { root, verifiedBackupPath: join(root, "verified.sqlite"), destinationDirectory: join(root, "converted"), batchSize: 1 };
}

// Rebuild only synthetic fixture tables, preserving all other DDL and artifacts.
function profileFormatFixture(db: Database.Database, formats: [string, string]) {
  const names = ["commander_rules_profiles", "commander_rules_profile_heads"];
  const objects = db.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY type,name").all() as
    { type: string; name: string; tbl_name: string; sql: string }[];
  const rows = names.map(name => db.prepare(`SELECT * FROM ${name}`).all() as Record<string, unknown>[]);
  db.pragma("foreign_keys=OFF");
  try {
    db.exec("DROP TABLE commander_rules_profile_heads; DROP TABLE commander_rules_profiles");
    for (const [index, name] of names.entries()) {
      const sql = objects.find(object => object.type === "table" && object.name === name)!.sql;
      db.exec(sql.replace("'commander-paper-multiplayer'", `'${formats[index]}'`));
      for (const row of rows[index]!) {
        const columns = Object.keys(row);
        db.prepare(`INSERT INTO ${name} (${columns.join(",")}) VALUES (${columns.map(() => "?").join(",")})`)
          .run(...columns.map(column => column === "format" ? formats[index]! : row[column]));
      }
    }
    for (const object of objects.filter(object => names.includes(object.tbl_name) && object.type !== "table")) db.exec(object.sql);
  } finally { db.pragma("foreign_keys=ON"); }
}
afterEach(async () => {
  for (const root of roots.splice(0)) {
    const child = relative(resolve(tmpdir()), resolve(root));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-production-conversion-test-"));
    async function cleanupAcl(directory: string) {
      const names = await readdir(directory);
      if (names.includes("conversion-input.json") || names.includes(productionConversionManifest)) unsealOwnedWindowsDirectory(directory);
      for (const entry of await readdir(directory, { withFileTypes: true })) {
        const path = join(directory, entry.name);
        if (entry.isDirectory()) await cleanupAcl(path);
        else if (entry.name === "user.sqlite" || entry.name === "legacy-catalog.sqlite") {
          unsealOwnedWindowsFile(path); await chmod(path, 0o600);
        }
      }
    }
    await cleanupAcl(root); await rm(root, { recursive: true, force: true });
  }
});

it("converts a verified backup with bounded batches, exact full history, native ACLs and independent restore smoke", async () => {
  const options = await setup(db => db.prepare("UPDATE sqlite_sequence SET seq=? WHERE name='price_observations'").run(9007199254740993n));
  const original = await sha256File(options.verifiedBackupPath);
  const progress: number[] = [];
  const manifest = await convertVerifiedCatalogBackup({ ...options, onProgress: p => progress.push(p.rows) });
  expect(manifest.format).toBe("mtg-tool-catalog-conversion-v1");
  expect(manifest.reconciliation).toHaveLength(27);
  expect(manifest.registries).toHaveLength(5);
  expect(manifest.closure.sourceSnapshotIds).toContain("legacy-source");
  expect(manifest.validation.restoredDestination).toBe("verified");
  expect(manifest.catalog.sealing.kind).toBe("windows-private-readonly-dacl-v1");
  expect(progress.length).toBeGreaterThan(30);
  expect(await verifyProductionConversion(options.destinationDirectory)).toEqual(manifest);
  expect(await sha256File(options.verifiedBackupPath)).toBe(original);
  const catalog = new Database(join(options.destinationDirectory, "legacy-catalog.sqlite"), { readonly: true });
  const user = new Database(join(options.destinationDirectory, "user.sqlite"), { readonly: true });
  try {
    expect(catalog.prepare("SELECT seq FROM sqlite_sequence WHERE name='price_observations'").safeIntegers(true).get()).toEqual({ seq: 9007199254740993n });
    expect(() => user.prepare("SELECT * FROM __drizzle_migrations")).toThrow(/no such table/u);
  } finally { catalog.close(); user.close(); }
}, 30_000);

it("preserves the exact historical paired profile constraints, rows, artifacts and backup bytes through independent restore", async () => {
  const options = await setup(db => profileFormatFixture(db, ["commander", "commander"]));
  const originalHash = await sha256File(options.verifiedBackupPath);
  const input = new Database(options.verifiedBackupPath, { readonly: true });
  const expected = ["commander_rules_profiles", "commander_rules_profile_heads"].map(table => ({
    table, sql: input.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table), rows: input.prepare(`SELECT * FROM ${table}`).all(),
  }));
  input.close();
  const manifest = await convertVerifiedCatalogBackup(options);
  const restored = join(options.root, "historical-restored");
  await restoreProductionConversion(options.destinationDirectory, restored);
  await verifyProductionConversion(restored);
  const user = new Database(join(restored, "user.sqlite"), { readonly: true });
  try {
    for (const item of expected) {
      const actualSql = user.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(item.table) as { sql: string };
      const expectedSql = item.sql as { sql: string };
      // Only the separately contracted cross-boundary FK is retargeted.
      expect(actualSql.sql).toBe(expectedSql.sql.replace("REFERENCES `source_snapshots`(`id`)", 'REFERENCES "catalog_sources"("source_snapshot_id")'));
      expect(user.prepare(`SELECT * FROM ${item.table}`).all()).toEqual(item.rows);
    }
    expect(manifest.reconciliation.filter(row => row.table.startsWith("commander_rules_profile")).every(row => row.rows === 1)).toBe(true);
    expect(await sha256File(options.verifiedBackupPath)).toBe(originalHash);
  } finally { user.close(); }
}, 30_000);

for (const formats of [["commander", "commander-paper-multiplayer"], ["commander-paper-multiplayer", "commander"], ["other", "other"]] as [string, string][]) {
  it(`refuses unreviewed profile constraint combinations ${formats.join("/")} before creating a destination`, async () => {
    const options = await setup(db => profileFormatFixture(db, formats));
    await expect(convertVerifiedCatalogBackup(options)).rejects.toThrow(/schema/u);
    await expect(stat(options.destinationDirectory)).rejects.toThrow(/ENOENT/u);
  }, 30_000);
}

it("refuses extra indexes and changed immutable triggers on the historical schema", async () => {
  for (const change of ["CREATE INDEX unreviewed_index ON printings(printing_id)",
    "DROP TRIGGER commander_rules_profiles_immutable_delete; CREATE TRIGGER commander_rules_profiles_immutable_delete BEFORE DELETE ON commander_rules_profiles BEGIN SELECT RAISE(ABORT, 'changed'); END"]) {
    const options = await setup(db => { profileFormatFixture(db, ["commander", "commander"]); db.exec(change); });
    await expect(convertVerifiedCatalogBackup(options)).rejects.toThrow(/schema/u);
    await expect(stat(options.destinationDirectory)).rejects.toThrow(/ENOENT/u);
  }
}, 30_000);

for (const boundary of ["before-batch-commit", "after-batch-commit", "after-seal", "before-publication", "after-manifest-flush", "after-publication"]) {
  it(`recovers in a fresh process after actual exit at ${boundary}`, async () => {
    const options = await setup();
    const code = await new Promise<number | null>((resolveExit, reject) => {
      const child = spawn(process.execPath, ["--import", "tsx", fileURLToPath(new URL("./catalog-production-conversion-exit-harness.ts", import.meta.url)),
        options.verifiedBackupPath, options.destinationDirectory, boundary], { windowsHide: true, stdio: ["ignore", "ignore", "pipe"] });
      let error = ""; child.stderr.on("data", value => { error += String(value); });
      child.on("error", reject); child.on("exit", exit => exit === 73 ? resolveExit(exit) : reject(Error(error || `Unexpected exit ${exit}`)));
    });
    expect(code).toBe(73);
    if (boundary === "after-publication") {
      const manifest = await verifyProductionConversion(options.destinationDirectory);
      expect(manifest.publication).toBe("ready-for-operator-review");
      await expect(convertVerifiedCatalogBackup({ ...options, resume: true })).rejects.toThrow(/overwrite/u);
      return;
    }
    await expect(readFile(join(options.destinationDirectory, productionConversionManifest))).rejects.toThrow();
    const manifest = await convertVerifiedCatalogBackup({ ...options, resume: true });
    expect(await verifyProductionConversion(options.destinationDirectory)).toEqual(manifest);
  }, 30_000);
}

it("restores only to an absent independent destination and validates all evidence", async () => {
  const options = await setup(); const original = await convertVerifiedCatalogBackup(options);
  const destination = join(options.root, "restored");
  const restored = await restoreProductionConversion(options.destinationDirectory, destination);
  expect(restored.catalog.sha256).toBe(original.catalog.sha256); expect(restored.user.sha256).toBe(original.user.sha256);
  expect(restored.restoration?.originManifestSha256).toBe(await sha256File(join(options.destinationDirectory, productionConversionManifest)));
  expect(await verifyProductionConversion(destination)).toEqual(restored);
  await expect(restoreProductionConversion(options.destinationDirectory, destination)).rejects.toThrow(/overwrite/u);
  await expect(restoreProductionConversion(options.destinationDirectory, join(options.destinationDirectory, "inside"))).rejects.toThrow(/overlap/u);
}, 30_000);

for (const point of ["before-batch-commit", "after-batch-commit", "after-reconciliation", "after-seal", "before-publication", "after-manifest-flush"] as const) {
  it(`resumes exactly after ${point} without changing its input`, async () => {
    const options = await setup(); let stopped = false;
    await expect(convertVerifiedCatalogBackup({ ...options, fault: p => {
      if (p === point && !stopped) { stopped = true; throw new Error("interruption"); }
    } })).rejects.toThrow("interruption");
    await expect(readFile(join(options.destinationDirectory, productionConversionManifest))).rejects.toThrow();
    const manifest = await convertVerifiedCatalogBackup({ ...options, resume: true });
    expect(await verifyProductionConversion(options.destinationDirectory)).toEqual(manifest);
  }, 30_000);
}

it("refuses ordinary live paths, altered backups, unknown schema objects and existing destinations", async () => {
  const options = await setup();
  await expect(convertVerifiedCatalogBackup({ ...options, verifiedBackupPath: join(options.root, "source.sqlite") })).rejects.toThrow();
  await convertVerifiedCatalogBackup(options);
  await expect(convertVerifiedCatalogBackup(options)).rejects.toThrow(/overwrite/u);
  await expect(convertVerifiedCatalogBackup({ ...options, resume: true })).rejects.toThrow(/overwrite/u);
  const manifestPath = `${options.verifiedBackupPath}.manifest.json`;
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")); manifest.databaseSha256 = "0".repeat(64);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await expect(convertVerifiedCatalogBackup({ ...options, destinationDirectory: join(options.root, "bad") })).rejects.toThrow(/hash/u);
  const unknown = await setup(db => db.exec("CREATE INDEX unreviewed_index ON printings(printing_id)"));
  await expect(convertVerifiedCatalogBackup(unknown)).rejects.toThrow(/schema/u);
}, 30_000);

it("converts an empty valid schema and preserves backup bytes and sidecars", async () => {
  const options = await setup();
  const emptyPath = join(options.root, "empty.sqlite"); const empty = openDatabase(emptyPath);
  try { migrateSchema15Fixture(empty); await createVerifiedBackup(empty, options.verifiedBackupPath.replace("verified", "empty-verified")); }
  finally { empty.close(); }
  options.verifiedBackupPath = options.verifiedBackupPath.replace("verified", "empty-verified");
  const names = (await readdir(options.root)).filter(name => name.startsWith("empty-verified.sqlite"));
  const evidence = await Promise.all(names.map(async name => ({ name, hash: await sha256File(join(options.root, name)), modified: (await stat(join(options.root, name))).mtimeMs })));
  const manifest = await convertVerifiedCatalogBackup(options);
  expect(manifest.reconciliation.every(report => report.rows === 0)).toBe(true);
  expect(manifest.input.sourceSnapshotIds).toEqual([]);
  expect(await verifyProductionConversion(options.destinationDirectory)).toEqual(manifest);
  for (const item of evidence) {
    expect(await sha256File(join(options.root, item.name))).toBe(item.hash);
    expect((await stat(join(options.root, item.name))).mtimeMs).toBe(item.modified);
  }
}, 30_000);

for (const point of ["after-batch-commit", "after-manifest-flush"] as const) {
  it(`cancels at ${point} without publication and resumes`, async () => {
    const options = await setup(); const controller = new AbortController();
    await expect(convertVerifiedCatalogBackup({ ...options, signal: controller.signal,
      fault: p => { if (p === point) controller.abort(Error("requested cancellation")); } })).rejects.toThrow("requested cancellation");
    await expect(readFile(join(options.destinationDirectory, productionConversionManifest))).rejects.toThrow();
    await convertVerifiedCatalogBackup({ ...options, resume: true });
    await verifyProductionConversion(options.destinationDirectory);
  }, 30_000);
}

it("repairs only its torn pending manifest after obtaining sole ownership", async () => {
  const options = await setup();
  await expect(convertVerifiedCatalogBackup({ ...options, fault: p => { if (p === "before-publication") throw Error("stop"); } })).rejects.toThrow("stop");
  const pending = join(options.destinationDirectory, `${productionConversionManifest}.pending`);
  await writeFile(pending, '{"torn":');
  const owner = new Database(join(options.destinationDirectory, "conversion-owner.sqlite")); owner.exec("BEGIN EXCLUSIVE");
  try {
    await expect(convertVerifiedCatalogBackup({ ...options, resume: true })).rejects.toThrow(/locked/u);
    expect(await readFile(pending, "utf8")).toBe('{"torn":');
  } finally { owner.exec("ROLLBACK"); owner.close(); }
  await convertVerifiedCatalogBackup({ ...options, resume: true });
  await verifyProductionConversion(options.destinationDirectory);
  await expect(readFile(pending)).rejects.toThrow();
}, 30_000);

it("refuses omitted reconciliation, changed sequence evidence and unsafe input aliases", async () => {
  const options = await setup(); const manifest = await convertVerifiedCatalogBackup(options);
  const path = join(options.destinationDirectory, productionConversionManifest);
  await writeFile(path, JSON.stringify({ ...manifest, reconciliation: manifest.reconciliation.slice(1) }));
  await expect(verifyProductionConversion(options.destinationDirectory)).rejects.toThrow(/inventory/u);
  await writeFile(path, JSON.stringify({ ...manifest, sequences: { ...manifest.sequences, catalog: "0".repeat(64) } }));
  await expect(verifyProductionConversion(options.destinationDirectory)).rejects.toThrow(/sequences/u);
  await expect(convertVerifiedCatalogBackup({ ...options, verifiedBackupPath: `${options.verifiedBackupPath}:alias` })).rejects.toThrow();
  const alias = join(options.root, "linked.sqlite"); await link(options.verifiedBackupPath, alias);
  await expect(convertVerifiedCatalogBackup({ ...options, verifiedBackupPath: alias })).rejects.toThrow(/link/u);
}, 30_000);

it("rejects changed resume rows/cursors and unexpected destination content", async () => {
  const options = await setup();
  await expect(convertVerifiedCatalogBackup({ ...options, fault: (point, table) => {
    if (point === "after-batch-commit" && table === "source_snapshots") throw Error("interruption");
  } })).rejects.toThrow("interruption");
  const db = new Database(join(options.destinationDirectory, "legacy-catalog.sqlite"));
  try { db.exec("UPDATE source_snapshots SET retrieved_at='changed'"); } finally { db.close(); }
  await expect(convertVerifiedCatalogBackup({ ...options, resume: true })).rejects.toThrow(/drift/u);
  await writeFile(join(options.destinationDirectory, "unowned.sqlite"), "unexpected");
  await expect(convertVerifiedCatalogBackup({ ...options, resume: true })).rejects.toThrow(/Unexpected/u);
}, 30_000);

it("refuses cancellation before work and proves ordinary writable handles are denied", async () => {
  const options = await setup(); const abort = new AbortController(); abort.abort();
  await expect(convertVerifiedCatalogBackup({ ...options, signal: abort.signal })).rejects.toThrow();
  const manifest = await convertVerifiedCatalogBackup(options);
  expect(manifest.publication).toBe("ready-for-operator-review");
  await expect(writeFile(join(options.destinationDirectory, "legacy-catalog.sqlite"), "overwrite")).rejects.toThrow();
  await expect(rename(join(options.destinationDirectory, "legacy-catalog.sqlite"), join(options.destinationDirectory, "moved.sqlite"))).rejects.toThrow();
  await expect(rm(join(options.destinationDirectory, "legacy-catalog.sqlite"))).rejects.toThrow();
}, 30_000);
