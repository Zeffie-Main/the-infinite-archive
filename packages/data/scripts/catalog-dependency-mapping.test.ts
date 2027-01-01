import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { createDependencyGenerationFixture } from "./catalog-dependency-generation-fixture.js";
import {
  prepareSyntheticDependencies, preparedSetFile, publishSyntheticDependencies,
  validatePreparedSyntheticDependencies, type PreparationInputs, type SyntheticGeneration,
} from "./catalog-dependency-mapping.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { catalogTables } from "./catalog-migration-audit.js";
import { createSyntheticSplitBundle, splitBundleManifestName } from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

const directories: string[] = [];
const printing = "20000000-0000-4000-8000-000000000001";
const oracle = "10000000-0000-4000-8000-000000000001";
type Transform = Parameters<typeof createDependencyGenerationFixture>[2];

async function setup(transform?: Transform, firstActivation = false) {
  const root = await mkdtemp(join(tmpdir(), "mtg-slice5-mapping-test-"));
  directories.push(root);
  const sourcePath = await createMigrationFixture(root);
  if (firstActivation) {
    const db = new Database(sourcePath);
    try { db.exec("UPDATE source_snapshots SET status='superseded'"); } finally { db.close(); }
  }
  await convertSyntheticSchema15Fixture({ path: sourcePath, kind: "newly-generated-synthetic-schema-15-fixture" }, join(root, "split"));
  const bundleDirectory = join(root, "bundle");
  const bundle = await createSyntheticSplitBundle(join(root, "split"), bundleDirectory);
  const candidate = await createDependencyGenerationFixture(root, "candidate", transform);
  const inputs: PreparationInputs = { bundleDirectory, candidate, retained: [], historicalFallbackOrder: ["legacy-baseline"] };
  return { root, sourcePath, bundle, inputs };
}

async function editGeneration(generation: SyntheticGeneration, edit: (db: Database.Database) => void, rehash = true) {
  const db = new Database(generation.path);
  try { edit(db); } finally { db.close(); }
  if (rehash) generation.sha256 = await sha256File(generation.path);
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    const child = relative(resolve(tmpdir()), resolve(directory));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-mapping-test-"));
    await rm(directory, { recursive: true, force: true });
  }
});

it("publishes a deterministic immutable set with exact current mappings, original art/profile pins and qualified price retention", async () => {
  const { root, sourcePath, bundle, inputs } = await setup();
  const sourceHash = await sha256File(sourcePath);
  const prepared = await publishSyntheticDependencies(inputs, join(root, "prepared"));
  expect(await validatePreparedSyntheticDependencies(inputs, join(root, "prepared"))).toEqual(prepared);
  expect(prepared.setId).toMatch(/^[0-9a-f]{64}$/u);
  expect(prepared.mappings.find(row => row.family === "printing-oracle" && row.key[0] === printing))
    .toMatchObject({ key: [printing, oracle], generationId: "candidate", reason: "current" });
  expect(prepared.mappings.find(row => row.family === "image" && row.key[0] === printing && row.key[1] === 1))
    .toMatchObject({ generationId: "legacy-baseline", sourceSnapshotId: "legacy-source", reason: "original-art" });
  expect(prepared.profilePins).toContainEqual({ profileId: "fixture-profile", sourceSnapshotId: "legacy-source", generationId: "legacy-baseline" });
  expect(prepared.priceRetention.every(row => row.observationKey.join(":") === "generationId:id")).toBe(true);
  expect(prepared.priceRetention.find(row => row.generationId === "legacy-baseline")?.rows).toBeGreaterThan(0);
  expect(prepared.activationEligible).toBe(false);
  expect(prepared.controlState.referenceEpoch.state).toBe("unavailable");
  expect(await sha256File(sourcePath)).toBe(sourceHash);
  expect(await sha256File(join(inputs.bundleDirectory, ...bundle.user.path.split("/")))).toBe(bundle.user.sha256);
  expect(await sha256File(inputs.candidate.path)).toBe(inputs.candidate.sha256);
  await expect(publishSyntheticDependencies(inputs, join(root, "prepared"))).rejects.toMatchObject({ code: "EEXIST" });
}, 15_000); // Includes native conversion, backup publication and repeated full-file verification.

it("uses explicitly ordered previous/legacy fallback when the candidate lacks exact printing, finish and image evidence", async () => {
  const { root, inputs } = await setup(records => records.filter(record => record.id !== printing));
  const previous = await createDependencyGenerationFixture(root, "previous");
  inputs.retained = [previous];
  inputs.historicalFallbackOrder = ["previous", "legacy-baseline"];
  const prepared = await prepareSyntheticDependencies(inputs);
  expect(prepared.mappings.find(row => row.family === "finish" && row.key[0] === printing && row.key[1] === "foil"))
    .toMatchObject({ generationId: "previous", reason: "historical" });
  expect(prepared.mappings.find(row => row.family === "image" && row.key[0] === printing && row.key[1] === 1))
    .toMatchObject({ generationId: "legacy-baseline", sourceSnapshotId: "legacy-source" });
  expect(prepared.retainedGenerationIds).toEqual(["candidate", "legacy-baseline", "previous"]);
  inputs.historicalFallbackOrder = ["legacy-baseline"];
  const legacy = await prepareSyntheticDependencies(inputs);
  expect(legacy.mappings.find(row => row.family === "printing" && row.key[0] === printing)?.generationId).toBe("legacy-baseline");
  expect(legacy.setId).not.toBe(prepared.setId);
});

it("preserves unknown identities and prepares first activation with no previous head", async () => {
  const { inputs } = await setup(undefined, true);
  const prepared = await prepareSyntheticDependencies(inputs);
  expect(prepared.controlState.copiedCatalogHeads).toEqual([]);
  expect(prepared.controlState.activationSequence.state).toBe("unavailable");
  expect(prepared.unresolvedReferences.some(row => row.table === "deck_entries" && row.key.includes(null))).toBe(true);
  expect(prepared.mappings.every(row => row.key.every(value => value !== null))).toBe(true);
  expect(prepared.retainedGenerationIds).toContain("legacy-baseline");
});

it("keeps a missing finish historical while the same printing resolves currently, and never substitutes a missing face", async () => {
  const { inputs } = await setup(records => records.map(record => record.id === printing
    ? { ...record, finishes: ["nonfoil"], card_faces: (record.card_faces as Record<string, unknown>[]).map((face, index) =>
      index === 1 ? { ...face, image_uris: undefined } : face) } : record));
  const prepared = await prepareSyntheticDependencies(inputs);
  expect(prepared.mappings.find(row => row.family === "printing" && row.key[0] === printing)?.generationId).toBe("candidate");
  expect(prepared.mappings.find(row => row.family === "finish" && row.key[0] === printing && row.key[1] === "foil"))
    .toMatchObject({ generationId: "legacy-baseline", reason: "historical" });
  expect(prepared.mappings.find(row => row.family === "image" && row.key[0] === printing && row.key[1] === 1))
    .toMatchObject({ generationId: "legacy-baseline", sourceSnapshotId: "legacy-source" });
});

it("rejects conflicting known printing identity rather than hiding it behind historical fallback", async () => {
  const { inputs } = await setup(records => records.map(record => record.id === printing
    ? { ...record, oracle_id: "10000000-0000-4000-8000-000000000009" } : record));
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("Conflicting printing/Oracle identity");
});

it("retains the historical array digest for full price history, including an empty history", async () => {
  const { inputs } = await setup();
  for (const empty of [false, true]) {
    if (empty) await editGeneration(inputs.candidate, db => db.exec("DELETE FROM price_observations"));
    const db = new Database(inputs.candidate.path, { readonly: true });
    let expected: string; let count: number;
    try {
      const rows = db.prepare("SELECT * FROM price_observations ORDER BY id").all();
      count = rows.length;
      expected = createHash("sha256").update(JSON.stringify(rows)).digest("hex");
    } finally { db.close(); }
    const prepared = await prepareSyntheticDependencies(inputs);
    expect(prepared.priceRetention.find(row => row.generationId === "candidate"))
      .toMatchObject({ rows: count, rowsSha256: expected });
  }
});

it("still rejects conflicting printing identities outside the user's required inventory", async () => {
  const extraId = "20000000-0000-4000-8000-000000000099";
  const addExtra: Transform = records => [...records, { ...records[0]!, id: extraId }];
  const { root, inputs } = await setup(addExtra);
  const prepared = await prepareSyntheticDependencies(inputs);
  const db = new Database(inputs.candidate.path, { readonly: true });
  let unused: { printing_id: string } | undefined;
  try {
    const required = new Set(prepared.mappings.filter(row => row.family === "printing").map(row => row.key[0]));
    unused = (db.prepare("SELECT printing_id FROM printings WHERE oracle_id IS NOT NULL").all() as { printing_id: string }[])
      .find(row => !required.has(row.printing_id));
  } finally { db.close(); }
  assert(unused, "Fixture must include an unreferenced printing");
  const previous = await createDependencyGenerationFixture(root, "previous", records =>
    addExtra(records).map(record => record.id === unused!.printing_id
      ? { ...record, oracle_id: "10000000-0000-4000-8000-000000000009" } : record));
  inputs.retained = [previous];
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("Conflicting printing/Oracle identity");
});

it("rejects an unknown candidate Oracle for a known printing/Oracle requirement", async () => {
  const { inputs } = await setup();
  await editGeneration(inputs.candidate, db => db.prepare(`UPDATE printings
    SET oracle_id=NULL,oracle_id_state='unknown',oracle_id_reason='not-provided' WHERE printing_id=?`).run(printing));
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("Candidate cannot satisfy known printing/Oracle identity");
});

it("rejects conflicting source provenance across two retained generations", async () => {
  const { root, inputs } = await setup();
  const previous = { ...inputs.candidate, generationId: "previous", path: join(root, "previous.sqlite") };
  await copyFile(inputs.candidate.path, previous.path);
  await editGeneration(previous, db => db.exec("UPDATE source_snapshots SET retrieved_at='2026-09-29T00:00:00.000Z'"));
  inputs.retained = [previous];
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("Conflicting source provenance");
});

it("permits one immutable source in multiple generations and ignores retained input ordering", async () => {
  const { root, inputs } = await setup();
  const previous = { ...inputs.candidate, generationId: "previous", path: join(root, "previous.sqlite") };
  await copyFile(inputs.candidate.path, previous.path);
  const older = await createDependencyGenerationFixture(root, "older");
  inputs.retained = [previous, older];
  const prepared = await prepareSyntheticDependencies(inputs);
  inputs.retained.reverse();
  expect(await prepareSyntheticDependencies(inputs)).toEqual(prepared);
  expect(prepared.components.find(row => row.generationId === "previous")?.sourceFingerprint)
    .toBe(prepared.components.find(row => row.generationId === "candidate")?.sourceFingerprint);
});

it("rejects missing baseline components and never publishes a partial dependency set", async () => {
  const { root, inputs, bundle } = await setup();
  await rm(join(inputs.bundleDirectory, ...bundle.catalogComponents[0]!.path.split("/")));
  await expect(publishSyntheticDependencies(inputs, join(root, "prepared"))).rejects.toThrow(/missing or undeclared/iu);
  await expect(readFile(join(root, "prepared", preparedSetFile))).rejects.toMatchObject({ code: "ENOENT" });
});

it.each(["duplicate", "same-file", "unknown-fallback", "missing-baseline"])("rejects invalid generation selection: %s", async kind => {
  const { inputs } = await setup();
  if (kind === "duplicate") inputs.retained.push({ ...inputs.candidate });
  if (kind === "same-file") inputs.retained.push({ ...inputs.candidate, generationId: "same-file" });
  if (kind === "unknown-fallback") inputs.historicalFallbackOrder.push("absent");
  if (kind === "missing-baseline") inputs.historicalFallbackOrder = [];
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow(/generation ID|fallback/iu);
});

it("invalidates a published set after candidate bytes or a newly accepted candidate fingerprint changes", async () => {
  const { root, inputs } = await setup();
  await publishSyntheticDependencies(inputs, join(root, "prepared"));
  await editGeneration(inputs.candidate, db => db.exec("UPDATE oracle_cards SET name='Changed synthetic facts'"), false);
  await expect(validatePreparedSyntheticDependencies(inputs, join(root, "prepared"))).rejects.toThrow("Component hash mismatch");
  inputs.candidate.sha256 = await sha256File(inputs.candidate.path);
  await expect(validatePreparedSyntheticDependencies(inputs, join(root, "prepared"))).rejects.toThrow("stale or altered");
});

it("rejects tampered prepared mappings even when the file still parses", async () => {
  const { root, inputs } = await setup();
  const prepared = await publishSyntheticDependencies(inputs, join(root, "prepared"));
  prepared.mappings[0]!.generationId = "invented";
  await writeFile(join(root, "prepared", preparedSetFile), JSON.stringify(prepared));
  await expect(validatePreparedSyntheticDependencies(inputs, join(root, "prepared"))).rejects.toThrow("stale or altered");
});

it("invalidates preparation when a revalidated user snapshot changes", async () => {
  const { root, inputs, bundle } = await setup();
  await publishSyntheticDependencies(inputs, join(root, "prepared"));
  const userPath = join(inputs.bundleDirectory, ...bundle.user.path.split("/"));
  const db = new Database(userPath);
  try { db.exec("UPDATE import_batches SET created_at='2026-09-29'"); } finally { db.close(); }
  bundle.user.sha256 = await sha256File(userPath);
  bundle.user.sizeBytes = (await stat(userPath)).size;
  await writeFile(join(inputs.bundleDirectory, splitBundleManifestName), JSON.stringify(bundle));
  await expect(validatePreparedSyntheticDependencies(inputs, join(root, "prepared"))).rejects.toThrow("stale or altered");
});

it("rejects an empty catalog even when its schema and source are present", async () => {
  const { inputs } = await setup();
  await editGeneration(inputs.candidate, db => {
    db.pragma("foreign_keys=OFF");
    for (const table of catalogTables) db.exec(`DELETE FROM "${table}"`);
  });
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("Empty candidate generation");
});

it("rejects unsupported schema, unknown manifest coverage and active sidecars", async () => {
  const { inputs } = await setup();
  await writeFile(`${inputs.candidate.path}-wal`, "unfinished");
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("sidecar-free");
  await rm(`${inputs.candidate.path}-wal`);
  await editGeneration(inputs.candidate, db => db.exec("UPDATE app_metadata SET value='16' WHERE key='schema_version'"));
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow("schema 15");
  await editGeneration(inputs.candidate, db => db.exec("UPDATE app_metadata SET value='15' WHERE key='schema_version'; DELETE FROM commander_catalog_facts"));
  await expect(prepareSyntheticDependencies(inputs)).rejects.toThrow(/facts are incomplete/iu);
});
