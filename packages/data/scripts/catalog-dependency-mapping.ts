// Slice 5B experiment: closed synthetic inputs only. No production opener or activation authority.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, open, readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { assertDatabaseIntegrity, sha256File } from "../src/backup.js";
import { SCRYFALL_CATALOG_SOURCE_SCHEMA } from "../src/catalog-source.js";
import { assertCommanderCatalogFactSnapshot } from "../src/commander-catalog-store.js";
import { openDatabase } from "../src/database.js";
import { inventorySyntheticDependencies } from "./catalog-dependency-inventory.js";
import { auditSchema15, userTables } from "./catalog-migration-audit.js";

export const preparedSetFormat = "mtg-tool-synthetic-prepared-dependencies-v1";
export const preparedSetFile = "prepared-set.json";
export interface SyntheticGeneration {
  kind: "newly-generated-synthetic-staging";
  generationId: string;
  path: string;
  sha256: string;
}
export interface PreparationInputs {
  bundleDirectory: string;
  candidate: SyntheticGeneration;
  retained: SyntheticGeneration[];
  /** Explicit, ordered fallback authorization. Must retain the original legacy baseline. */
  historicalFallbackOrder: string[];
}
export type SnapshotPreparationInputs = Omit<PreparationInputs, "candidate"> & {
  candidate: SyntheticGeneration | null;
  /** Original provenance for references introduced after the legacy conversion. */
  referencePins?: { family: "image" | "source"; key: (string | number)[]; generationId: string }[];
};
export type SyntheticDependencyInventory = Awaited<ReturnType<typeof inventorySyntheticDependencies>>;
export type SyntheticSnapshotInventory = Omit<SyntheticDependencyInventory, "format" | "scope"> & { format: string; scope: string };
type Inventory = Awaited<ReturnType<typeof inventorySyntheticDependencies>>;
type Requirement = Inventory["requirements"][number];
type Row = Record<string, string | number | null>;
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const keyOf = (family: string, key: readonly (string | number)[]) => JSON.stringify([family, key]);
const compareId = (a: { generationId: string }, b: { generationId: string }) =>
  a.generationId < b.generationId ? -1 : a.generationId > b.generationId ? 1 : 0;

async function closedFile(path: string, expectedHash: string) {
  assert(/^[0-9a-f]{64}$/u.test(expectedHash), "Invalid component hash");
  const info = await lstat(path);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Component must be a regular unlinked file");
  const canonical = await realpath(path);
  const normalize = (value: string) => process.platform === "win32" ? value.toLowerCase() : value;
  assert.equal(normalize(canonical), normalize(resolve(path)), "Component path traverses a link");
  for (const suffix of ["-wal", "-shm", "-journal"]) {
    let exists = true;
    try { await lstat(`${path}${suffix}`); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; exists = false; }
    assert(!exists, "Component must be closed and sidecar-free");
  }
  assert.equal(await sha256File(path), expectedHash, "Component hash mismatch");
  return info.size;
}

async function readEvidence(generationId: string, path: string, sha256: string, kind: "legacy-baseline" | "synthetic-staged-generation", required: ReadonlySet<string>) {
  const sizeBytes = await closedFile(path, sha256);
  const connection = openDatabase(path, { readonly: true, fileMustExist: true });
  try {
    const db = connection.sqlite;
    assertDatabaseIntegrity(db);
    const rows = (sql: string) => db.prepare(sql).all() as Row[];
    const sources = rows(`SELECT id,provider,feed,provider_updated_at,provider_updated_state,provider_updated_reason,
      retrieved_at,content_sha256,source_schema FROM source_snapshots ORDER BY id`);
    const iterate = (sql: string) => db.prepare(sql).iterate() as Iterable<Row>;
    const oracleCount = (db.prepare("SELECT count(*) n FROM oracle_cards").get() as { n: number }).n;
    const printingCount = (db.prepare("SELECT count(*) n FROM printings").get() as { n: number }).n;
    if (kind === "synthetic-staged-generation") {
      const audit = auditSchema15(connection);
      assert(audit.tables.filter(table => userTables.some(name => name === table.table)).every(table => table.rows === 0),
        "Synthetic staged generations cannot contain user rows");
      assert.equal(sources.length, 1, "Synthetic staged generation must have exactly one source");
      assert(oracleCount > 0 && printingCount > 0, "Empty candidate generation");
      const source = sources[0]!;
      assert.equal(source.provider, "scryfall");
      assert.equal(source.feed, "all_cards");
      assert.equal(source.source_schema, SCRYFALL_CATALOG_SOURCE_SCHEMA, "Unsupported normalization schema");
      const statuses = rows("SELECT status FROM source_snapshots");
      assert.equal(statuses[0]!.status, "staging", "Expected synthetic staging source");
      assertCommanderCatalogFactSnapshot(connection, source.id as string, oracleCount);
    }
    const evidence = new Map<string, { sourceSnapshotId: string; evidenceSha256: string }>();
    const sourceIds = new Set(sources.map(row => row.id));
    const printings = new Map<string, string | null>();
    const add = (family: Requirement["family"], key: (string | number)[], row: Row, source: string) => {
      assert(sourceIds.has(source), "Missing evidence source");
      const id = keyOf(family, key);
      // Scan every identity for integrity, but retain row proofs only for the
      // captured inventory. PK/unique constraints establish global uniqueness.
      if (!required.has(id)) return;
      assert(!evidence.has(id), "Duplicate evidence identity");
      evidence.set(id, { sourceSnapshotId: source, evidenceSha256: hash(row) });
    };
    for (const row of sources) add("source", [row.id as string], row, row.id as string);
    for (const row of iterate("SELECT oracle_id,source_snapshot_id FROM oracle_cards ORDER BY oracle_id")) add("oracle", [row.oracle_id as string], row, row.source_snapshot_id as string);
    for (const row of iterate("SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason,source_snapshot_id FROM printings ORDER BY printing_id")) {
      printings.set(row.printing_id as string, row.oracle_id as string | null);
      add("printing", [row.printing_id as string], row, row.source_snapshot_id as string);
      if (row.oracle_id !== null) add("printing-oracle", [row.printing_id as string, row.oracle_id as string], row, row.source_snapshot_id as string);
    }
    for (const row of iterate(`SELECT f.printing_id,f.finish,p.source_snapshot_id FROM printing_finishes f
      JOIN printings p ON p.printing_id=f.printing_id ORDER BY f.printing_id,f.finish`)) {
      add("finish", [row.printing_id as string, row.finish as string], row, row.source_snapshot_id as string);
    }
    for (const row of iterate("SELECT * FROM printing_images ORDER BY printing_id,face_index")) add("image", [row.printing_id as string, row.face_index as number], row, row.source_snapshot_id as string);
    // Preserve the previous JSON-array fingerprint byte for byte without
    // materializing the entire retained price history or one huge JSON string.
    const priceDigest = createHash("sha256").update("[");
    let priceRows = 0;
    for (const row of iterate("SELECT * FROM price_observations ORDER BY id")) {
      if (priceRows++) priceDigest.update(",");
      priceDigest.update(JSON.stringify(row));
    }
    priceDigest.update("]");
    return {
      descriptor: { generationId, kind, sha256, sizeBytes, originSchemaVersion: 15 as const,
        storageFormat: kind === "legacy-baseline" ? "mtg-tool-synthetic-split-v1" : "schema-15-staging",
        sources, sourceFingerprint: hash(sources) },
      evidence, printings,
      priceRetention: { generationId, rows: priceRows, rowsSha256: priceDigest.digest("hex"),
        observationKey: ["generationId", "id"] as const },
    };
  } finally { connection.close(); }
}

export async function prepareSyntheticDependencies(inputs: PreparationInputs) {
  inputs = structuredClone(inputs);
  const inventory = await inventorySyntheticDependencies(inputs.bundleDirectory);
  const prepared = await resolveSyntheticSnapshotDependencies(inputs, inventory);
  assert.deepEqual(await inventorySyntheticDependencies(inputs.bundleDirectory), inventory, "Inventory changed during preparation");
  return prepared;
}

// Shared evidence resolver for the separately versioned 5D logical snapshot. The caller must
// capture/validate that snapshot and bind its token; this function grants no activation authority.
// A null candidate selects only the verified legacy baseline for initial/fallback preparation.
export async function resolveSyntheticSnapshotDependencies(inputs: SnapshotPreparationInputs, inventory: SyntheticSnapshotInventory) {
  inputs = structuredClone(inputs);
  const handles = [...(inputs.candidate ? [inputs.candidate] : []), ...inputs.retained];
  const ids = new Set(["legacy-baseline"]);
  for (const handle of handles) {
    assert.equal(handle.kind, "newly-generated-synthetic-staging", "Expected synthetic generation handle");
    assert(/^[a-z][a-z0-9-]{0,63}$/u.test(handle.generationId), "Invalid generation ID");
    assert(!ids.has(handle.generationId), "Duplicate or reserved generation ID");
    ids.add(handle.generationId);
  }
  const order = inputs.historicalFallbackOrder;
  assert(new Set(order).size === order.length && order.includes("legacy-baseline"), "Invalid historical fallback order");
  assert(order.every(id => ids.has(id) && id !== inputs.candidate?.generationId), "Unregistered historical fallback");
  const baseline = inventory.input.catalogComponents[0]!;
  const baselinePath = join(inputs.bundleDirectory, ...baseline.path.split("/"));
  const paths = [baselinePath, ...handles.map(handle => handle.path)].map(path =>
    process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path));
  assert.equal(new Set(paths).size, paths.length, "One component file cannot have multiple generation IDs");
  const required = new Set(inventory.requirements.map(requirement => keyOf(requirement.family, requirement.key)));
  const catalogs = [await readEvidence("legacy-baseline", baselinePath, baseline.sha256, "legacy-baseline", required)];
  for (const handle of handles) catalogs.push(await readEvidence(handle.generationId, handle.path, handle.sha256, "synthetic-staged-generation", required));
  catalogs.sort((a, b) => compareId(a.descriptor, b.descriptor));
  const catalogById = new Map(catalogs.map(catalog => [catalog.descriptor.generationId, catalog]));
  const legacy = catalogById.get("legacy-baseline")!;
  const candidate = catalogById.get(inputs.candidate?.generationId ?? "legacy-baseline")!;
  const pins = new Map<string, string>();
  for (const pin of inputs.referencePins ?? []) {
    assert((pin.family === "image" || pin.family === "source") && ids.has(pin.generationId), "Invalid reference pin");
    const key = keyOf(pin.family, pin.key);
    assert(!pins.has(key), "Duplicate reference pin");
    pins.set(key, pin.generationId);
  }

  // Source identity is immutable even when activation status or generation membership changes.
  const sourceHashes = new Map<string, string>();
  const knownPrintingOracles = new Map<string, string>();
  for (const catalog of catalogs) {
    for (const source of catalog.descriptor.sources) {
      const id = source.id as string;
      assert(!sourceHashes.has(id) || sourceHashes.get(id) === hash(source), "Conflicting source provenance");
      sourceHashes.set(id, hash(source));
    }
    for (const [id, oracleId] of catalog.printings) {
      if (oracleId === null) continue;
      assert(!knownPrintingOracles.has(id) || knownPrintingOracles.get(id) === oracleId, "Conflicting printing/Oracle identity");
      knownPrintingOracles.set(id, oracleId);
    }
  }
  const mappings = inventory.requirements.map(requirement => {
    const id = keyOf(requirement.family, requirement.key);
    const pinned = requirement.family === "image" || requirement.family === "source";
    // A known printing whose candidate Oracle is unknown cannot satisfy a known pair via fallback.
    if (requirement.family === "printing-oracle") {
      const printingId = requirement.key[0] as string;
      assert(!candidate.printings.has(printingId) || candidate.printings.get(printingId) === requirement.key[1], "Candidate cannot satisfy known printing/Oracle identity");
    }
    const pin = pins.get(id);
    const selected = pinned ? (pin ? catalogById.get(pin) : legacy) : [candidate, ...order.map(generationId => catalogById.get(generationId)!)]
      .find(catalog => catalog.evidence.has(id));
    const found = selected?.evidence.get(id);
    assert(selected && found, `Missing dependency: ${id}`);
    const reason = requirement.family === "image" ? "original-art"
      : requirement.family === "source" ? "original-source"
      : selected === candidate ? "current" : "historical";
    return { ...requirement, generationId: selected.descriptor.generationId, ...found, reason };
  });
  const profilePins = mappings.filter(mapping => mapping.family === "source").flatMap(mapping =>
    mapping.references.filter(reference => reference.table === "commander_rules_profiles").map(reference => ({
      profileId: reference.rowKey[0], sourceSnapshotId: mapping.sourceSnapshotId, generationId: mapping.generationId,
    })));
  // Verify closed component inputs again after all evidence has been read.
  for (const handle of handles) await closedFile(handle.path, handle.sha256);
  await closedFile(baselinePath, baseline.sha256);
  const body = {
    format: preparedSetFormat, scope: inventory.scope === "closed-synthetic-bundle-only"
      ? "closed-synthetic-inputs-only" : "synthetic-reference-snapshot-only", activationEligible: false as const,
    inventorySha256: inventory.inventorySha256, candidateGenerationId: inputs.candidate?.generationId ?? "legacy-baseline",
    historicalFallbackOrder: [...order], controlState: inventory.controlState,
    copiedUserHeads: inventory.copiedUserHeads,
    components: catalogs.map(catalog => catalog.descriptor), mappings, profilePins,
    priceRetention: catalogs.map(catalog => catalog.priceRetention),
    unresolvedReferences: inventory.unconstrainedReferences,
    retainedGenerationIds: catalogs.map(catalog => catalog.descriptor.generationId),
  };
  return { ...body, setId: hash(body) };
}

export async function publishSyntheticDependencies(inputs: PreparationInputs, destination: string) {
  const prepared = await prepareSyntheticDependencies(inputs);
  // An absent directory gives this publication one owner. Partial output never validates as a set.
  await mkdir(destination);
  const file = await open(join(destination, preparedSetFile), "wx");
  try { await file.writeFile(`${JSON.stringify(prepared, null, 2)}\n`); await file.sync(); }
  finally { await file.close(); }
  return prepared;
}

export async function validatePreparedSyntheticDependencies(inputs: PreparationInputs, directory: string) {
  const file = join(directory, preparedSetFile);
  const info = await lstat(file);
  assert(info.isFile() && !info.isSymbolicLink() && info.nlink === 1, "Prepared set must be a regular unlinked file");
  const stored: unknown = JSON.parse(await readFile(file, "utf8"));
  const current = await prepareSyntheticDependencies(inputs);
  assert.deepEqual(stored, current, "Prepared dependency set is stale or altered");
  return current;
}
