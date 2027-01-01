import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, resolve, sep } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it } from "vitest";
import { sha256File } from "../src/backup.js";
import { captureCatalogReferences } from "../src/catalog-dependency-inventory.js";
import { captureCatalogReferenceSnapshot } from "../src/catalog-reference-snapshot.js";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { createCatalogDependencyResolver } from "../src/catalog-dependency-resolver.js";
import { inventorySyntheticDependencies } from "./catalog-dependency-inventory.js";
import { userTables } from "./catalog-migration-audit.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  createSyntheticSplitBundle,
  restoreSyntheticSplitBundle,
  splitBundleManifestName,
  splitBundleUserPath,
  type SyntheticSplitBundleManifest,
} from "./catalog-migration-split-bundle.js";
import { convertSyntheticSchema15Fixture } from "./catalog-migration-split-converter.js";

const directories: string[] = [];
const printing = "20000000-0000-4000-8000-000000000001";
const oracle = "10000000-0000-4000-8000-000000000001";

it("spools the identical full inventory and mapping evidence with bounded JavaScript rows", async () => {
  const { bundle, manifest } = await setup();
  const userPath = join(bundle, ...manifest.user.path.split("/")),
    before = await sha256File(userPath);
  const user = new Database(userPath, { readonly: true });
  const component = manifest.catalogComponents[0]!;
  const catalog = new Database(join(bundle, ...component.path.split("/")), { readonly: true });
  const snapshot = captureCatalogReferenceSnapshot(user, ["experimental_conversion_metadata"]);
  try {
    const inventory = captureCatalogReferences(user, ["experimental_conversion_metadata"]);
    expect(snapshot.inventorySha256).toBe(catalogEvidenceSha256(inventory));
    expect([...snapshot.requirements()]).toEqual(inventory.requirements.map(({ family, key }) => ({ family, key })));
    expect(snapshot.unconstrainedReferencesCount).toBe(inventory.unconstrainedReferences.length);
    expect(snapshot.tableCoverage).toEqual(inventory.tableCoverage);
    const resolver = createCatalogDependencyResolver(catalog, "legacy-baseline"),
      proofs = resolver(inventory.requirements);
    expect(snapshot.map(resolver)).toBe(catalogEvidenceSha256(proofs));
    expect([...snapshot.mappings()]).toEqual(proofs);
    expect(() => snapshot.map(resolver)).toThrow("already mapped");
  } finally {
    snapshot.close();
    catalog.close();
    user.close();
  }
  expect(() => [...snapshot.requirements()]).toThrow("closed");
  expect(await sha256File(userPath)).toBe(before);
});

it("preserves UTF-16 key ordering and can retry failed mappings without publishing partial proofs", async () => {
  const { bundle, manifest } = await setup();
  const user = new Database(join(bundle, ...manifest.user.path.split("/")));
  let snapshot: ReturnType<typeof captureCatalogReferenceSnapshot> | undefined;
  try {
    const put = user.prepare(
      "INSERT INTO catalog_printing_identities VALUES(?,NULL,'unknown','authored ordering fixture')",
    );
    user.transaction(() => {
      put.run("\u{10000}");
      put.run("\uE000");
      for (let index = 0; index < 520; index++) put.run(`batch-${String(index).padStart(4, "0")}`);
    }).immediate();
    snapshot = captureCatalogReferenceSnapshot(user, ["experimental_conversion_metadata"]);
    const held = snapshot;
    const inventory = captureCatalogReferences(user, ["experimental_conversion_metadata"]);
    expect(snapshot.inventorySha256).toBe(catalogEvidenceSha256(inventory));
    let visited = 0;
    const resolve = (
      keys: readonly { family: (typeof inventory.requirements)[number]["family"]; key: (string | number)[] }[],
    ) =>
      keys.map((key) => ({
        family: key.family,
        key: [...key.key],
        generationId: "test-only",
        sourceSnapshotId: "test-only",
      }));
    expect(() =>
      held.map((keys) => {
        if (++visited === 3) throw new Error("interrupted");
        return resolve(keys);
      }),
    ).toThrow("interrupted");
    expect(() => [...held.mappings()]).toThrow("no retained mappings");
    expect(snapshot.map(resolve)).toBe(catalogEvidenceSha256(resolve(inventory.requirements)));
    expect([...snapshot.mappings()]).toEqual(resolve(inventory.requirements));
    const hashOnly = captureCatalogReferenceSnapshot(user, ["experimental_conversion_metadata"]);
    try {
      expect(hashOnly.map(resolve, false)).toBe(snapshot.mappingsSha256);
      expect(() => [...hashOnly.mappings()]).toThrow("no retained mappings");
    } finally {
      hashOnly.close();
    }
  } finally {
    snapshot?.close();
    user.close();
  }
});

it("checks every bounded batch proof and refuses missing, extra or reordered evidence", async () => {
  const { bundle, manifest } = await setup();
  const user = new Database(join(bundle, ...manifest.user.path.split("/")));
  try {
    const put = user.prepare("INSERT INTO catalog_printing_identities VALUES(?,NULL,'unknown','authored batch fixture')");
    user.transaction(() => {
      for (let index = 0; index < 520; index++) put.run(`batch-${String(index).padStart(4, "0")}`);
    }).immediate();
    const inventory = captureCatalogReferences(user, ["experimental_conversion_metadata"]);
    const resolve = (keys: readonly Pick<(typeof inventory.requirements)[number], "family" | "key">[]) =>
      keys.map((key) => ({ family: key.family, key: [...key.key], generationId: "test-only", sourceSnapshotId: "test-only" }));
    for (const invalid of [
      (keys: Parameters<typeof resolve>[0]) => resolve(keys).slice(1),
      (keys: Parameters<typeof resolve>[0]) => [...resolve(keys), resolve(keys)[0]!],
      (keys: Parameters<typeof resolve>[0]) => resolve(keys).reverse(),
    ]) {
      const snapshot = captureCatalogReferenceSnapshot(user, ["experimental_conversion_metadata"]);
      try {
        expect(() => snapshot.map(invalid)).toThrow(/Resolver/);
        expect(() => [...snapshot.mappings()]).toThrow("no retained mappings");
        const sizes: number[] = [];
        expect(snapshot.map((keys) => {
          sizes.push(keys.length);
          return resolve(keys);
        })).toBe(catalogEvidenceSha256(resolve(inventory.requirements)));
        expect(sizes.length).toBeGreaterThan(2);
        expect(sizes.every((size) => size > 0 && size <= 256)).toBe(true);
        expect([...snapshot.mappings()]).toEqual(resolve(inventory.requirements));
      } finally {
        snapshot.close();
      }
    }
  } finally {
    user.close();
  }
});

it("fails closed before spooling unclassified reference tables", async () => {
  const { bundle, manifest } = await setup();
  const user = new Database(join(bundle, ...manifest.user.path.split("/")));
  try {
    user.exec("CREATE TABLE future_references(id TEXT PRIMARY KEY)");
    expect(() => captureCatalogReferenceSnapshot(user, ["experimental_conversion_metadata"])).toThrow("Unclassified");
  } finally {
    user.close();
  }
});

async function setup(editSource?: (source: Database.Database) => void) {
  const root = await mkdtemp(join(tmpdir(), "mtg-slice5-inventory-test-"));
  directories.push(root);
  const path = await createMigrationFixture(root);
  if (editSource) {
    const source = new Database(path);
    try {
      editSource(source);
    } finally {
      source.close();
    }
  }
  await convertSyntheticSchema15Fixture(
    { path, kind: "newly-generated-synthetic-schema-15-fixture" },
    join(root, "split"),
  );
  const bundle = join(root, "bundle");
  const manifest = await createSyntheticSplitBundle(join(root, "split"), bundle);
  return { root, path, bundle, manifest };
}

async function alterUserAndReseal(bundle: string, edit: (user: Database.Database) => void) {
  const path = join(bundle, ...splitBundleUserPath.split("/"));
  const user = new Database(path);
  try {
    edit(user);
  } finally {
    user.close();
  }
  const manifestPath = join(bundle, splitBundleManifestName);
  const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as SyntheticSplitBundleManifest;
  manifest.user.sha256 = await sha256File(path);
  manifest.user.sizeBytes = (await stat(path)).size;
  await writeFile(manifestPath, JSON.stringify(manifest));
}

afterEach(async () => {
  for (const directory of directories.splice(0)) {
    const child = relative(resolve(tmpdir()), resolve(directory));
    assert(!child.startsWith(`..${sep}`) && !child.includes(sep) && child.startsWith("mtg-slice5-inventory-test-"));
    await rm(directory, { recursive: true, force: true });
  }
});

it("produces an identical content-bound inventory after repeat reads and bundle restore without writing inputs", async () => {
  const { path, bundle, root, manifest } = await setup();
  const sourceHash = await sha256File(path);
  const inventory = await inventorySyntheticDependencies(bundle);
  expect(await inventorySyntheticDependencies(bundle)).toEqual(inventory);
  await restoreSyntheticSplitBundle(bundle, join(root, "restored"));
  expect(await inventorySyntheticDependencies(join(root, "restored"))).toEqual(inventory);
  expect(await sha256File(path)).toBe(sourceHash);
  expect(await sha256File(join(bundle, ...manifest.user.path.split("/")))).toBe(manifest.user.sha256);
  for (const component of manifest.catalogComponents) {
    expect(await sha256File(join(bundle, ...component.path.split("/")))).toBe(component.sha256);
  }
  expect(inventory.inventorySha256).toMatch(/^[0-9a-f]{64}$/u);
  expect(inventory.activationEligible).toBe(false);
  expect(inventory.controlState.referenceEpoch.state).toBe("unavailable");
  expect(inventory.controlState.activationSequence.state).toBe("unavailable");
});

it("covers all user tables and 12 cross-boundary FK groups including inactive lots, imports and old deck revisions", async () => {
  const { bundle } = await setup();
  const inventory = await inventorySyntheticDependencies(bundle);
  const coverage = inventory.tableCoverage.filter((row) => userTables.some((table) => table === row.table));
  expect(coverage.map((row) => row.table).sort()).toEqual([...userTables].sort());
  expect(coverage.reduce((sum, row) => sum + row.catalogForeignKeyGroups, 0)).toBe(12);
  const pair = inventory.requirements.find((row) => row.family === "printing-oracle" && row.key[0] === printing);
  expect(pair?.key).toEqual([printing, oracle]);
  expect(pair?.references).toEqual(
    expect.arrayContaining([
      { table: "import_rows", rowKey: ["batch", 1], columns: ["resolved_printing_id", "resolved_oracle_id"] },
      { table: "inventory_lots", rowKey: ["old-lot"], columns: ["printing_id", "oracle_id"] },
      { table: "inventory_lots", rowKey: ["new-lot"], columns: ["printing_id", "oracle_id"] },
      { table: "deck_entries", rowKey: ["v1", "entry"], columns: ["printing_id", "oracle_id"] },
      { table: "deck_entries", rowKey: ["v2", "locked-entry"], columns: ["printing_id", "oracle_id"] },
    ]),
  );
});

it("retains exact finish/face and profile source pins plus the complete legacy price and identity closure", async () => {
  const { bundle } = await setup((source) =>
    source.exec(`
    INSERT INTO commander_rules_profiles
    SELECT 'inactive-profile',schema_version,format,effective_date,artifact_sha256,catalog_source_snapshot_id,
      source_artifact_json,installed_artifact_json,installed_at FROM commander_rules_profiles;
  `),
  );
  const inventory = await inventorySyntheticDependencies(bundle);
  expect(
    inventory.requirements
      .find((row) => row.family === "finish" && row.key[0] === printing && row.key[1] === "foil")
      ?.references.some((row) => row.table === "deck_entries"),
  ).toBe(true);
  expect(
    inventory.requirements.find((row) => row.family === "image" && row.key[0] === printing && row.key[1] === 1)
      ?.references,
  ).toContainEqual({
    table: "deck_presentations",
    rowKey: ["deck"],
    columns: ["artwork_printing_id", "artwork_face_index"],
  });
  expect(
    inventory.requirements.find((row) => row.family === "source" && row.key[0] === "legacy-source")?.references,
  ).toContainEqual({
    table: "commander_rules_profiles",
    rowKey: ["fixture-profile"],
    columns: ["catalog_source_snapshot_id"],
  });
  expect(
    inventory.requirements.find((row) => row.family === "source" && row.key[0] === "legacy-source")?.references,
  ).toContainEqual({
    table: "commander_rules_profiles",
    rowKey: ["inactive-profile"],
    columns: ["catalog_source_snapshot_id"],
  });
  expect(inventory.retainedClosure.componentIds).toEqual(["legacy-baseline"]);
  expect(inventory.retainedClosure.sourceSnapshotIds).toContain("legacy-source");
  expect(inventory.retainedClosure.reasons).toContain("price-history");
  expect(inventory.tableCoverage.find((row) => row.table === "catalog_image_identities")?.rows).toBeGreaterThan(1);
});

it("keeps unknown import/deck identities and unbound composite keys explicitly nullable", async () => {
  const { bundle } = await setup();
  const inventory = await inventorySyntheticDependencies(bundle);
  expect(inventory.unconstrainedReferences).toContainEqual({
    table: "import_rows",
    rowKey: ["batch", 2],
    columns: ["resolved_printing_id", "resolved_oracle_id"],
    family: "printing-oracle",
    key: [null, null],
    state: "nullable-reference",
  });
  expect(
    inventory.unconstrainedReferences.some(
      (row) => row.table === "deck_entries" && row.rowKey[0] === "v2" && row.rowKey[1] === "entry",
    ),
  ).toBe(true);
  expect(
    inventory.unconstrainedReferences.some(
      (row) =>
        row.table === "catalog_printing_identities" &&
        row.family === "printing-oracle" &&
        row.key[0] !== null &&
        row.key[1] === null,
    ),
  ).toBe(true);
  expect(inventory.requirements.every((row) => row.key.every((value) => value !== null))).toBe(true);
});

it("handles empty reference histories and no active catalog head without inventing an activation or dropping the baseline", async () => {
  const { bundle } = await setup((source) => {
    source.pragma("foreign_keys=OFF");
    const triggers = source.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as {
      name: string;
      sql: string;
    }[];
    for (const trigger of triggers) source.exec(`DROP TRIGGER "${trigger.name}"`);
    // The converter requires its authored fixture marker batch; it has no catalog references.
    for (const table of userTables.filter((table) => table !== "import_batches")) source.exec(`DELETE FROM "${table}"`);
    for (const trigger of triggers) source.exec(trigger.sql);
    source.exec("UPDATE source_snapshots SET status='superseded'");
  });
  const inventory = await inventorySyntheticDependencies(bundle);
  expect(inventory.controlState.copiedCatalogHeads).toEqual([]);
  expect(inventory.copiedUserHeads).toEqual({ collectionSources: [], decks: [], commanderRulesProfiles: [] });
  expect(
    inventory.tableCoverage
      .filter((row) => row.table !== "import_batches" && userTables.some((table) => table === row.table))
      .every((row) => row.rows === 0),
  ).toBe(true);
  expect(inventory.requirements.length).toBeGreaterThan(0);
  expect(inventory.retainedClosure.componentIds).toEqual(["legacy-baseline"]);
  expect(inventory.activationEligible).toBe(false);
});

it("refuses unclassified user tables instead of silently claiming full dependency coverage", async () => {
  const { bundle } = await setup();
  await alterUserAndReseal(bundle, (user) => user.exec("CREATE TABLE future_user_references(id TEXT PRIMARY KEY)"));
  await expect(inventorySyntheticDependencies(bundle)).rejects.toThrow("Unclassified or missing user-store table");
});

it("refuses unknown catalog FK shapes even in empty classified tables", async () => {
  const { bundle } = await setup();
  await alterUserAndReseal(bundle, (user) =>
    user.exec("ALTER TABLE decks ADD COLUMN future_source TEXT REFERENCES catalog_sources(provider)"),
  );
  await expect(inventorySyntheticDependencies(bundle)).rejects.toThrow(
    /Unclassified catalog FK|foreign key mismatch/iu,
  );
});

it("refuses missing FK coverage rather than overlooking an artwork dependency", async () => {
  const { bundle } = await setup();
  await alterUserAndReseal(bundle, (user) =>
    user.exec(`
    ALTER TABLE deck_presentations RENAME TO old_presentations;
    CREATE TABLE deck_presentations(deck_id TEXT PRIMARY KEY, artwork_printing_id TEXT, artwork_face_index INTEGER);
    INSERT INTO deck_presentations SELECT * FROM old_presentations;
    DROP TABLE old_presentations;
  `),
  );
  await expect(inventorySyntheticDependencies(bundle)).rejects.toThrow(
    "Changed catalog FK coverage in deck_presentations",
  );
});

it("refuses invalid exact identities even if a changed synthetic component has been rehashed", async () => {
  const { bundle } = await setup();
  await alterUserAndReseal(bundle, (user) => {
    user.pragma("foreign_keys=OFF");
    user.exec("UPDATE deck_presentations SET artwork_face_index=19");
  });
  await expect(inventorySyntheticDependencies(bundle)).rejects.toThrow(/foreign.key/iu);
});

it("refuses component tampering and unsupported manifests before producing an inventory", async () => {
  const { bundle, manifest } = await setup();
  const manifestPath = join(bundle, splitBundleManifestName);
  await writeFile(manifestPath, JSON.stringify({ ...manifest, format: "unsupported" }));
  await expect(inventorySyntheticDependencies(bundle)).rejects.toThrow(/format/iu);
  await writeFile(manifestPath, JSON.stringify(manifest));
  await writeFile(join(bundle, ...manifest.user.path.split("/")), "invalid component");
  await expect(inventorySyntheticDependencies(bundle)).rejects.toThrow(/size mismatch/iu);
});
