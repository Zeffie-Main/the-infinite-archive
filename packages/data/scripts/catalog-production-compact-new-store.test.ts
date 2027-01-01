// Authored proof that newly initialized composition stores write compact v2
// evidence, keep every activation literally, survive backup/restore, and refuse
// a corrupted chunk. No private store, path or provider source is read.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { compactEvidenceVersion } from "../src/catalog-compact-evidence.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import {
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionDependencyEvidence,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import { validateCatalogReferenceControl } from "../src/catalog-reference-control.js";
import { openImmutableCatalog } from "../src/catalog-verified-files.js";
import { openDatabase } from "../src/database.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { readProductionApplicationHandle } from "./catalog-production-application.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";

const parent = fileURLToPath(new URL("../../../.local/compact-new-store-tests/", import.meta.url));
type Handle = Awaited<ReturnType<typeof readProductionApplicationHandle>>;
let root: string, compactHandle: Handle, legacyHandle: Handle;

function readonly(path: string): Database.Database {
  return new Database(path, { readonly: true, fileMustExist: true });
}

function setIds(handle: Handle): string[] {
  const db = readonly(handle.userPath);
  try {
    return db.prepare("SELECT set_id FROM catalog_dependency_sets ORDER BY rowid").pluck().all() as string[];
  } finally {
    db.close();
  }
}

function evidence(handle: Handle, setId: string) {
  const db = readonly(handle.userPath);
  try {
    return [...readProductionDependencyEvidence(db, setId)];
  } finally {
    db.close();
  }
}

function setMeta(handle: Handle, setId: string): { mappings_count: number; mappings_sha256: string } {
  const db = readonly(handle.userPath);
  try {
    return db
      .prepare("SELECT mappings_count,mappings_sha256 FROM catalog_dependency_sets WHERE set_id=?")
      .get(setId) as { mappings_count: number; mappings_sha256: string };
  } finally {
    db.close();
  }
}

function digest(rows: { evidence_json: string }[]): string {
  return createHash("sha256").update(`[${rows.map((row) => row.evidence_json).join(",")}]`).digest("hex");
}

async function activate(handle: Handle, count: number): Promise<void> {
  const db = new Database(handle.userPath, { fileMustExist: true });
  const cache = createLegacyCatalogCache(handle.legacy);
  try {
    validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db));
    const lease = await cache.acquire(handle.legacy.identity);
    try {
      const catalog = openImmutableCatalog(lease);
      let source: unknown;
      try {
        source = catalog.sqlite
          .prepare("SELECT source_snapshot_id FROM legacy_catalog_heads WHERE provider='scryfall' AND feed='all_cards'")
          .pluck()
          .get();
      } finally {
        catalog.close();
      }
      assert(typeof source === "string");
      const input = {
        components: [
          { kind: "legacy" as const, generationId: "legacy-baseline" as const, receipt: handle.legacy, lease },
        ],
        currentGenerationId: "legacy-baseline",
        historicalFallbackOrder: [],
        legacySourceSnapshotId: source,
      };
      for (let index = 0; index < count; index++)
        completeProductionCompositionSmoke(
          db,
          switchProductionActivation(db, prepareProductionCompositionActivation(db, input)),
          input,
        );
    } finally {
      lease.release();
    }
  } finally {
    db.close();
    await cache.close();
  }
}

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("new production store compact evidence", () => {
  beforeAll(async () => {
    await mkdir(parent, { recursive: true });
    root = await mkdtemp(join(parent, "fixture-"));
    const original = openDatabase(await createMigrationFixture(root, false, false, 40));
    const backup = join(root, "verified.sqlite");
    try {
      await createVerifiedBackup(original, backup);
    } finally {
      original.close();
    }
    const converted = join(root, "converted");
    await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
    for (const layout of ["compact-v2", "legacy"] as const) {
      const destination = join(root, `${layout}-store`);
      await initializeProductionCatalogStore({
        conversionDirectory: converted,
        destinationDirectory: destination,
        composition: true,
        ...(layout === "legacy" ? { evidenceLayout: "legacy" as const } : {}),
      });
      const checkpoint = join(destination, "initialization.json");
      const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
      await activate(handle, 3);
      if (layout === "compact-v2") compactHandle = handle;
      else legacyHandle = handle;
    }
  }, 180_000);

  afterAll(async () => {
    if (!root) return;
    expect(relative(parent, root)).toMatch(/^fixture-[^\\/]+$/u);
    async function unseal(path: string) {
      unsealOwnedWindowsDirectory(path);
      for (const entry of await readdir(path, { withFileTypes: true })) {
        const child = join(path, entry.name);
        if (entry.isDirectory()) await unseal(child);
        else unsealOwnedWindowsFile(child);
      }
    }
    await unseal(root);
    await rm(root, { recursive: true, force: true });
  }, 60_000);

  it("writes compact v2 evidence identical to a legacy-layout store from the same input", () => {
    const db = readonly(compactHandle.userPath);
    try {
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_mappings'").get(),
      ).toBeUndefined();
      expect(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_retirements'").get(),
      ).toBeUndefined();
      expect(compactEvidenceVersion(db)).toBe(2);
    } finally {
      db.close();
    }
    const compactSets = setIds(compactHandle),
      legacySets = setIds(legacyHandle);
    expect(compactSets).toHaveLength(3);
    expect(legacySets).toHaveLength(3);
    for (const [index, compactSet] of compactSets.entries()) {
      const compactRows = evidence(compactHandle, compactSet);
      const legacyRows = evidence(legacyHandle, legacySets[index]!);
      const compactMeta = setMeta(compactHandle, compactSet);
      const legacyMeta = setMeta(legacyHandle, legacySets[index]!);
      expect(compactMeta.mappings_count).toBe(compactRows.length);
      expect(legacyMeta.mappings_count).toBe(legacyRows.length);
      expect(compactRows).toEqual(legacyRows);
      expect(digest(compactRows)).toBe(compactMeta.mappings_sha256);
      expect(digest(legacyRows)).toBe(legacyMeta.mappings_sha256);
      expect(compactMeta.mappings_sha256).toBe(legacyMeta.mappings_sha256);
    }
  });

  it("keeps every activation's literal payload after three activations", () => {
    for (const setId of setIds(compactHandle)) {
      const db = readonly(compactHandle.userPath);
      try {
        expect(
          db.prepare("SELECT COUNT(*) FROM catalog_dependency_set_chunks WHERE set_id=?").pluck().get(setId),
        ).toBeGreaterThan(0);
      } finally {
        db.close();
      }
      const rows = evidence(compactHandle, setId);
      expect(rows.length).toBe(setMeta(compactHandle, setId).mappings_count);
      expect(digest(rows)).toBe(setMeta(compactHandle, setId).mappings_sha256);
    }
  });

  it("reads identical evidence after a backup and restore round trip", async () => {
    const backupDirectory = join(root, "backup"),
      destinationDirectory = join(root, "restored");
    await createProductionCompositionBackup({ ...compactHandle, destinationDirectory: backupDirectory });
    const restored = await restoreProductionCompositionBackup({
      ...compactHandle,
      backupDirectory,
      destinationDirectory,
    });
    expect(restored.controlFormat).toBe("composition-compact-evidence-v2");
    const checkpoint = join(destinationDirectory, "restoration.json");
    const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    expect(setIds(handle)).toEqual(setIds(compactHandle));
    for (const setId of setIds(handle)) expect(evidence(handle, setId)).toEqual(evidence(compactHandle, setId));
    const db = readonly(handle.userPath);
    try {
      expect(compactEvidenceVersion(db)).toBe(2);
    } finally {
      db.close();
    }
  });

  it("refuses a corrupted compact chunk on read instead of accepting it", async () => {
    const targetSet = setIds(compactHandle)[0]!;
    const corruptedPath = join(root, "corrupted-user.sqlite");
    const source = readonly(compactHandle.userPath);
    try {
      await source.backup(corruptedPath);
    } finally {
      source.close();
    }
    const db = new Database(corruptedPath);
    try {
      const chunk = db
        .prepare(
          `SELECT chunks.sha256,chunks.data FROM catalog_dependency_chunks AS chunks
           WHERE chunks.sha256 IN (SELECT chunk_sha256 FROM catalog_dependency_set_chunks WHERE set_id=?)
           LIMIT 1`,
        )
        .get(targetSet) as { sha256: string; data: Buffer } | undefined;
      assert(chunk, "The authored activation must have a compact chunk");
      const updateGuards = db
        .prepare(
          "SELECT name,sql FROM sqlite_master WHERE type='trigger' AND tbl_name='catalog_dependency_chunks' AND name LIKE '%update%'",
        )
        .all() as { name: string; sql: string }[];
      for (const trigger of updateGuards) db.exec(`DROP TRIGGER "${trigger.name}"`);
      db.prepare("UPDATE catalog_dependency_chunks SET data=? WHERE sha256=?").run(
        Buffer.alloc(chunk.data.length),
        chunk.sha256,
      );
      for (const trigger of updateGuards) db.exec(trigger.sql);
    } finally {
      db.close();
    }
    const check = readonly(corruptedPath);
    try {
      expect(() => [...readProductionDependencyEvidence(check, targetSet)]).toThrow(
        /not valid deflate-raw|raw size mismatch|hash mismatch/u,
      );
    } finally {
      check.close();
    }
  });
});
