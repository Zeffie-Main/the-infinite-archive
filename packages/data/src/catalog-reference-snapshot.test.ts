import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, copyFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import Database from "better-sqlite3";
import { beforeAll, afterAll, describe, expect, it } from "vitest";
import { createMigrationFixture } from "../scripts/catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "../scripts/catalog-production-conversion.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "../scripts/catalog-conversion-safety.js";
import { openDatabase } from "./database.js";
import { createVerifiedBackup } from "./backup.js";
import { captureCatalogReferences } from "./catalog-dependency-inventory.js";
import { captureCatalogReferenceSnapshot } from "./catalog-reference-snapshot.js";
import type { CatalogDependencyProof } from "./catalog-dependency-resolver.js";

const parent = fileURLToPath(new URL("../../../.local/reference-snapshot-tests/", import.meta.url));
let root: string, converted: string, db: Database.Database;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const metadata = ["conversion_copy_progress", "conversion_metadata", "conversion_schema"];
describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("complete reference snapshot", () => {
  beforeAll(async () => {
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(join(parent, "fixture-"));
    const fixture = await createMigrationFixture(root, true);
    const source = openDatabase(fixture);
    try {
      await createVerifiedBackup(source, join(root, "verified.sqlite"));
    } finally {
      source.close();
    }
    converted = join(root, "converted");
    await convertVerifiedCatalogBackup({
      verifiedBackupPath: join(root, "verified.sqlite"),
      destinationDirectory: converted,
    });
    const path = join(root, "mutable.sqlite");
    await copyFile(join(converted, "user.sqlite"), path);
    unsealOwnedWindowsFile(path);
    db = new Database(path);
    // Exercise UTF-16 order (astral versus BMP), quotes/escapes and nullable keys.
    const put = db.prepare("INSERT INTO catalog_oracle_identities VALUES(?)");
    for (const id of ['a"quoted', "a\\slash", "😀", "\uE000", "a", "bc", "c"]) put.run(id);
    const putPrinting = db.prepare("INSERT INTO catalog_printing_identities VALUES(?,?,?,?)");
    putPrinting.run("a", "bc", "known", null);
    putPrinting.run("ab", "c", "known", null);
    for (const id of ["caf\u00e9", "cafe\u0301"])
      putPrinting.run(id, null, "unknown", "authored Unicode distinction");
  }, 30_000);
  afterAll(async () => {
    db?.close();
    if (!root) return;
    const child = relative(resolve(parent), resolve(root));
    assert(child.startsWith("fixture-") && !child.includes(sep));
    if (converted) {
      unsealOwnedWindowsDirectory(converted);
      for (const file of ["user.sqlite", "legacy-catalog.sqlite"]) unsealOwnedWindowsFile(join(converted, file));
    }
    await rm(root, { recursive: true, force: true });
  });
  it("matches the materialized canonical inventory and full ordered mappings", () => {
    const expected = captureCatalogReferences(db, metadata);
    const snapshot = captureCatalogReferenceSnapshot(db, metadata);
    try {
      expect(snapshot.inventorySha256).toBe(hash(expected));
      expect(snapshot.requirementsCount).toBe(expected.requirements.length);
      expect(snapshot.unconstrainedReferencesCount).toBe(expected.unconstrainedReferences.length);
      expect(snapshot.tableCoverage).toEqual(expected.tableCoverage);
      expect([...snapshot.requirements()]).toEqual(expected.requirements.map(({ family, key }) => ({ family, key })));
      const proofs: CatalogDependencyProof[] = expected.requirements.map(({ family, key }) => ({
        family,
        key,
        generationId: "authored",
        sourceSnapshotId: "fixture-source",
        reason: "current",
      }));
      let offset = 0;
      expect(
        snapshot.map((keys) => {
          const batch = proofs.slice(offset, offset + keys.length);
          offset += keys.length;
          return batch;
        }),
      ).toBe(hash(proofs));
      expect([...snapshot.mappings()]).toEqual(proofs);
      expect(() => snapshot.map(() => [])).toThrow(/already mapped/u);
    } finally {
      snapshot.close();
    }
    expect(() => [...snapshot.requirements()]).toThrow(/closed/u);
  });
  it("preserves the empty-inventory digest and refuses incomplete proof batches", () => {
    const empty = new Database(":memory:");
    try {
      // Preserve exact table/FK shapes while testing the genuinely empty case.
      const schema = db
        .prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .all() as { sql: string }[];
      for (const row of schema) empty.exec(row.sql);
      const snapshot = captureCatalogReferenceSnapshot(empty, metadata);
      try {
        expect(snapshot.requirementsCount).toBe(0);
        expect(snapshot.inventorySha256).toBe(hash(captureCatalogReferences(empty, metadata)));
        expect(snapshot.map(() => [])).toBe(hash([]));
      } finally {
        snapshot.close();
      }
    } finally {
      empty.close();
    }
    const invalid = captureCatalogReferenceSnapshot(db, metadata);
    try {
      expect(() => invalid.map(() => [])).toThrow(/every reference key/u);
    } finally {
      invalid.close();
    }
  });
  it("keeps composite prefixes, Unicode spellings and equal keys in different families distinct", () => {
    const expected = captureCatalogReferences(db, metadata);
    const snapshot = captureCatalogReferenceSnapshot(db, metadata);
    try {
      const keys = [...snapshot.requirements()];
      expect(snapshot.inventorySha256).toBe(hash(expected));
      expect(keys).toEqual(expected.requirements.map(({ family, key }) => ({ family, key })));
      expect(keys).toEqual(expect.arrayContaining([
        { family: "oracle", key: ["a"] },
        { family: "printing", key: ["a"] },
        { family: "printing-oracle", key: ["a", "bc"] },
        { family: "printing-oracle", key: ["ab", "c"] },
        { family: "printing", key: ["caf\u00e9"] },
        { family: "printing", key: ["cafe\u0301"] },
      ]));
      const decomposed = keys.findIndex(({ family, key }) => family === "printing" && key[0] === "cafe\u0301");
      const composed = keys.findIndex(({ family, key }) => family === "printing" && key[0] === "caf\u00e9");
      expect(decomposed).toBeLessThan(composed);
    } finally {
      snapshot.close();
    }
  });
  it("refuses unclassified tables and a mismatched non-first mapping key", () => {
    db.exec("CREATE TABLE unexpected_reference(id TEXT PRIMARY KEY)");
    try {
      expect(() => captureCatalogReferenceSnapshot(db, metadata)).toThrow(/Unclassified/u);
    } finally {
      db.exec("DROP TABLE unexpected_reference");
    }
    const invalid = captureCatalogReferenceSnapshot(db, metadata);
    try {
      expect(() =>
        invalid.map((keys) =>
          keys.map((key, index) => ({
            ...key,
            key: index === 1 ? ["wrong"] : key.key,
            generationId: "authored",
            sourceSnapshotId: "fixture-source",
            reason: "current",
          })),
        ),
      ).toThrow(/different reference key/u);
    } finally {
      invalid.close();
    }
  });
});
