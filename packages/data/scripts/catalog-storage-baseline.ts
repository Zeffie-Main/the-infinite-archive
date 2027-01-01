// Authored offline production fixture only; no private path, live store or network input.
// Measures where a production store spends bytes and prototypes mapping layouts in
// its own temp copy. Never mutates product code or a selected store.
//
// Run from the repository root in PowerShell:
//   $env:SQLITE_USE_URI="1"; pnpm exec tsx packages/data/scripts/catalog-storage-baseline.ts
import assert from "node:assert/strict";
import { existsSync, statSync } from "node:fs";
import { lstat, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { compactEvidenceVersion } from "../src/catalog-compact-evidence.js";
import { openDatabase } from "../src/database.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  activateInitialProductionComposition,
  readProductionApplicationHandle,
} from "./catalog-production-application.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import { createProductionCompositionBackup } from "./catalog-production-composition-backup.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";

const REAL_MAPPINGS_PER_ACTIVATION = 2_577_747;
const REAL_ACTIVATIONS = 5;
const MAPPING_TABLE = "catalog_dependency_mappings";

assert.equal(process.env.SQLITE_USE_URI, "1", "Set SQLITE_USE_URI=1 before launching the baseline");

type ByteMap = Record<string, number>;

export interface CatalogStorageMeasurement {
  method: "dbstat" | "rootpage-span";
  fileBytes: number;
  pageSize: number;
  pageCount: number;
  freePages: number;
  usedBytes: number;
  tables: ByteMap;
  indexes: ByteMap;
  rowCounts: ByteMap;
  mappings: {
    table: string;
    rows: number;
    tableBytes: number;
    indexBytes: number;
    totalBytes: number;
    bytesPerRow: number;
    payloadBytes: number;
  } | null;
  activations: {
    setId: string;
    declaredMappings: number;
    storedRows: number;
    payloadBytes: number;
    estimatedBytes: number;
  }[];
}

export interface MappingLayoutPrototype {
  rows: number;
  tableBytes: number;
  indexBytes: number;
  totalBytes: number;
  bytesPerRow: number;
  payloadBytes: number;
}

export interface CatalogStorageBaseline {
  format: "catalog-storage-baseline-v1";
  generatedAt: string;
  fixture: {
    kind: "authored-production-store";
    privateInputUsed: false;
    comparisonPrintings: number;
  };
  timingsMs: {
    fixture: number;
    measurement: number;
    prototypes: number;
    compactEvidence: number;
    managedCheckpoint: number;
  };
  measurement: CatalogStorageMeasurement;
  legacyComponent: CatalogStorageMeasurement;
  prototypes: {
    withoutRowid: MappingLayoutPrototype;
    integerSurrogates: MappingLayoutPrototype;
    delta: {
      changedRowsMeasured: number;
      note: string;
      bytesPerChangedRow: number;
    };
  };
  compactEvidence: {
    version: 2 | 3;
    rows: number;
    chunkCount: number;
    storageBytes: number;
    chunkBytes: number;
    setChunkBytes: number;
    totalBytes: number;
    bytesPerRow: number;
    legacyMappingsTable: boolean;
  };
  managedCheckpoint: {
    totalBytes: number;
    userBytes: number;
    componentBytes: number;
    components: { path: string; bytes: number }[];
    evidenceBytes: number;
    reuseSavingAtFiveCheckpoints: number;
  };
  estimates: {
    realMappingsPerActivation: number;
    realActivations: number;
    currentBytes: number;
    withoutRowidBytes: number;
    integerSurrogateBytes: number;
    deltaFloorBytes: number;
    deltaPerChangedFractionBytes: number;
    compactEvidenceBytes: number;
    note: string;
  };
}

function quote(identifier: string): string {
  return `"${identifier.replaceAll('"', '""')}"`;
}

function payloadBytesExpression(alias = ""): string {
  const prefix = alias ? `${alias}.` : "";
  return [
    `length(CAST(${prefix}set_id AS BLOB))`,
    `length(CAST(${prefix}family AS BLOB))`,
    `length(CAST(${prefix}key_json AS BLOB))`,
    `length(CAST(${prefix}evidence_json AS BLOB))`,
  ].join(" + ");
}

/**
 * Reads one SQLite file without writing it. dbstat is exact; the root-page span
 * fallback is an estimate that assumes each b-tree's pages stay contiguous.
 */
export function measureCatalogStorage(databasePath: string): CatalogStorageMeasurement {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const pageSize = db.pragma("page_size", { simple: true }) as number;
    const pageCount = db.pragma("page_count", { simple: true }) as number;
    const freePages = db.pragma("freelist_count", { simple: true }) as number;
    const tables: ByteMap = {};
    const indexes: ByteMap = {};
    let method: CatalogStorageMeasurement["method"] = "dbstat";
    try {
      const rows = db
        .prepare("SELECT name, SUM(pgsize) AS bytes FROM dbstat GROUP BY name ORDER BY name")
        .all() as { name: string; bytes: number }[];
      const kinds = new Map(
        (
          db.prepare("SELECT name, type FROM sqlite_master").all() as {
            name: string;
            type: string;
          }[]
        ).map((row) => [row.name, row.type]),
      );
      for (const row of rows) {
        const kind = kinds.get(row.name);
        if (kind === "index") indexes[row.name] = row.bytes;
        else if (kind === "table" && !row.name.startsWith("sqlite_")) tables[row.name] = row.bytes;
      }
    } catch {
      method = "rootpage-span";
      const objects = db
        .prepare("SELECT type, name, rootpage FROM sqlite_master WHERE rootpage > 0 ORDER BY rootpage")
        .all() as { type: string; name: string; rootpage: number }[];
      for (const [index, object] of objects.entries()) {
        const next = objects[index + 1]?.rootpage ?? pageCount + 1;
        const bytes = Math.max(1, next - object.rootpage) * pageSize;
        if (object.name.startsWith("sqlite_") && !object.name.startsWith("sqlite_autoindex_")) continue;
        if (object.type === "table") tables[object.name] = bytes;
        else if (object.type === "index") indexes[object.name] = bytes;
      }
    }

    const tableNames = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];
    const rowCounts: ByteMap = {};
    for (const table of tableNames)
      rowCounts[table] = db.prepare(`SELECT COUNT(*) FROM ${quote(table)}`).pluck().get() as number;

    let mappings: CatalogStorageMeasurement["mappings"] = null;
    const activations: CatalogStorageMeasurement["activations"] = [];
    if (tableNames.includes(MAPPING_TABLE)) {
      const totals = db
        .prepare(`SELECT COUNT(*) AS rows, COALESCE(SUM(${payloadBytesExpression()}), 0) AS payload FROM ${MAPPING_TABLE}`)
        .get() as { rows: number; payload: number };
      const indexBytes = Object.entries(indexes)
        .filter(([name]) => name.includes(MAPPING_TABLE))
        .reduce((sum, [, bytes]) => sum + bytes, 0);
      const tableBytes = tables[MAPPING_TABLE] ?? 0;
      const totalBytes = tableBytes + indexBytes;
      mappings = {
        table: MAPPING_TABLE,
        rows: totals.rows,
        tableBytes,
        indexBytes,
        totalBytes,
        bytesPerRow: totals.rows ? totalBytes / totals.rows : 0,
        payloadBytes: totals.payload,
      };
      const sets = db
        .prepare(
          `SELECT s.set_id, s.mappings_count,
            (SELECT COUNT(*) FROM ${MAPPING_TABLE} m WHERE m.set_id = s.set_id) AS stored_rows,
            (SELECT COALESCE(SUM(${payloadBytesExpression("m")}), 0) FROM ${MAPPING_TABLE} m WHERE m.set_id = s.set_id) AS payload
          FROM catalog_dependency_sets s ORDER BY s.rowid`,
        )
        .all() as { set_id: string; mappings_count: number; stored_rows: number; payload: number }[];
      for (const set of sets)
        activations.push({
          setId: set.set_id,
          declaredMappings: set.mappings_count,
          storedRows: set.stored_rows,
          payloadBytes: set.payload,
          estimatedBytes: totals.rows ? (totalBytes * set.stored_rows) / totals.rows : 0,
        });
    }

    return {
      method,
      fileBytes: statSync(databasePath).size,
      pageSize,
      pageCount,
      freePages,
      usedBytes: (pageCount - freePages) * pageSize,
      tables,
      indexes,
      rowCounts,
      mappings,
      activations,
    };
  } finally {
    db.close();
  }
}

function prototypeTableBytes(db: Database.Database, table: string): number {
  const row = db.prepare("SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name = ?").get(table) as {
    bytes: number;
  };
  const indexes = db.prepare("SELECT COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat WHERE name LIKE ?").get(
    `sqlite_autoindex_${table}%`,
  ) as { bytes: number };
  return row.bytes + indexes.bytes;
}

/**
 * Builds compact mapping layouts in a throwaway copy of the measured store.
 * The source user.sqlite is never changed and its immutable triggers are not
 * exercised.
 */
export async function prototypeMappingLayouts(
  sourcePath: string,
  prototypePath: string,
): Promise<CatalogStorageBaseline["prototypes"]> {
  const source = new Database(sourcePath, { readonly: true, fileMustExist: true });
  try {
    await source.backup(prototypePath);
  } finally {
    source.close();
  }
  const db = new Database(prototypePath);
  try {
    const rows = db
      .prepare(`SELECT set_id, family, key_json, evidence_json FROM ${MAPPING_TABLE} ORDER BY rowid`)
      .all() as { set_id: string; family: string; key_json: string; evidence_json: string }[];
    assert(rows.length > 0, "The authored fixture must contain dependency mappings");
    const families = [...new Set(rows.map((row) => row.family))].sort();
    const familySequence = new Map(families.map((family, index) => [family, index + 1]));

    db.exec(`
      CREATE TABLE proto_without_rowid(
        set_id TEXT NOT NULL, family TEXT NOT NULL, key_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
        PRIMARY KEY(set_id, family, key_json)) WITHOUT ROWID;
      CREATE TABLE proto_integer_surrogates(
        set_seq INTEGER NOT NULL, family_seq INTEGER NOT NULL, key_json TEXT NOT NULL, evidence_json TEXT NOT NULL,
        PRIMARY KEY(set_seq, family_seq, key_json)) WITHOUT ROWID;
    `);
    const withoutRowid = db.prepare("INSERT INTO proto_without_rowid VALUES(?,?,?,?)");
    const integerSurrogates = db.prepare("INSERT INTO proto_integer_surrogates VALUES(?,?,?,?)");
    db.transaction(() => {
      for (const row of rows) {
        withoutRowid.run(row.set_id, row.family, row.key_json, row.evidence_json);
        integerSurrogates.run(1, familySequence.get(row.family)!, row.key_json, row.evidence_json);
      }
    })();

    const payload = db
      .prepare(`SELECT COALESCE(SUM(${payloadBytesExpression()}), 0) AS bytes FROM ${MAPPING_TABLE}`)
      .get() as { bytes: number };
    const summarize = (table: string): MappingLayoutPrototype => {
      const tableBytes = prototypeTableBytes(db, table);
      return {
        rows: rows.length,
        tableBytes,
        indexBytes: 0,
        totalBytes: tableBytes,
        bytesPerRow: tableBytes / rows.length,
        payloadBytes: payload.bytes,
      };
    };
    const integer = summarize("proto_integer_surrogates");
    return {
      withoutRowid: summarize("proto_without_rowid"),
      integerSurrogates: integer,
      delta: {
        changedRowsMeasured: 0,
        note:
          "The fixture has one activation, so an identical refresh stores zero changed rows; a delta uses the compact row layout.",
        bytesPerChangedRow: integer.bytesPerRow,
      },
    };
  } finally {
    db.close();
  }
}

/** Measures the compact v2 layout a newly initialized composition store writes. */
function measureCompactEvidence(databasePath: string): CatalogStorageBaseline["compactEvidence"] {
  const db = new Database(databasePath, { readonly: true, fileMustExist: true });
  try {
    const names = ["catalog_dependency_storage", "catalog_dependency_chunks", "catalog_dependency_set_chunks"];
    const measured = new Map(
      (
        db.prepare("SELECT name, COALESCE(SUM(pgsize), 0) AS bytes FROM dbstat GROUP BY name").all() as {
          name: string;
          bytes: number;
        }[]
      )
        .filter((row) => names.includes(row.name))
        .map((row) => [row.name, row.bytes]),
    );
    const rows = Number(
      (db.prepare("SELECT COALESCE(SUM(mappings_count), 0) FROM catalog_dependency_sets").pluck().get() as number) ?? 0,
    );
    const chunkCount = db.prepare("SELECT COUNT(*) FROM catalog_dependency_chunks").pluck().get() as number;
    const storageBytes = measured.get("catalog_dependency_storage") ?? 0;
    const chunkBytes = measured.get("catalog_dependency_chunks") ?? 0;
    const setChunkBytes = measured.get("catalog_dependency_set_chunks") ?? 0;
    const totalBytes = storageBytes + chunkBytes + setChunkBytes;
    return {
      version: compactEvidenceVersion(db),
      rows,
      chunkCount,
      storageBytes,
      chunkBytes,
      setChunkBytes,
      totalBytes,
      bytesPerRow: rows ? totalBytes / rows : 0,
      legacyMappingsTable: Boolean(
        db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='catalog_dependency_mappings'").get(),
      ),
    };
  } finally {
    db.close();
  }
}

async function treeBytes(root: string, prefix = ""): Promise<{ bytes: number; files: { path: string; bytes: number }[] }> {  let bytes = 0;
  const files: { path: string; bytes: number }[] = [];
  for (const entry of await readdir(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    const relativePath = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      const child = await treeBytes(path, relativePath);
      bytes += child.bytes;
      files.push(...child.files);
    } else {
      const size = (await lstat(path)).size;
      bytes += size;
      files.push({ path: relativePath, bytes: size });
    }
  }
  return { bytes, files };
}

/**
 * Builds, measures and removes one authored production store under `parent`.
 * A fresh temp directory is always created and removed in `finally`, after
 * unsealing the Windows-owned tree; no caller-selected path is opened.
 */
export async function runCatalogStorageBaseline(parent: string = tmpdir()): Promise<CatalogStorageBaseline> {
  const root = await mkdtemp(join(parent, "w73-storage-baseline-"));
  try {
    const timings = { fixture: 0, measurement: 0, prototypes: 0, compactEvidence: 0, managedCheckpoint: 0 };
    const started = (): number => performance.now();
    const fixtureStarted = started();
    const original = openDatabase(await createMigrationFixture(root, false, false, 40));
    const backup = join(root, "verified.sqlite");
    try {
      await createVerifiedBackup(original, backup);
    } finally {
      original.close();
    }
    const converted = join(root, "converted");
    const legacyDestination = join(root, "legacy-store");
    const compactDestination = join(root, "compact-store");
    await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
    await initializeProductionCatalogStore({
      conversionDirectory: converted,
      destinationDirectory: legacyDestination,
      composition: true,
      evidenceLayout: "legacy",
    });
    const legacyCheckpoint = join(legacyDestination, "initialization.json");
    const legacyHandle = await readProductionApplicationHandle(
      legacyCheckpoint,
      await sha256File(legacyCheckpoint),
    );
    await activateInitialProductionComposition(legacyHandle);
    timings.fixture = performance.now() - fixtureStarted;

    const measurementStarted = started();
    const measurement = measureCatalogStorage(legacyHandle.userPath);
    assert(measurement.mappings && measurement.mappings.totalBytes > 0, "Expected non-zero mapping bytes");
    const legacyComponent = measureCatalogStorage(legacyHandle.legacy.identity.path);
    timings.measurement = performance.now() - measurementStarted;

    const prototypeStarted = started();
    const prototypes = await prototypeMappingLayouts(legacyHandle.userPath, join(root, "prototype.sqlite"));
    timings.prototypes = performance.now() - prototypeStarted;

    const compactStarted = started();
    await initializeProductionCatalogStore({
      conversionDirectory: converted,
      destinationDirectory: compactDestination,
      composition: true,
    });
    const compactCheckpoint = join(compactDestination, "initialization.json");
    const compactHandle = await readProductionApplicationHandle(
      compactCheckpoint,
      await sha256File(compactCheckpoint),
    );
    await activateInitialProductionComposition(compactHandle);
    const compactEvidence = measureCompactEvidence(compactHandle.userPath);
    timings.compactEvidence = performance.now() - compactStarted;

    const checkpointStarted = started();
    const managedCheckpoint = join(root, "managed-checkpoint");
    await createProductionCompositionBackup({ ...compactHandle, destinationDirectory: managedCheckpoint });
    const checkpointTree = await treeBytes(managedCheckpoint);
    const components = checkpointTree.files.filter((file) => file.path.startsWith("components/"));
    const componentBytes = components.reduce((sum, file) => sum + file.bytes, 0);
    const checkpointUser = measureCatalogStorage(join(managedCheckpoint, "user.sqlite"));
    const checkpointEvidenceBytes =
      checkpointUser.mappings?.totalBytes ??
      ["catalog_dependency_storage", "catalog_dependency_chunks", "catalog_dependency_set_chunks"].reduce(
        (sum, name) => sum + (checkpointUser.tables[name] ?? 0),
        0,
      );
    timings.managedCheckpoint = performance.now() - checkpointStarted;

    const currentBytes = REAL_ACTIVATIONS * REAL_MAPPINGS_PER_ACTIVATION * measurement.mappings.bytesPerRow;
    const withoutRowidBytes =
      REAL_ACTIVATIONS * REAL_MAPPINGS_PER_ACTIVATION * prototypes.withoutRowid.bytesPerRow;
    const integerSurrogateBytes =
      REAL_ACTIVATIONS * REAL_MAPPINGS_PER_ACTIVATION * prototypes.integerSurrogates.bytesPerRow;
    const compactEvidenceBytes =
      REAL_ACTIVATIONS * REAL_MAPPINGS_PER_ACTIVATION * compactEvidence.bytesPerRow;
    return {
      format: "catalog-storage-baseline-v1",
      generatedAt: new Date().toISOString(),
      fixture: { kind: "authored-production-store", privateInputUsed: false, comparisonPrintings: 40 },
      timingsMs: {
        fixture: Math.round(timings.fixture),
        measurement: Math.round(timings.measurement),
        prototypes: Math.round(timings.prototypes),
        compactEvidence: Math.round(timings.compactEvidence),
        managedCheckpoint: Math.round(timings.managedCheckpoint),
      },
      measurement,
      legacyComponent,
      prototypes,
      compactEvidence,
      managedCheckpoint: {
        totalBytes: checkpointTree.bytes,
        userBytes: checkpointTree.files.find((file) => file.path === "user.sqlite")?.bytes ?? 0,
        componentBytes,
        components,
        evidenceBytes: checkpointEvidenceBytes,
        reuseSavingAtFiveCheckpoints: (REAL_ACTIVATIONS - 1) * componentBytes,
      },
      estimates: {
        realMappingsPerActivation: REAL_MAPPINGS_PER_ACTIVATION,
        realActivations: REAL_ACTIVATIONS,
        currentBytes,
        withoutRowidBytes,
        integerSurrogateBytes,
        deltaFloorBytes: integerSurrogateBytes / REAL_ACTIVATIONS,
        deltaPerChangedFractionBytes:
          ((REAL_ACTIVATIONS - 1) * REAL_MAPPINGS_PER_ACTIVATION * prototypes.integerSurrogates.bytesPerRow),
        compactEvidenceBytes,
        note:
          "Scaled from authored bytes per mapping, not a live store. The legacy measurement uses the old mapping table; compact evidence is measured directly from a newly initialized compact-v2 store. Delta cost is base rows plus the changed fraction c of the remaining four activations: floor + c * deltaPerChangedFractionBytes. Compact evidence ignores cross-activation chunk dedup, so its estimate is conservative.",
      },
    };
  } finally {
    if (existsSync(root)) {
      async function unseal(path: string): Promise<void> {
        unsealOwnedWindowsDirectory(path);
        for (const entry of await readdir(path, { withFileTypes: true })) {
          const child = join(path, entry.name);
          if (entry.isDirectory()) await unseal(child);
          else unsealOwnedWindowsFile(child);
        }
      }
      await unseal(root);
    }
    await rm(root, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? resolve(process.argv[1]) : "";
if (invokedPath === fileURLToPath(import.meta.url)) {
  const report = await runCatalogStorageBaseline();
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
}
