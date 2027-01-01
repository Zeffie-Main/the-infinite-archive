import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, writeFile, readdir, chmod, rm, copyFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { openDatabase } from "../src/database.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { createGuardedCatalogReadView } from "../src/catalog-read-view.js";
import { captureCatalogReferenceSnapshot } from "../src/catalog-reference-snapshot.js";
import { productionInventoryMetadata } from "../src/catalog-production-activation.js";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  buildProductionCandidate,
  createProductionCandidateCache,
  type ProductionCandidateOptions,
} from "./catalog-production-candidate.js";
import { inspectProductionCandidate } from "./catalog-production-candidate-schema.js";
import { createProductionMappingResolver, type ProductionMappingComponent } from "./catalog-production-mapping.js";
import { unsealOwnedWindowsDirectory, unsealOwnedWindowsFile } from "./catalog-conversion-safety.js";

assert.equal(process.argv.length, 2, "Authored offline fixtures only");
const parent = fileURLToPath(new URL("../../../.local/production-mapping-tests/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
const cases: string[] = [],
  caches: { close(): void }[] = [],
  leases: { release(): void }[] = [];
try {
  const fixture = await createMigrationFixture(root),
    original = openDatabase(fixture),
    backup = join(root, "verified.sqlite");
  try {
    await createVerifiedBackup(original, backup);
  } finally {
    original.close();
  }
  const converted = join(root, "converted"),
    destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: backup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({
    conversionDirectory: converted,
    destinationDirectory: destination,
  });
  const legacyReceipt = {...initial.legacy,identity:{...initial.legacy.identity,path:join(destination,...initial.legacy.identity.path.split("/"))}};
  const legacyCache = createLegacyCatalogCache(legacyReceipt);
  caches.push(legacyCache);
  const legacyLease = await legacyCache.acquire(legacyReceipt.identity);
  leases.push(legacyLease);
  const legacy: ProductionMappingComponent = {
    kind: "legacy",
    generationId: "legacy-baseline",
    receipt: legacyReceipt,
    lease: legacyLease,
  };
  const records = (
    await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8")
  )
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const printing = "20000000-0000-4000-8000-000000000001",
    removed = "20000000-0000-4000-8000-000000000002",
    oracle = "10000000-0000-4000-8000-000000000001";
  async function candidate(id: string, rows: Record<string, unknown>[]) {
    const archive = join(root, `${id}.gz`),
      bytes = gzipSync(rows.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await writeFile(archive, bytes, { flag: "wx" });
    const options: ProductionCandidateOptions = {
      kind: "authored-offline-archive",
      directory: join(root, id),
      generationId: id,
      compressedFilePath: archive,
      compressedSha256: await sha256File(archive),
      batchSize: 2,
      retrievedAt: "2026-10-01T00:00:00.000Z",
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000001",
        type: "all_cards",
        name: "Authored production mapping",
        updated_at: "2026-10-01T00:00:00.000Z",
        compressed_size: bytes.length,
        jsonl_download_uri: "https://data.scryfall.io/never-requested-mapping.gz",
      },
    };
    const built = await buildProductionCandidate(options),
      cache = createProductionCandidateCache(built.manifest);
    caches.push(cache);
    const lease = await cache.acquire(built.identity);
    leases.push(lease);
    return { kind: "candidate" as const, generationId: id, manifest: built.manifest, lease };
  }
  const current = await candidate(
    "current",
    records.filter((row) => row.id !== removed),
  );
  const input = {
    components: [current, legacy],
    currentGenerationId: "current",
    historicalFallbackOrder: ["legacy-baseline"],
  };
  const resolver = createProductionMappingResolver(input);
  try {
    const proofs = resolver.resolve([
      { family: "printing-oracle", key: [printing, oracle] },
      { family: "printing", key: [removed] },
      { family: "finish", key: [printing, "foil"] },
      { family: "image", key: [printing, 1] },
      { family: "source", key: ["legacy-source"] },
    ]);
    assert.deepEqual(
      proofs.map((proof) => [proof.generationId, proof.reason]),
      [
        ["current", "current"],
        ["legacy-baseline", "historical"],
        ["current", "current"],
        ["legacy-baseline", "original-art"],
        ["legacy-baseline", "original-source"],
      ],
    );
    assert.equal(proofs[3]!.sourceSnapshotId, "legacy-source");
    cases.push("current-first/historical fallback/original art and profile-source pins");
    const user = new Database(join(destination, "user.sqlite"), { readonly: true }),
      inventory = user.transaction(() => captureCatalogReferenceSnapshot(user, productionInventoryMetadata))();
    try {
      inventory.map(resolver.resolve, false);
      assert(inventory.requirementsCount > 0);
    } finally {
      inventory.close();
      user.close();
    }
    cases.push("streamed complete original user reference closure");
    assert.deepEqual(resolver.resolve([]), []);
    for (const key of [
      { family: "printing" as const, key: ["missing"] },
      { family: "image" as const, key: [printing, -2] },
      { family: "printing-oracle" as const, key: [printing, oracle, "extra"] },
    ])
      assert.throws(() => resolver.resolve([key]));
    cases.push("empty/absent/malformed requirements");
    input.components.reverse();
    input.historicalFallbackOrder.length = 0;
    assert.equal(resolver.resolve([{ family: "printing", key: [printing] }])[0]!.generationId, "current");
    cases.push("caller array mutation cannot change captured precedence");
  } finally {
    resolver.close();
  }
  assert.throws(() => resolver.resolve([]), /closed/u);
  resolver.close();
  cases.push("closed resolver refuses/idempotent close");
  const pinned = createProductionMappingResolver({
    components: [current, legacy],
    currentGenerationId: "current",
    historicalFallbackOrder: ["legacy-baseline"],
    referencePins: [
      { family: "image", key: [printing, 1], generationId: "current" },
      { family: "source", key: [current.manifest.source.snapshotId], generationId: "current" },
    ],
  });
  try {
    assert(
      pinned
        .resolve([
          { family: "image", key: [printing, 1] },
          { family: "source", key: [current.manifest.source.snapshotId] },
        ])
        .every((proof) => proof.generationId === "current"),
    );
  } finally {
    pinned.close();
  }
  cases.push("explicit new artwork/source pins");
  const valid = {
    components: [current, legacy],
    currentGenerationId: "current",
    historicalFallbackOrder: ["legacy-baseline"],
  };
  for (const changed of [
    { ...valid, historicalFallbackOrder: [] },
    { ...valid, historicalFallbackOrder: ["legacy-baseline", "legacy-baseline"] },
    { ...valid, currentGenerationId: "missing" },
    { ...valid, components: [current, current, legacy] },
    { ...valid, components: [{ ...current, lease: { ...current.lease } } as ProductionMappingComponent, legacy] },
    { ...valid, referencePins: [{ family: "image" as const, key: [printing, -2], generationId: "current" }] },
  ])
    assert.throws(() => createProductionMappingResolver(changed));
  cases.push("incomplete/duplicate closure/unknown current/forged lease/malformed pin refusal");
  const unknownRows = structuredClone(records);
  delete unknownRows[0]!.oracle_id;
  const unknown = await candidate("unknown", unknownRows),
    unknownResolver = createProductionMappingResolver({
      components: [unknown, legacy],
      currentGenerationId: "unknown",
      historicalFallbackOrder: ["legacy-baseline"],
    });
  try {
    assert.throws(
      () => unknownResolver.resolve([{ family: "printing-oracle", key: [printing, oracle] }]),
      /cannot satisfy/u,
    );
  } finally {
    unknownResolver.close();
  }
  cases.push("unknown current Oracle cannot satisfy known pair via historical fallback");
  const conflictRows = structuredClone(records);
  conflictRows[0]!.oracle_id = "10000000-0000-4000-8000-000000000099";
  const conflict = await candidate("conflict", conflictRows);
  assert.throws(
    () =>
      createProductionMappingResolver({
        components: [conflict, legacy],
        currentGenerationId: "conflict",
        historicalFallbackOrder: ["legacy-baseline"],
      }),
    /Conflicting.*identity/u,
  );
  cases.push("global printing identity conflict without requirement enumeration");
  // Independently inspected authored coherent component: same source ID, differing provenance.
  const altered = join(root, "source-conflict.sqlite");
  await copyFile(current.lease.identity.path, altered);
  await chmod(altered, 0o600);
  const db = openDatabase(altered),
    manifest = structuredClone(current.manifest);
  manifest.generationId = "source-conflict";
  manifest.source.retrievedAt = "2026-10-02T00:00:00.000Z";
  try {
    db.sqlite.prepare("UPDATE source_snapshots SET retrieved_at=?").run(manifest.source.retrievedAt);
    manifest.inspection = inspectProductionCandidate(
      db,
      manifest.inspection.records,
      manifest.source.snapshotId,
      false,
    );
  } finally {
    db.close();
  }
  manifest.sha256 = await sha256File(altered);
  manifest.sizeBytes = (await stat(altered)).size;
  const conflictCache = createProductionCandidateCache(manifest);
  caches.push(conflictCache);
  const conflictLease = await conflictCache.acquire({
    ...current.lease.identity,
    path: altered,
    sha256: manifest.sha256,
    sizeBytes: manifest.sizeBytes,
    sourceManifestSha256: catalogEvidenceSha256(manifest.source),
  });
  leases.push(conflictLease);
  const sourceConflict = {
    kind: "candidate" as const,
    generationId: "source-conflict",
    manifest,
    lease: conflictLease,
  };
  assert.throws(
    () =>
      createProductionMappingResolver({
        components: [current, sourceConflict, legacy],
        currentGenerationId: "current",
        historicalFallbackOrder: ["source-conflict", "legacy-baseline"],
      }),
    /Conflicting production source provenance/u,
  );
  cases.push("global source provenance conflict excluding projected status");
  const user = new Database(join(destination, "user.sqlite"), { readonly: true });
  const view = createGuardedCatalogReadView<object>(
    user,
    [
      {
        generationId: "current",
        path: current.lease.identity.path,
        lease: current.lease,
        sourceSnapshotIds: [current.manifest.source.snapshotId],
      },
      {
        generationId: "legacy-baseline",
        path: legacyLease.identity.path,
        lease: legacyLease,
        sourceSnapshotIds: initial.legacy.sourceSnapshotIds,
      },
    ],
    current.manifest.source.snapshotId,
    [{ generationId: "legacy-baseline", printingId: printing, faceIndex: 1 }],
  );
  try {
    assert.equal(view.sqlite.prepare("SELECT count(*) FROM source_snapshots WHERE status='active'").pluck().get(), 1);
    assert.equal(
      view.sqlite
        .prepare("SELECT source_snapshot_id FROM original_art_images WHERE printing_id=? AND face_index=1")
        .pluck()
        .get(printing),
      "legacy-source",
    );
    assert.equal(
      view.sqlite.prepare("SELECT count(DISTINCT generation_id) FROM retained_price_origins").pluck().get(),
      2,
    );
  } finally {
    view.close();
  }
  cases.push("guarded projection/one active source/original art/all retained prices");
  const released = createProductionMappingResolver(valid);
  current.lease.release();
  try {
    assert.throws(() => released.resolve([]), /released/u);
  } finally {
    released.close();
  }
  cases.push("released native proof blocks resolver reuse");
  console.log(JSON.stringify({ cases, privateInputUsed: false, activationAuthority: false }));
} finally {
  for (const lease of leases) lease.release();
  for (const cache of caches) cache.close();
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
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
}
