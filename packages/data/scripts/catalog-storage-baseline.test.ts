// Authored proof that the storage baseline measures real mapping bytes and
// removes its own fixture. No private store, path or network input is used.
import { existsSync } from "node:fs";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCatalogStorageBaseline } from "./catalog-storage-baseline.js";

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")(
  "catalog storage baseline",
  () => {
    it("measures legacy mapping bytes and the smaller compact v2 bytes of a new store", async () => {
      const parent = await mkdtemp(join(tmpdir(), "p73-catalog-storage-baseline-"));
      try {
        const report = await runCatalogStorageBaseline(parent);

        expect(report.measurement.mappings).not.toBeNull();
        expect(report.measurement.tables.catalog_dependency_mappings).toBeGreaterThan(0);
        expect(
          report.measurement.indexes["sqlite_autoindex_catalog_dependency_mappings_1"],
        ).toBeGreaterThan(0);
        expect(report.measurement.mappings!.totalBytes).toBeGreaterThan(0);
        expect(report.measurement.activations.length).toBeGreaterThan(0);
        expect(report.prototypes.integerSurrogates.totalBytes).toBeGreaterThan(0);
        expect(report.compactEvidence.version).toBe(2);
        expect(report.compactEvidence.legacyMappingsTable).toBe(false);
        expect(report.compactEvidence.totalBytes).toBeGreaterThan(0);
        expect(report.compactEvidence.bytesPerRow).toBeLessThan(report.measurement.mappings!.bytesPerRow);
        expect(await readdir(parent)).toEqual([]);
        expect(existsSync(parent)).toBe(true);
      } finally {
        await rm(parent, { recursive: true, force: true });
      }
    }, 200_000);
  },
);
