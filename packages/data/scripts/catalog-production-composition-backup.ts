// Destination-only production composition backup. No application selector or component reclamation.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { chmod, constants, copyFile, lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { performance } from "node:perf_hooks";
import Database from "better-sqlite3";
import { z } from "zod";
import { inspectPriceHistory, sha256File } from "../src/backup.js";
import { catalogUserRowTablesFor } from "../src/catalog-dependency-inventory.js";
import type { CatalogDependencyProof } from "../src/catalog-dependency-resolver.js";
import { catalogEvidenceSha256 } from "../src/catalog-evidence-hash.js";
import { type CatalogFileGuard, openCatalogFileGuard } from "../src/catalog-file-guard.js";
import {
  assertLegacyCatalogLease,
  catalogSequencesSha256,
  catalogTableDigest,
  createLegacyCatalogCache,
  type LegacyCatalogReceipt,
  legacyCatalogRegistrationReceipt,
} from "../src/catalog-legacy-component.js";
import {
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCommanderFactsExtension,
  productionCompositionExtension,
  productionCompositionExtensionFor,
  productionCompositionInventoryMetadataFor,
  productionCompositionReferences,
  productionEvidenceRetired,
  productionRegisteredDecksFactsWishlistExtension,
  provenRetiredSources,
  readComponentSetAsides,
  readProductionActivationSnapshot,
  readProductionComposition,
  readProductionDependencyEvidence,
  readRetiredComponentIds,
  switchProductionActivation,
  upgradeProductionEvidenceStorage,
} from "../src/catalog-production-activation.js";
import {
  assertProductionCandidateLease,
  createProductionCandidateCache,
  productionCandidateIdentity,
  productionCandidateManifestSchema,
} from "../src/catalog-production-candidate.js";
import { createProductionMappingResolver, type ProductionMappingComponent } from "../src/catalog-production-mapping.js";
import {
  carriedEmptyRestorePins,
  readProductionReferencePins,
  registerProductionReferenceOrigin,
  validateProductionReferenceOrigins,
} from "../src/catalog-production-reference-origins.js";
import {
  type CatalogReferenceControlIdentity,
  catalogRegistryTables,
  catalogSchemaSha256,
  catalogUserTables,
  convertedUserMetadataTables,
  enableRulesProfileFormats,
  hasCommanderProfileActivationStorage,
  hasOpenDeckFormats,
  installCatalogReferenceControl,
  productionStoreFormat,
  readCatalogReferenceToken,
  validateCatalogReferenceControl,
} from "../src/catalog-reference-control.js";
import { captureCatalogReferenceSnapshot } from "../src/catalog-reference-snapshot.js";
import { immutableCatalogUri, openImmutableCatalog } from "../src/catalog-verified-files.js";
import {
  commanderFactsTables,
  independentCommanderFactsSnapshot,
  installCommanderFactsSchema,
  readIndependentCommanderFacts,
} from "../src/commander-facts-store.js";
import { upgradeCommanderProfileActivationSchema } from "../src/commander-profile-activation-upgrade.js";
import {
  getActiveCommanderRulesProfile,
  type InstalledCommanderRulesProfile,
} from "../src/commander-rules-profile-store.js";
import type { ConversionCapacityDetails } from "../src/conversion-capacity.js";
import type { DatabaseConnection } from "../src/database.js";
import { openDatabase } from "../src/database.js";
import { upgradeDeckFormatSchema } from "../src/deck-format-upgrade.js";
import { ensureImportBatchHashIndex, importBatchHashIndexKind } from "../src/import-batch-index.js";
import { upgradeDeckEntryCategorySchema } from "../src/deck-entry-category-upgrade.js";
import { hasDeckVersionChecksTable } from "../src/deck-version-checks-schema.js";
import { upgradeDeckVersionChecksSchema } from "../src/deck-version-checks-upgrade.js";
import { hasTradesTable } from "../src/trades-schema.js";
import { upgradeTradesSchema } from "../src/trades-upgrade.js";
import { upgradeDeckVersionTokensSchema } from "../src/deck-version-tokens-upgrade.js";
import { upgradeInventoryLotProxySchema } from "../src/inventory-lot-proxy-upgrade.js";
import { hasMergedProxyState } from "../src/lot-proxy-status.js";
import { migrateSchema15Fixture } from "../src/migrations.js";
import { PRICE_HISTORY_FILENAME } from "../src/price-history.js";
import { upgradeBinderPresentationSchema } from "../src/named-collection-presentation-upgrade.js";
import { upgradeNamedCollectionsSchema } from "../src/named-collection-upgrade.js";
import { hasWishlistFacet } from "../src/wishlist-schema.js";
import { upgradeWishlistSchema } from "../src/wishlist-upgrade.js";
import {
  absent,
  capacityForConversion,
  flush,
  guardWindowsDirectory,
  localConversionPath,
  plainPath,
  probeConversionCapacity,
  sealWindowsOwnedOutputFile,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";
import { managedSharedComponentsDirectory } from "./catalog-managed-backup.js";
import { userTables as convertedUserTables } from "./catalog-migration-audit.js";
import { splitSchemaPrimitives as ddl } from "./catalog-migration-split-converter.js";

const format = "mtg-tool-catalog-composition-backup-v1",
  manifestFile = "backup.json";
/** Measurement-only hook. Absent in production; when present it must never change behaviour. */
export type ProductionBackupTiming = (stage: string, milliseconds: number) => void;
function timedSync<T>(timing: ProductionBackupTiming | undefined, stage: string, work: () => T): T {
  if (!timing) return work();
  const started = performance.now();
  try {
    return work();
  } finally {
    try { timing(stage, performance.now() - started); } catch { /* a measurement callback must never change the result */ }
  }
}
async function timedAsync<T>(
  timing: ProductionBackupTiming | undefined,
  stage: string,
  work: () => Promise<T>,
): Promise<T> {
  if (!timing) return work();
  const started = performance.now();
  try {
    return await work();
  } finally {
    try { timing(stage, performance.now() - started); } catch { /* a measurement callback must never change the result */ }
  }
}
interface Authority {
  controls: CatalogReferenceControlIdentity;
  legacy: LegacyCatalogReceipt;
}
interface Registration {
  generation_id: string;
  receipt_json: string;
  receipt_sha256: string;
}
const candidateRegistration = z.strictObject({
  format: z.literal("mtg-tool-production-candidate-registration-v1"),
  path: z.string(),
  manifest: productionCandidateManifestSchema,
});
function separate(source: string, destination: string) {
  for (const [parent, child] of [
    [source, destination],
    [destination, source],
  ]) {
    const path = relative(parent!, child!);
    assert(
      path === ".." || path.startsWith(`..${sep}`) || /^[A-Za-z]:/u.test(path),
      "Backup/restore paths cannot overlap",
    );
  }
}
async function closed(path: string) {
  await plainPath(path, "file");
  for (const suffix of ["-wal", "-shm", "-journal"]) await absent(path + suffix);
}
async function closedInfo(path: string) {
  await closed(path);
  return lstat(path, { bigint: true });
}
function legacyAt(authority: Authority, root: string) {
  return {
    ...structuredClone(authority.legacy),
    identity: { ...authority.legacy.identity, path: join(root, "components", "legacy-catalog.sqlite") },
  };
}
/** A managed checkpoint's reference to the immutable component stored once beside it. */
interface SharedCatalogComponent {
  generationId: "legacy-baseline";
  path: string;
  sha256: string;
  sizeBytes: number;
}
function sharedComponentReference(root: string, target: string, sha256: string, sizeBytes: number): SharedCatalogComponent {
  return {
    generationId: "legacy-baseline",
    path: relative(root, target).replaceAll(sep, "/"),
    sha256,
    sizeBytes,
  };
}
/** Resolve and bound the manifest's relative reference; anything but the one shared file is refused. */
function sharedComponentPath(root: string, shared: SharedCatalogComponent | undefined) {
  if (!shared) return undefined;
  assert.equal(shared.generationId, "legacy-baseline", "Unsupported shared catalog component");
  assert.match(shared.sha256, /^[a-f0-9]{64}$/u, "Invalid shared catalog component hash");
  assert(Number.isSafeInteger(shared.sizeBytes) && shared.sizeBytes > 0, "Invalid shared catalog component size");
  assert.equal(
    shared.path,
    `../../${managedSharedComponentsDirectory}/${shared.sha256}.sqlite`,
    "Unsafe shared catalog component path",
  );
  return join(root, ...shared.path.split("/"));
}
function sameLocalPath(left: string, right: string) {
  const normalize = (path: string) => resolve(path).toLowerCase();
  return normalize(left) === normalize(right);
}

function registrations(db: Database.Database): Registration[] {
  return db.prepare("SELECT * FROM catalog_store_components ORDER BY generation_id").all() as Registration[];
}
function memberPath(row: Registration, authority: Authority): string {
  const body: unknown = JSON.parse(row.receipt_json);
  assert.equal(catalogEvidenceSha256(body), row.receipt_sha256, "Component receipt hash changed");
  if (row.generation_id === "legacy-baseline") {
    assert.deepEqual(body, legacyCatalogRegistrationReceipt(authority.legacy), "Legacy component authority changed");
    return "components/legacy-catalog.sqlite";
  }
  const receipt = candidateRegistration.parse(body);
  assert.equal(JSON.stringify(receipt), row.receipt_json, "Noncanonical component receipt");
  assert.equal(receipt.manifest.generationId, row.generation_id, "Candidate identity changed");
  assert.equal(receipt.path, `components/${row.generation_id}/catalog.sqlite`, "Unsafe component path");
  return receipt.path;
}
/** The registered candidate manifest for exactly one generation, for a single-component probe. */
export function readRegisteredCandidateManifest(db: Database.Database, generationId: string) {
  const row = db
    .prepare("SELECT receipt_json FROM catalog_store_components WHERE generation_id=?")
    .get(generationId) as { receipt_json: string } | undefined;
  assert(row, "Missing registered component");
  const receipt = candidateRegistration.parse(JSON.parse(row.receipt_json));
  assert.equal(receipt.manifest.generationId, generationId, "Candidate identity changed");
  return receipt.manifest;
}
/** Registered versions with no usable file: set aside as corrupt, or retired by a later update. */
function departedIds(db: Database.Database): Set<string> {
  return new Set([...readComponentSetAsides(db).map((record) => record.generationId), ...readRetiredComponentIds(db)]);
}
/** One composition holds at most ten versions; unfinished updates can leave more registered until the next one. */
const maximumCompositionComponents = 10;
const maximumLiveComponents = 32;
async function acquireClosure(
  root: string, rows: Registration[], authority: Authority,
  retained?: { components: readonly ProductionMappingComponent[]; assertHeld(): void },
  skip?: ReadonlySet<string>,
  sharedLegacyPath?: string,
  verifiedKeys?: ReadonlySet<string>,
) {
  // The caller fully checked these exact files and still guards them, so only the deep half is skipped.
  // Nothing here reads or writes the on-disk stamps, and no background check starts.
  const reuse = verifiedKeys && {
    stamps: { consume: (key: string) => verifiedKeys.has(key), save: () => {} },
    deferBackground: true,
  };
  const components: ProductionMappingComponent[] = [],
    owned: ProductionMappingComponent[] = [],
    caches: { close(): void }[] = [];
  const close = () => {
    for (const component of owned) component.lease.release();
    for (const cache of caches) cache.close();
  };
  try {
    assert(
      rows.filter((row) => !skip?.has(row.generation_id)).length <= maximumLiveComponents,
      "Unsupported production component count",
    );
    retained?.assertHeld();
    const legacy = sharedLegacyPath
      ? {
          ...legacyAt(authority, root),
          identity: { ...authority.legacy.identity, path: localConversionPath(sharedLegacyPath) },
        }
      : legacyAt(authority, root);
    const retainedLegacy = retained?.components.find((component) => component.generationId === "legacy-baseline");
    if (retainedLegacy) {
      assert.equal(retainedLegacy.kind, "legacy");
      assertLegacyCatalogLease(retainedLegacy.lease, legacy);
      components.push(retainedLegacy);
    } else {
      const cache = createLegacyCatalogCache(legacy, reuse);
      caches.push(cache);
      const component: ProductionMappingComponent = {
        kind: "legacy", generationId: "legacy-baseline", receipt: legacy,
        lease: await cache.acquire(legacy.identity),
      };
      components.push(component);
      owned.push(component);
    }
    for (const row of rows) {
      if (skip?.has(row.generation_id)) {
        assert.notEqual(row.generation_id, "legacy-baseline", "The legacy baseline can never leave the store");
        continue;
      }
      const path = memberPath(row, authority);
      if (row.generation_id === "legacy-baseline") continue;
      const { manifest } = candidateRegistration.parse(JSON.parse(row.receipt_json));
      const identity = productionCandidateIdentity(dirname(join(root, path)), manifest);
      const retainedCandidate = retained?.components.find((component) => component.generationId === row.generation_id);
      if (retainedCandidate) {
        assert.equal(retainedCandidate.kind, "candidate");
        assert.deepEqual(retainedCandidate.lease.identity, identity, "Retained proof covers another component path");
        assertProductionCandidateLease(retainedCandidate.lease, manifest);
        components.push(retainedCandidate);
        continue;
      }
      const candidateCache = createProductionCandidateCache(manifest, reuse);
      caches.push(candidateCache);
      const component: ProductionMappingComponent = {
        kind: "candidate",
        generationId: row.generation_id,
        manifest,
        lease: await candidateCache.acquire(identity),
      };
      components.push(component);
      owned.push(component);
    }
    return {
      components,
      close,
      assertHeld() {
        for (const component of components) component.lease.assertHeld();
      },
    };
  } catch (error) {
    close();
    throw error;
  }
}
type Closure = Awaited<ReturnType<typeof acquireClosure>>;
/** Controls are validated before a coherent snapshot captures the complete registered closure. */
export async function acquireRegisteredProductionClosure(
  db: Database.Database,
  userPath: string,
  authority: Authority,
) {
  return (await captureRegisteredProductionClosure(db, userPath, authority, () => undefined)).closure;
}
export async function captureRegisteredProductionClosure<T>(
  db: Database.Database, userPath: string, authority: Authority, capture: () => T,
  verifiedKeys?: ReadonlySet<string>,
) {
  assert(!db.inTransaction, "Production closure capture requires its own user snapshot");
  validateCatalogReferenceControl(db, authority.controls, productionCompositionExtensionFor(db));
  let closure: Closure | undefined;
  db.exec("BEGIN");
  try {
    const captured = capture();
    assert(!(captured && typeof captured === "object" && "then" in captured), "Snapshot capture must be synchronous");
    closure = await acquireClosure(
      dirname(localConversionPath(userPath)),
      registrations(db),
      authority,
      undefined,
      departedIds(db),
      undefined,
      verifiedKeys,
    );
    db.exec("COMMIT");
    return { captured, closure };
  } catch (error) {
    closure?.close();
    if (db.inTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
function inspectUser(
  db: Database.Database,
  authority: Authority,
  closure: Closure,
  quick = false,
  timing?: ProductionBackupTiming,
) {
  const { snapshot, rows } = timedSync(timing, "inspect/quick check", () => {
    validateCatalogReferenceControl(db, authority.controls, productionCompositionExtensionFor(db));
    const snapshot = readProductionActivationSnapshot(db),
      rows = registrations(db);
    const departed = departedIds(db);
    for (const row of rows) {
      memberPath(row, authority);
      if (departed.has(row.generation_id)) continue;
      assert(
        closure.components.some((component) => component.generationId === row.generation_id),
        "Backup lacks registered component",
      );
    }
    return { snapshot, rows };
  });
  const setAsideRecords = readComponentSetAsides(db);
  const setAside = new Set(setAsideRecords.map((record) => record.generationId));
  const retired = readRetiredComponentIds(db);
  const sourceMismatch = "Backup original source provenance changed";
  const failedSets = new Set(setAsideRecords.map((record) => record.failedSetId));
  const check = quick ? "quick_check" : "integrity_check";
  timedSync(timing, quick ? "inspect/quick check" : "integrity_check+foreign_key_check", () => {
    assert.deepEqual(db.pragma(check), [{ [check]: "ok" }]);
    assert.deepEqual(db.pragma("foreign_key_check"), []);
  });
  const select = (setId: string) => {
    const composition = readProductionComposition(db, setId);
    assert(
      composition.members.every((member) => !setAside.has(member.generationId)),
      "Backup composition includes a set-aside component",
    );
    const components = composition.members.map((member) => {
      const component = closure.components.find((value) => value.generationId === member.generationId);
      assert(component, "Backup set lacks guarded component");
      return component;
    });
    return { composition, components };
  };
  timedSync(timing, "dependency-mapping pass", () => {
  for (const set of db.prepare("SELECT * FROM catalog_dependency_sets ORDER BY set_id").iterate() as Iterable<{
    set_id: string;
    generation_id: string;
    source_snapshot_id: string;
    mappings_count: number;
    mappings_sha256: string;
  }>) {
    if (productionEvidenceRetired(db, set.set_id)) continue;
    // A never-served set-aside set keeps its row and record, but its dependency proof is not re-resolved.
    if (failedSets.has(set.set_id)) continue;
    const stored = readProductionComposition(db, set.set_id);
    assert.equal(stored.currentGenerationId, set.generation_id);
    // A past set that names a retired version has no file to resolve in, so only its stored proof is checked.
    const resolvable = stored.members.every((member) => !retired.has(member.generationId));
    const { composition, components } = resolvable ? select(set.set_id) : { composition: stored, components: [] };
    const current = components.find((component) => component.generationId === set.generation_id);
    if (!current) assert(!resolvable, "Backup set lacks its current component");
    else if (current.kind === "candidate") assert.equal(current.manifest.source.snapshotId, set.source_snapshot_id);
    else {
      const catalog = openImmutableCatalog(current.lease);
      try {
        assert(
          catalog.sqlite
            .prepare("SELECT 1 FROM legacy_catalog_heads WHERE source_snapshot_id=?")
            .get(set.source_snapshot_id),
          "Backup set lost its original legacy source head",
        );
      } finally {
        catalog.close();
      }
    }
    // A set that failed may name sources of versions that only its own record retires.
    const gone = new Set([...retired, ...(stored.retirement?.components ?? []).map((entry) => entry.generationId)]);
    const resolver = resolvable
      ? createProductionMappingResolver({
          ...composition,
          components,
          retiredSources: provenRetiredSources(db, stored.referencePins, gone, sourceMismatch),
        })
      : undefined;
    try {
      const digest = createHash("sha256").update("[");
      let count = 0;
      type SavedProof = {
        family: CatalogDependencyProof["family"];
        key_json: string;
        evidence_json: string;
      };
      const verifyBatch = (rows: SavedProof[]) => {
        const expected = resolver?.resolve(
          rows.map((row) => ({
            family: row.family,
            key: JSON.parse(row.key_json) as (string | number)[],
          })),
        );
        if (expected)
          assert.equal(expected.length, rows.length, "Backup resolver did not prove every saved dependency");
        for (const [index, row] of rows.entries()) {
          const actual = JSON.parse(row.evidence_json) as CatalogDependencyProof;
          if (expected) assert.deepEqual(actual, expected[index], "Backup saved dependency evidence changed");
          if (count++) digest.update(",");
          digest.update(JSON.stringify(actual));
        }
      };
      let batch: SavedProof[] = [];
      for (const row of readProductionDependencyEvidence(db, set.set_id) as Iterable<SavedProof>) {
        batch.push(row);
        if (batch.length === 256) {
          verifyBatch(batch);
          batch = [];
        }
      }
      if (batch.length) verifyBatch(batch);
      digest.update("]");
      assert.equal(count, set.mappings_count);
      assert.equal(digest.digest("hex"), set.mappings_sha256);
    } finally {
      resolver?.close();
    }
  }
  });
  // A blocked store whose active set owns a record is inspected against the recorded previous composition.
  const blockedRecord =
    snapshot.head.state === "blocked" && snapshot.head.activeSetId
      ? setAsideRecords.find((record) => record.failedSetId === snapshot.head.activeSetId)
      : undefined;
  const selectedSetId = blockedRecord ? blockedRecord.previousSetId : snapshot.head.activeSetId;
  const selected = selectedSetId
    ? select(selectedSetId)
    : {
        composition: {
          currentGenerationId: "legacy-baseline",
          historicalFallbackOrder: [] as string[],
          referencePins: [],
        },
        components: [closure.components.find((component) => component.kind === "legacy")!],
      };
  const references = productionCompositionReferences(db, selected.composition, sourceMismatch);
  const resolver = createProductionMappingResolver({
    ...selected.composition,
    components: selected.components,
    ...references,
  });
  const inventory = timedSync(timing, "dependency-mapping pass", () =>
    captureCatalogReferenceSnapshot(db, productionCompositionInventoryMetadataFor(db)),
  );
  try {
    timedSync(timing, "dependency-mapping pass", () => {
      inventory.map((keys) => resolver.resolve(keys), false);
      for (const source of db.prepare("SELECT * FROM catalog_sources ORDER BY source_snapshot_id").iterate() as Iterable<
        Record<string, unknown>
      >) {
        if (references.retiredSources.has(String(source.source_snapshot_id))) continue;
        const proof = resolver.resolve([{ family: "source", key: [String(source.source_snapshot_id)] }])[0]!;
        const catalog = openImmutableCatalog(
          closure.components.find((component) => component.generationId === proof.generationId)!.lease,
        );
        try {
          assert.deepEqual(
            catalog.sqlite
              .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,
        provider_updated_state,provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots WHERE id=?`)
              .get(source.source_snapshot_id),
            source,
            sourceMismatch,
          );
        } finally {
          catalog.close();
        }
      }
    });
    closure.assertHeld();
    const rowsDigest = timedSync(timing, "table digests", () =>
      [
        ...catalogUserRowTablesFor(db), ...catalogRegistryTables, ...productionCompositionInventoryMetadataFor(db),
        ...(hasCommanderProfileActivationStorage(db) ? ["commander_profile_activations"] : []),
      ].map((table) =>
        catalogTableDigest(db, table),
      ),
    );
    const sequencesSha256 = timedSync(timing, "table digests", () => catalogSequencesSha256(db));
    return {
      snapshot,
      inventorySha256: inventory.inventorySha256,
      mappingsSha256: inventory.mappingsSha256,
      requirements: inventory.requirementsCount,
      registrations: rows,
      rows: rowsDigest,
      sequencesSha256,
    };
  } finally {
    inventory.close();
    resolver.close();
  }
}
type UserReport = ReturnType<typeof inspectUser>;
interface BackupManifest {
  format: typeof format;
  controls: CatalogReferenceControlIdentity;
  legacy: LegacyCatalogReceipt;
  userFile: "user.sqlite";
  userSha256: string;
  userSizeBytes: number;
  user: UserReport;
  /** Present only for a managed checkpoint; portable backups always carry the full copy. */
  sharedComponent?: SharedCatalogComponent;
  priceHistory?: { sha256: string; sizeBytes: number; captureDays: number };
}
export function openClosedUser(path: string, guard: CatalogFileGuard) {
  guard.assertHeld();
  const db = new Database(immutableCatalogUri(path), { readonly: true, fileMustExist: true });
  try {
    assert.equal(
      (db.pragma("database_list") as { name: string; file: string }[])
        .find((row) => row.name === "main")
        ?.file.toLowerCase(),
      path.toLowerCase(),
      "Immutable URI support required",
    );
    db.pragma("mmap_size = 1073741824");
    // Speed-only setting: a build without mmap must not block verification (same checks run either way).
    if (Number(db.pragma("mmap_size", { simple: true })) === 0) console.warn("SQLite memory map unavailable; verifying without it.");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}
async function publish(root: string, manifest: BackupManifest) {
  const pending = join(root, manifestFile + ".pending");
  await writeFile(pending, JSON.stringify(manifest, null, 2) + "\n", { flag: "wx" });
  await flush(pending);
  await rename(pending, join(root, manifestFile));
}
/**
 * Store an immutable component once by content hash. A temporary file is flushed
 * and renamed into place before any manifest can reference it. An existing copy is
 * reused only when its size and hash both match; a same-size damaged copy is
 * unsealed and replaced through the same pending copy path, so a later checkpoint
 * repairs it instead of failing verification forever.
 */
async function storeSharedComponent(
  sourcePath: string,
  directory: string,
  sha256: string,
  sizeBytes: number,
) {
  const target = join(directory, `${sha256}.sqlite`);
  await mkdir(directory, { recursive: true });
  let present: Awaited<ReturnType<typeof plainPath>> | undefined;
  try {
    present = await plainPath(target, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  if (present) {
    assert.equal(present.size, sizeBytes, "Shared catalog component size changed");
    if ((await sha256File(target)) === sha256) {
      return { generationId: "legacy-baseline" as const, path: target, sha256, sizeBytes };
    }
    unsealOwnedWindowsFile(target);
  }
  const pending = join(directory, `${sha256}.${randomUUID()}.pending`);
  await copyFile(sourcePath, pending, constants.COPYFILE_EXCL);
  unsealOwnedWindowsFile(pending);
  await chmod(pending, 0o600);
  await flush(pending);
  assert.equal(await sha256File(pending), sha256, "Shared catalog component copy changed");
  try {
    await rename(pending, target);
  } catch (error) {
    if (!present || !["EACCES", "EPERM", "EEXIST"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    // Windows can refuse to replace an existing target even after unsealing it.
    await unlink(target);
    await rename(pending, target);
  }
  await sealWindowsOwnedOutputFile(target);
  return { generationId: "legacy-baseline" as const, path: target, sha256, sizeBytes };
}
async function copyClosure(
  source: Closure,
  root: string,
  authority: Authority,
  timing?: ProductionBackupTiming,
  shared?: { directory: string },
) {
  await mkdir(join(root, "components"));
  let sharedComponent: SharedCatalogComponent | undefined;
  for (const component of source.components) {
    if (component.kind === "legacy" && shared) {
      const identity = component.lease.identity;
      const stored = await timedAsync(timing, "component copy", () =>
        storeSharedComponent(identity.path, shared.directory, identity.sha256, identity.sizeBytes),
      );
      source.assertHeld();
      sharedComponent = sharedComponentReference(root, stored.path, stored.sha256, stored.sizeBytes);
      continue;
    }
    const path =
      component.kind === "legacy"
        ? "components/legacy-catalog.sqlite"
        : `components/${component.generationId}/catalog.sqlite`;
    if (component.kind !== "legacy") await mkdir(dirname(join(root, path)));
    await timedAsync(timing, "component copy", async () => {
      await copyFile(component.lease.identity.path, join(root, path), constants.COPYFILE_EXCL);
      // Windows CopyFile preserves the source's readonly attribute/ACL; adjust only the new owned copy before fsync.
      unsealOwnedWindowsFile(join(root, path));
      await chmod(join(root, path), 0o600);
      await flush(join(root, path));
    });
    source.assertHeld();
    const copiedSha256 = await timedAsync(timing, "hashing", () => sha256File(join(root, path)));
    assert.equal(copiedSha256, component.lease.identity.sha256);
    await timedAsync(timing, "component copy", () => sealWindowsOwnedOutputFile(join(root, path)));
  }
  // All candidate metadata is carried by the exact registered receipt in the copied user snapshot.
  for (const component of source.components.filter((value) => value.kind !== "legacy"))
    await guardWindowsDirectory(join(root, "components", component.generationId));
  await guardWindowsDirectory(join(root, "components"));
  assert(
    authority.legacy.identity.sha256 ===
      source.components.find((component) => component.kind === "legacy")!.lease.identity.sha256,
  );
  return sharedComponent;
}
const quoteName = (value: string) => `"${value.replaceAll('"', '""')}"`;
function insertTableRows(
  target: Database.Database,
  table: string,
  rows: readonly Readonly<Record<string, unknown>>[],
) {
  if (rows.length === 0) return;
  const columns = Object.keys(rows[0]!);
  assert(
    rows.every((row) => JSON.stringify(Object.keys(row).sort()) === JSON.stringify([...columns].sort())),
    `Inconsistent ${table} rows`,
  );
  const insert = target.prepare(
    `INSERT INTO ${quoteName(table)} (${columns.map(quoteName).join(",")}) VALUES (${columns.map(() => "?").join(",")})`,
  );
  for (const row of rows) insert.run(...columns.map((column) => row[column] as string | number | bigint | Buffer | null));
}
/**
 * Repository-owned base converted user schema: the reviewed schema-15 DDL split
 * by the existing conversion primitives. The source store's own tables are never
 * copied.
 */
function createEmptyConvertedUserDatabase(path: string): void {
  assert.deepEqual(
    [...convertedUserTables].sort(),
    [...catalogUserTables].sort(),
    "Converted user table inventory changed",
  );
  const reference = openDatabase(":memory:");
  let target: Database.Database | undefined;
  try {
    migrateSchema15Fixture(reference);
    const objects = ddl.schemaObjects(reference.sqlite);
    target = new Database(path);
    ddl.configureDestination(target);
    target.transaction(() => {
      ddl.createUserRegistries(target!, "conversion_metadata");
      ddl.createClonedTables(target!, objects, catalogUserTables, ddl.transformUserReferences);
      ddl.createClonedTriggers(target!, objects, catalogUserTables);
      ensureImportBatchHashIndex(target!);
      target!.exec(`CREATE TABLE conversion_copy_progress (
        table_name TEXT PRIMARY KEY, copied_rows INTEGER NOT NULL CHECK(copied_rows>=0),
        complete INTEGER NOT NULL CHECK(complete IN (0,1)));
      CREATE TABLE conversion_schema (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1),version INTEGER NOT NULL CHECK(version=1));`);
      // Before the profiles are copied: the schema-15 tables take Commander only.
      enableRulesProfileFormats(target!);
    })();
  } finally {
    target?.close();
    reference.close();
  }
}
/** Every format's active rules profile. The pre-release `commander` head is left out: nothing has read it since. */
function readActiveRulesProfiles(connection: DatabaseConnection): InstalledCommanderRulesProfile[] {
  const formats = connection.sqlite
    .prepare("SELECT format FROM commander_rules_profile_heads WHERE format<>'commander' ORDER BY format")
    .pluck()
    .all() as string[];
  return formats.map((format) => getActiveCommanderRulesProfile(connection, format)!);
}
const emptyRestoreFormat = "mtg-tool-composition-empty-restore-v1";
const emptyRestorePersonalTables = [
  "import_batches",
  "import_rows",
  "inventory_lots",
  "collection_sources",
  "collection_snapshots",
  "collection_source_heads",
  "collection_snapshot_lots",
  "decks",
  "deck_versions",
  "deck_heads",
  "deck_entries",
  "deck_version_checks",
  "trades",
  "deck_presentations",
  "wishlist_items",
] as const;
/**
 * Destination-only empty-user restore from a reviewed composition backup. The
 * catalog closure and, by default, the installed active rules profile plus its
 * facts/source closure are retained; no personal row is copied, and the new
 * store starts with the empty wishlist facet.
 * `withoutRulesProfile` leaves the installed profile and its pinned facts behind
 * (only the active facts are kept) so the bundled profile can be installed again
 * through the app's guarded setup; it never re-pins or edits the source profile.
 */
export async function restoreProductionCompositionBackupAsEmptyUser(options: {
  backupDirectory: string;
  backupManifestSha256: string;
  destinationDirectory: string;
  withoutRulesProfile?: boolean;
  signal?: AbortSignal;
  fault?: (
    point:
      | "after-empty-user"
      | "after-catalog-rows"
      | "after-component-copy"
      | "after-activation"
      | "after-user-close"
      | "before-publication",
  ) => void;
}) {
  const source = localConversionPath(options.backupDirectory),
    root = localConversionPath(options.destinationDirectory);
  separate(source, root);
  await plainPath(dirname(root), "directory");
  await absent(root);
  options.signal?.throwIfAborted();
  assert.match(options.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
  const manifestPath = join(source, manifestFile);
  await plainPath(manifestPath, "file");
  const bytes = await readFile(manifestPath);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    options.backupManifestSha256,
    "Reviewed backup hash changed",
  );
  const published = JSON.parse(bytes.toString("utf8")) as BackupManifest;
  const authority: Authority = { controls: published.controls, legacy: published.legacy };
  const guards: CatalogFileGuard[] = [];
  let sourceDb: Database.Database | undefined, targetDb: Database.Database | undefined;
  let closure: Closure | undefined, copiedClosure: Closure | undefined;
  try {
    guards.push(openCatalogFileGuard(manifestPath));
    const sourceUserGuard = openCatalogFileGuard(join(source, "user.sqlite"));
    guards.push(sourceUserGuard);
    // The reviewed pin is re-checked while the manifest is held, not only before the guard.
    assert.equal(await sha256File(manifestPath), options.backupManifestSha256, "Reviewed backup hash changed");
    // Full verification: every source byte, control, registration and history row.
    const manifest = await verifyProductionCompositionBackup(source, authority);
    assert.equal(manifest.userSha256, published.userSha256, "Reviewed backup manifest changed");
    assert.equal(manifest.userSizeBytes, published.userSizeBytes, "Reviewed backup manifest changed");
    if (manifest.priceHistory) {
      guards.push(openCatalogFileGuard(join(source, PRICE_HISTORY_FILENAME)));
      assert.equal(
        await sha256File(join(source, PRICE_HISTORY_FILENAME)),
        manifest.priceHistory.sha256,
        "Reviewed backup changed",
      );
    }
    sourceDb = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
    const sourceConnection = { sqlite: sourceDb } as unknown as DatabaseConnection;
    const activeSetId = manifest.user.snapshot.head.activeSetId;
    assert(
      manifest.user.snapshot.head.state === "healthy" && activeSetId,
      "Source backup requires a healthy active catalog composition",
    );
    const composition = readProductionComposition(sourceDb, activeSetId);
    const registered = new Map(manifest.user.registrations.map((row) => [row.generation_id, row]));
    const memberIds = new Set(composition.members.map((member) => member.generationId));
    assert(memberIds.has("legacy-baseline"), "Active composition lacks the preserved legacy component");
    for (const id of memberIds) assert(registered.has(id), "Active composition member is not registered");
    const copiedRows = manifest.user.registrations.filter((row) => memberIds.has(row.generation_id));
    // Source provenance reachable through the copied components only.
    const copiedSourceIds = new Set<string>();
    for (const row of copiedRows) {
      if (row.generation_id === "legacy-baseline")
        for (const id of authority.legacy.sourceSnapshotIds) copiedSourceIds.add(id);
      else copiedSourceIds.add(candidateRegistration.parse(JSON.parse(row.receipt_json)).manifest.source.snapshotId);
    }
    const profiles = options.withoutRulesProfile ? [] : readActiveRulesProfiles(sourceConnection);
    assert(
      sourceDb.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='commander_fact_snapshots'").get(),
      "Source backup requires Commander facts storage",
    );
    const activeFactsId = sourceDb
      .prepare("SELECT id FROM commander_fact_snapshots WHERE status='active'")
      .pluck()
      .get() as string | undefined;
    const factIds = new Set<string>();
    if (activeFactsId) factIds.add(activeFactsId);
    for (const installed of profiles) if (installed.factsSourceSnapshotId) factIds.add(installed.factsSourceSnapshotId);
    for (const id of factIds)
      assert.equal(
        independentCommanderFactsSnapshot(sourceConnection, id).state,
        "available",
        `Commander facts snapshot ${id} is incomplete`,
      );
    const catalogSources = (
      sourceDb.prepare("SELECT * FROM catalog_sources ORDER BY source_snapshot_id").all() as Record<string, unknown>[]
    ).filter((row) => copiedSourceIds.has(String(row.source_snapshot_id)));
    const profileRows: Record<string, unknown>[] = [], profileHeads: Record<string, unknown>[] = [];
    for (const installed of profiles) {
      assert(
        copiedSourceIds.has(installed.catalogSourceSnapshotId),
        "Active Commander rules profile catalog source is missing from the copied active composition closure",
      );
      const catalogSource = catalogSources.find(
        (row) => row.source_snapshot_id === installed.catalogSourceSnapshotId,
      );
      assert(catalogSource, "Active Commander rules profile is missing its catalog source provenance");
      const profileRow = sourceDb
        .prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?")
        .get(installed.profile.profileId) as Record<string, unknown> | undefined;
      const profileHead = sourceDb
        .prepare("SELECT * FROM commander_rules_profile_heads WHERE format=?")
        .get(installed.profile.format) as Record<string, unknown> | undefined;
      assert(
        profileRow && profileHead?.profile_id === installed.profile.profileId,
        "Active Commander rules profile head is incomplete",
      );
      profileRows.push(profileRow);
      profileHeads.push(profileHead);
      if (installed.factsSourceSnapshotId) {
        const ids = [
          ...new Set([
            ...installed.bannedCards.map((card) => card.oracleId),
            ...installed.conditionalRestrictions.map((restriction) => restriction.oracleId),
          ]),
        ];
        const facts = readIndependentCommanderFacts(sourceConnection, ids, installed.factsSourceSnapshotId);
        assert.equal(facts.state, "available", "Active Commander rules profile facts closure is incomplete");
        assert.deepEqual(facts.unavailableOracleIds, [], "Active Commander rules profile lost a banned identity");
      }
    }
    closure = await acquireClosure(
      source, copiedRows, authority, undefined, undefined,
      sharedComponentPath(source, manifest.sharedComponent),
    );
    for (const installed of profiles) {
      // The profile's catalog route must resolve inside the copied closure and
      // stay active when the profile is not pinned to independent facts.
      let route: { provider: string; feed: string; status: string } | undefined;
      for (const component of closure.components) {
        const catalog = openImmutableCatalog(component.lease);
        try {
          route ??= catalog.sqlite
            .prepare("SELECT provider,feed,status FROM source_snapshots WHERE id=?")
            .get(installed.catalogSourceSnapshotId) as typeof route;
        } finally {
          catalog.close();
        }
        if (route) break;
      }
      const catalogSource = catalogSources.find(
        (row) => row.source_snapshot_id === installed.catalogSourceSnapshotId,
      )!;
      assert(route, "Active Commander rules profile catalog source is missing from the copied closure");
      assert.equal(route.provider, catalogSource.provider, "Active Commander rules profile source provider changed");
      assert.equal(route.feed, catalogSource.feed, "Active Commander rules profile source feed changed");
      if (!installed.factsSourceSnapshotId)
        assert.equal(
          route.status,
          "active",
          "Active Commander rules profile catalog source is stale and has no pinned facts",
        );
    }
    await capacityForConversion(
      root,
      manifest.userSizeBytes +
        (manifest.priceHistory?.sizeBytes ?? 0) +
        closure.components.reduce((total, component) => total + component.lease.identity.sizeBytes, 0),
    );
    options.signal?.throwIfAborted();
    await mkdir(root);
    const userPath = join(root, "user.sqlite");
    if (manifest.priceHistory) {
      const historyPath = join(root, PRICE_HISTORY_FILENAME);
      await copyFile(join(source, PRICE_HISTORY_FILENAME), historyPath, constants.COPYFILE_EXCL);
      unsealOwnedWindowsFile(historyPath);
      await chmod(historyPath, 0o600);
      await flush(historyPath);
      assert.equal(await sha256File(historyPath), manifest.priceHistory.sha256, "Restored price history changed");
    }
    createEmptyConvertedUserDatabase(userPath);
    await closed(userPath);
    const baseSchemaSha256 = (() => {
      const probe = new Database(immutableCatalogUri(userPath), { readonly: true, fileMustExist: true });
      try {
        return catalogSchemaSha256(probe);
      } finally {
        probe.close();
      }
    })();
    const originUserSha256 = await sha256File(userPath);
    options.fault?.("after-empty-user");
    options.signal?.throwIfAborted();
    // Retained non-personal catalog provenance and any retained rules profile
    // are written before the control so activation sees their closure.
    targetDb = new Database(userPath, { fileMustExist: true });
    try {
      targetDb.pragma("foreign_keys=ON");
      targetDb.transaction(() => {
        insertTableRows(targetDb!, "catalog_sources", catalogSources);
        insertTableRows(targetDb!, "commander_rules_profiles", profileRows);
        insertTableRows(targetDb!, "commander_rules_profile_heads", profileHeads);
      })();
    } finally {
      targetDb.close();
      targetDb = undefined;
    }
    await flush(userPath);
    targetDb = new Database(userPath, { fileMustExist: true });
    targetDb.pragma("foreign_keys=ON");
    const controls = installCatalogReferenceControl(
      targetDb,
      { storeId: randomUUID(), originUserSha256, originSchemaSha256: baseSchemaSha256, initialGate: "blocked" },
      productionRegisteredDecksFactsWishlistExtension,
    );
    const factSnapshots = (
      sourceDb.prepare("SELECT * FROM commander_fact_snapshots ORDER BY id").all() as Record<string, unknown>[]
    ).filter((row) => factIds.has(String(row.id)));
    const factRows = (
      sourceDb.prepare("SELECT * FROM commander_facts ORDER BY source_snapshot_id,oracle_id").all() as Record<
        string,
        unknown
      >[]
    ).filter((row) => factIds.has(String(row.source_snapshot_id)));
    targetDb.transaction(() => {
      insertTableRows(targetDb!, "commander_fact_snapshots", factSnapshots);
      insertTableRows(targetDb!, "commander_facts", factRows);
    })();
    targetDb.close();
    targetDb = undefined;
    await flush(userPath);
    options.fault?.("after-catalog-rows");
    options.signal?.throwIfAborted();
    await copyClosure(
      { ...closure, components: closure.components.filter((component) => memberIds.has(component.generationId)) },
      root,
      authority,
    );
    options.fault?.("after-component-copy");
    options.signal?.throwIfAborted();
    closure.close();
    closure = undefined;
    copiedClosure = await acquireClosure(root, copiedRows, authority);
    for (const component of copiedClosure.components)
      await plainPath(component.lease.identity.path, "file");
    targetDb = new Database(userPath, { fileMustExist: true });
    targetDb.pragma("foreign_keys=ON");
    validateCatalogReferenceControl(targetDb, controls, productionRegisteredDecksFactsWishlistExtension);
    assert.deepEqual(
      readActiveRulesProfiles({ sqlite: targetDb } as unknown as DatabaseConnection),
      profiles,
      "Restored active rules profiles changed",
    );
    // A copied catalog source row resolves only through its pinned component (else the legacy
    // baseline), so carry the source pins whose component and source row are both copied.
    // Sources of retired versions stay behind: only older rules profiles name them, and no update
    // retires the version the active profile names.
    const referencePins = carriedEmptyRestorePins(
      readProductionReferencePins(sourceDb, []),
      memberIds,
      new Set(catalogSources.map((row) => String(row.source_snapshot_id))),
    );
    const activationInput = {
      components: copiedClosure.components,
      currentGenerationId: composition.currentGenerationId,
      historicalFallbackOrder: composition.historicalFallbackOrder,
      referencePins,
      ...(composition.currentGenerationId === "legacy-baseline"
        ? {
            legacySourceSnapshotId: (() => {
              const id = sourceDb
                .prepare("SELECT source_snapshot_id FROM catalog_dependency_sets WHERE set_id=?")
                .pluck()
                .get(activeSetId) as string | undefined;
              assert(id, "Source activation set lost its catalog source");
              return id;
            })(),
          }
        : {}),
    };
    const prepared = prepareProductionCompositionActivation(targetDb, activationInput);
    completeProductionCompositionSmoke(
      targetDb,
      switchProductionActivation(targetDb, prepared),
      activationInput,
    );
    // Persist the carried source pins as immutable origins, as the app's writer does: the next empty
    // restore of this store reads pins only from this table, not from the composition record.
    validateProductionReferenceOrigins(targetDb);
    targetDb.pragma("recursive_triggers=ON");
    targetDb.transaction(() => {
      for (const pin of referencePins) registerProductionReferenceOrigin(targetDb!, pin);
    })();
    assert.deepEqual(readProductionReferencePins(targetDb, []), referencePins, "Carried source pins were not persisted");
    options.fault?.("after-activation");
    options.signal?.throwIfAborted();
    const finalUser = inspectUser(targetDb, { controls, legacy: authority.legacy }, copiedClosure);
    const expectedTables = [
      ...catalogUserTables,
      ...catalogRegistryTables,
      ...convertedUserMetadataTables,
      "catalog_store_metadata",
      "catalog_reference_control",
      "commander_profile_activations",
      ...productionRegisteredDecksFactsWishlistExtension.tables,
    ].sort();
    assert.deepEqual(
      (targetDb.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").pluck().all() as string[]).sort(),
      expectedTables,
      "Empty restore target table inventory changed",
    );
    for (const table of emptyRestorePersonalTables) {
      const digest = finalUser.rows.find((row) => row.table === table);
      assert(digest, `Empty restore lacks ${table}`);
      assert.equal(digest.rows, 0, `Empty restore copied ${table}`);
    }
    for (const table of ["named_collections", "registered_decks"]) {
      const digest = finalUser.rows.find((row) => row.table === table);
      assert(digest, `Empty restore lacks ${table}`);
      assert.equal(digest.rows, 0, `Empty restore copied ${table}`);
    }
    // Same as the other restore/bootstrap paths: the app's reader-lease-then-writer flow needs WAL.
    targetDb.pragma("journal_mode=WAL");
    targetDb.pragma("synchronous=FULL");
    targetDb.close();
    targetDb = undefined;
    await flush(userPath);
    // Publication depends on the same closed-file proof the upgrade path uses:
    // reopen the flushed user read-only and reproduce the pre-close inspection.
    await closed(userPath);
    options.fault?.("after-user-close");
    const restoredGuard = openCatalogFileGuard(userPath);
    guards.push(restoredGuard);
    const verified = openClosedUser(userPath, restoredGuard);
    try {
      assert.deepEqual(
        inspectUser(verified, { controls, legacy: authority.legacy }, copiedClosure),
        finalUser,
        "Closed empty restore changed before publication",
      );
    } finally {
      verified.close();
    }
    const controlFormat = "composition-facts-named-collections-registered-decks-v1" as const;
    const checkpoint = {
      format: controls.format,
      controlFormat,
      stage: "restored-awaiting-application-selection",
      selectable: false,
      controls,
      userFile: "user.sqlite",
      legacy: legacyCatalogRegistrationReceipt(authority.legacy),
      snapshot: finalUser.snapshot,
      provenance: {
        format: emptyRestoreFormat,
        sourceBackupManifestSha256: options.backupManifestSha256,
        ...(options.withoutRulesProfile ? { withoutRulesProfile: true } : {}),
      },
    };
    options.fault?.("before-publication");
    options.signal?.throwIfAborted();
    copiedClosure.assertHeld();
    for (const guard of guards) guard.assertHeld();
    assert.equal(await sha256File(join(source, "user.sqlite")), manifest.userSha256, "Reviewed backup changed");
    if (manifest.priceHistory)
      assert.equal(
        await sha256File(join(source, PRICE_HISTORY_FILENAME)),
        manifest.priceHistory.sha256,
        "Reviewed backup changed",
      );
    assert.equal(await sha256File(manifestPath), options.backupManifestSha256, "Reviewed backup manifest changed");
    const pending = join(root, "restoration.json.pending");
    await writeFile(pending, JSON.stringify(checkpoint, null, 2) + "\n", { flag: "wx" });
    await flush(pending);
    await rename(pending, join(root, "restoration.json"));
    return { ...checkpoint, userPath, receipt: legacyAt(authority, root) };
  } finally {
    closure?.close();
    copiedClosure?.close();
    targetDb?.close();
    sourceDb?.close();
    for (const guard of guards) guard.close();
  }
}
// Canonical receipts contain bounded identity/digest rows, never catalog payload.
const maximumComponentReceiptBytes = 1024 * 1024;

/**
 * Preliminary identity/schema metadata only. This is deliberately not the
 * startup/writer validator: it does not run SQLite integrity/foreign-key checks,
 * extension validation, permissions/gate authorization, or writer binding.
 */
function preliminaryControl(db: Database.Database, identity: CatalogReferenceControlIdentity) {
  assert.equal(identity.format, productionStoreFormat, "Unsupported catalog production store format");
  assert.equal(catalogSchemaSha256(db), identity.schemaSha256, "Production catalog user schema changed");
  const metadata = db
    .prepare("SELECT key,value FROM catalog_store_metadata ORDER BY key LIMIT 5")
    .all() as { key: string; value: string }[];
  assert.equal(metadata.length, 4, "Production catalog metadata row count changed");
  assert.deepEqual(
    Object.fromEntries(metadata.map(({ key, value }) => [key, value])),
    {
      format: productionStoreFormat,
      store_id: identity.storeId,
      origin_user_sha256: identity.originUserSha256,
      user_schema_version: "1",
    },
    "Production catalog metadata changed",
  );
  // The core token reader validates both counters and the gate enum.
  assert.equal(readCatalogReferenceToken(db).storeId, identity.storeId, "Production catalog store identity changed");
}
function preliminaryRegistrations(db: Database.Database) {
  const rows = db.prepare("SELECT * FROM catalog_store_components ORDER BY generation_id").all() as Registration[];
  const uncounted = departedIds(db);
  // An update that never finished may have added its version to a store that already held ten.
  for (const id of db
    .prepare(
      `SELECT generation_id FROM catalog_dependency_sets EXCEPT
        SELECT generation_id FROM catalog_dependency_sets JOIN catalog_activation_jobs USING(set_id)
          WHERE state='succeeded'`,
    )
    .pluck()
    .all() as string[])
    uncounted.add(id);
  assert(
    rows.filter((row) => !uncounted.has(row.generation_id)).length <= maximumCompositionComponents,
    "Unsupported production component count",
  );
  return rows;
}
function safeBackupBytes(value: number, label: string) {
  assert(Number.isSafeInteger(value) && value > 0, `${label} size is unsupported`);
  return value;
}
function preliminaryReceipt(row: Registration, authority: Authority) {
  assert(
    Buffer.byteLength(row.receipt_json, "utf8") <= maximumComponentReceiptBytes,
    "Unsupported component receipt size",
  );
  // This reuses the canonical receipt checks, but deliberately performs no
  // component-byte hashing, native lease acquisition, or integrity claim.
  const path = memberPath(row, authority);
  if (row.generation_id === "legacy-baseline")
    return { path, expectedBytes: safeBackupBytes(authority.legacy.identity.sizeBytes, "Legacy component") };
  const { manifest } = candidateRegistration.parse(JSON.parse(row.receipt_json));
  return { path, expectedBytes: safeBackupBytes(manifest.sizeBytes, "Candidate component") };
}
function registeredComponentPath(root: string, relativePath: string) {
  assert(
    relativePath === "components/legacy-catalog.sqlite" ||
      /^components\/[a-z][a-z0-9-]{0,63}\/catalog\.sqlite$/u.test(relativePath),
    "Unsafe component path",
  );
  const absolute = join(root, ...relativePath.split("/")),
    inside = relative(join(root, "components"), absolute);
  assert(
    inside !== "" && inside !== ".." && !inside.startsWith(`..${sep}`) && !/^[A-Za-z]:/u.test(inside),
    "Component path escapes the registered component store",
  );
  return absolute;
}
const reviewFileFingerprintSchema = z.strictObject({
  dev: z.string().min(1),
  ino: z.string().min(1),
  size: z.number().int().nonnegative(),
  mtimeMs: z.number().nonnegative(),
});
const reviewComponentFingerprintSchema = z.strictObject({
  path: z.string().min(1),
  size: z.number().int().positive(),
  expectedBytes: z.number().int().positive(),
  mtimeMs: z.number().nonnegative(),
});
const reviewSidecarFingerprintSchema = reviewFileFingerprintSchema.extend({
  suffix: z.union([z.literal("-wal"), z.literal("-shm")]),
});
/**
 * Internal review-cache evidence: value-free file identities and sizes measured
 * for one successful preliminary review. It carries no component bytes or user
 * rows, creates no authority, and is valid only while every identity still
 * matches. The final backup independently revalidates the whole source.
 */
export const productionBackupReviewSourceSchema = z.strictObject({
  version: z.literal(1),
  controls: z.string().regex(/^[0-9a-f]{64}$/u),
  sourceBytes: z.number().int().positive(),
  user: reviewFileFingerprintSchema,
  sidecars: z.array(reviewSidecarFingerprintSchema).max(2),
  components: z.array(reviewComponentFingerprintSchema).max(maximumLiveComponents + 1),
});
export type ProductionBackupReviewSource = z.infer<typeof productionBackupReviewSourceSchema>;
type FileFingerprint = z.infer<typeof reviewFileFingerprintSchema>;
type ComponentFingerprint = z.infer<typeof reviewComponentFingerprintSchema>;
async function fileFingerprint(path: string): Promise<FileFingerprint> {
  const info = await lstat(path, { bigint: true });
  return {
    dev: info.dev.toString(),
    ino: info.ino.toString(),
    size: Number(info.size),
    mtimeMs: Number(info.mtimeNs) / 1e6,
  };
}
async function sidecarFingerprints(userPath: string) {
  const sidecars: (FileFingerprint & { suffix: "-wal" | "-shm" })[] = [];
  for (const suffix of ["-wal", "-shm"] as const) {
    try {
      sidecars.push({ suffix, ...(await fileFingerprint(userPath + suffix)) });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return sidecars;
}
/**
 * Bounded registered-closure review: receipts and paths are canonical, each member
 * is a plain single-link file, and sizes are safe. Actual bytes are only stat'ed,
 * so this is an estimate input, never component integrity authority.
 */
async function preliminaryClosureMembers(
  root: string,
  rows: Registration[],
  authority: Authority,
  skip: ReadonlySet<string>,
) {
  assert(
    rows.filter((row) => !skip.has(row.generation_id)).length <= maximumLiveComponents,
    "Unsupported production component count",
  );
  const members = new Map<string, ComponentFingerprint>();
  const add = async (path: string, expectedBytes: number) => {
    const absolute = registeredComponentPath(root, path),
      key = absolute.toLowerCase();
    assert(!members.has(key), "Duplicate registered component path");
    let info: Awaited<ReturnType<typeof closedInfo>>;
    try {
      // Reuse the backup's closed/plain member rule so journals and linked
      // replacements are refused before an estimate can use their metadata.
      info = await closedInfo(absolute);
    } catch (error) {
      throw new Error(`Registered component is missing or unsafe: ${path} (${(error as Error).message})`, {
        cause: error,
      });
    }
    // Use the larger of the current bytes and the registered expectation so a
    // concurrent/partial change cannot shrink the preliminary estimate.
    members.set(key, {
      path: absolute,
      size: safeBackupBytes(Number(info.size), "Registered component"),
      expectedBytes,
      mtimeMs: Number(info.mtimeNs) / 1e6,
    });
  };
  let legacyRegistered = false;
  for (const row of rows) {
    if (skip.has(row.generation_id)) {
      assert.notEqual(row.generation_id, "legacy-baseline", "The legacy baseline can never leave the store");
      continue;
    }
    const { path, expectedBytes } = preliminaryReceipt(row, authority);
    if (row.generation_id === "legacy-baseline") {
      assert(!legacyRegistered, "Duplicate legacy component registration");
      legacyRegistered = true;
    }
    await add(path, expectedBytes);
  }
  // The actual backup closure always includes the authority legacy component,
  // even if its registration row is absent.
  if (!legacyRegistered)
    await add(
      "components/legacy-catalog.sqlite",
      safeBackupBytes(authority.legacy.identity.sizeBytes, "Legacy component"),
    );
  return [...members.values()];
}
function preliminaryUserBytes(source: Database.Database, fileBytes: number) {
  const file = BigInt(safeBackupBytes(fileBytes, "User database")),
    pageCount = source.pragma("page_count", { simple: true }),
    pageSize = source.pragma("page_size", { simple: true });
  assert(
    typeof pageCount === "number" && Number.isSafeInteger(pageCount) && pageCount > 0,
    "User database page count is unsupported",
  );
  assert(
    typeof pageSize === "number" && Number.isSafeInteger(pageSize) && pageSize > 0,
    "User database page size is unsupported",
  );
  const logical = BigInt(pageCount) * BigInt(pageSize);
  assert(logical <= BigInt(Number.MAX_SAFE_INTEGER), "User database logical size exceeds supported range");
  return logical > file ? logical : file;
}
/**
 * Read-only preliminary destination/source inspection. It validates control, the
 * complete registered receipt/path closure (including legacy) and current file
 * metadata only, estimating each member from max(current bytes, registered size).
 * It never hashes or leases multi-GB component bytes, creates nothing, reserves
 * nothing, and never authorizes or proves a backup. The actual backup independently
 * revalidates and recomputes before writing or publishing.
 */
export async function inspectProductionBackupReviewSource(
  options: Authority & { userPath: string; destinationDirectory: string },
  signal?: AbortSignal,
): Promise<ProductionBackupReviewSource> {
  const userPath = localConversionPath(options.userPath),
    root = localConversionPath(options.destinationDirectory);
  separate(dirname(userPath), root);
  await plainPath(dirname(root), "directory");
  await absent(root);
  signal?.throwIfAborted();
  const userInfo = await plainPath(userPath, "file");
  const inspected = await (async () => {
    const source = new Database(userPath, { readonly: true, fileMustExist: true });
    try {
      preliminaryControl(source, options.controls);
      signal?.throwIfAborted();
      const components = await preliminaryClosureMembers(
        dirname(userPath),
        preliminaryRegistrations(source),
        options,
        departedIds(source),
      );
      signal?.throwIfAborted();
      const sourceBytes =
        preliminaryUserBytes(source, userInfo.size) +
        components.reduce(
          (total, component) => total + BigInt(Math.max(component.size, component.expectedBytes)),
          0n,
        );
      assert(sourceBytes <= BigInt(Number.MAX_SAFE_INTEGER), "Backup capacity source exceeds supported range");
      return { components, sourceBytes };
    } finally {
      source.close();
    }
  })();
  // Capture the closed state so a later cache check sees the same WAL/shm
  // identities that this review leaves behind.
  signal?.throwIfAborted();
  const user = await fileFingerprint(userPath);
  const sidecars = await sidecarFingerprints(userPath);
  return {
    version: 1,
    controls: catalogEvidenceSha256(options.controls),
    sourceBytes: Number(inspected.sourceBytes),
    user,
    sidecars,
    components: inspected.components,
  };
}
export async function probeProductionCompositionBackupDestinationWithFingerprint(
  options: Authority & { userPath: string; destinationDirectory: string },
  signal?: AbortSignal,
) {
  const source = await inspectProductionBackupReviewSource(options, signal);
  signal?.throwIfAborted();
  const capacity = await probeConversionCapacity(
    localConversionPath(options.destinationDirectory),
    source.sourceBytes,
  );
  signal?.throwIfAborted();
  return { capacity, source };
}
export async function probeProductionCompositionBackupDestination(
  options: Authority & { userPath: string; destinationDirectory: string },
  signal?: AbortSignal,
): Promise<ConversionCapacityDetails> {
  return (await probeProductionCompositionBackupDestinationWithFingerprint(options, signal)).capacity;
}
/**
 * Reuse one measured source only while every cheap identity still matches:
 * user.sqlite (+ any WAL sidecars), each registered component, and the reviewed
 * control identity. Destination rules and available capacity are always checked
 * again; a mismatch or unreadable source returns undefined so the caller falls
 * back to the full worker probe. Unknown metadata never becomes a cached fact.
 */
export async function reuseProductionBackupReviewSource(
  options: Authority & { userPath: string; destinationDirectory: string },
  cached: ProductionBackupReviewSource,
  signal?: AbortSignal,
): Promise<ConversionCapacityDetails | undefined> {
  signal?.throwIfAborted();
  if (cached.version !== 1 || cached.controls !== catalogEvidenceSha256(options.controls)) return undefined;
  const userPath = localConversionPath(options.userPath),
    root = localConversionPath(options.destinationDirectory);
  separate(dirname(userPath), root);
  await plainPath(dirname(root), "directory");
  await absent(root);
  signal?.throwIfAborted();
  try {
    await plainPath(userPath, "file");
    const user = await fileFingerprint(userPath);
    if (
      user.dev !== cached.user.dev ||
      user.ino !== cached.user.ino ||
      user.size !== cached.user.size ||
      user.mtimeMs !== cached.user.mtimeMs
    )
      return undefined;
    const sidecars = await sidecarFingerprints(userPath);
    if (sidecars.length !== cached.sidecars.length) return undefined;
    for (const [index, sidecar] of sidecars.entries()) {
      const expected = cached.sidecars[index]!;
      if (
        sidecar.suffix !== expected.suffix ||
        sidecar.dev !== expected.dev ||
        sidecar.ino !== expected.ino ||
        sidecar.size !== expected.size ||
        sidecar.mtimeMs !== expected.mtimeMs
      )
        return undefined;
    }
    for (const component of cached.components) {
      signal?.throwIfAborted();
      await plainPath(component.path, "file");
      const current = await fileFingerprint(component.path);
      if (current.size !== component.size || current.mtimeMs !== component.mtimeMs) return undefined;
    }
  } catch {
    signal?.throwIfAborted();
    return undefined;
  }
  signal?.throwIfAborted();
  const capacity = await probeConversionCapacity(root, cached.sourceBytes);
  signal?.throwIfAborted();
  return capacity;
}

export async function createProductionCompositionBackup(
  options: Authority & {
    userPath: string;
    destinationDirectory: string;
    signal?: AbortSignal;
    fast?: boolean;
    timing?: ProductionBackupTiming;
    fault?: (point: "after-user-copy" | "after-component-copy" | "before-publication") => void;
    /** Managed checkpoints only: store the unchanged immutable component once beside the checkpoints. */
    sharedComponentsDirectory?: string;
  },
): Promise<BackupManifest> {
  const userPath = localConversionPath(options.userPath),
    root = localConversionPath(options.destinationDirectory);
  separate(dirname(userPath), root);
  await plainPath(dirname(root), "directory");
  await absent(root);
  await plainPath(userPath, "file");
  const liveHistoryPath = join(dirname(userPath), PRICE_HISTORY_FILENAME);
  const liveHistorySize = await plainPath(liveHistoryPath, "file").then(
    (info) => info.size,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  const shared = options.sharedComponentsDirectory === undefined
    ? undefined
    : localConversionPath(options.sharedComponentsDirectory);
  if (shared) {
    separate(root, shared);
    assert(
      sameLocalPath(shared, resolve(root, "..", "..", managedSharedComponentsDirectory)),
      "Shared component directory must sit beside the managed checkpoint",
    );
    await plainPath(dirname(shared), "directory");
  }
  const source = new Database(userPath, { fileMustExist: true });
  let preliminary: Closure | undefined, closure: Closure | undefined, copiedClosure: Closure | undefined;
  let skip: ReadonlySet<string> = new Set(), sharedComponent: SharedCatalogComponent | undefined;
  try {
    validateCatalogReferenceControl(source, options.controls, productionCompositionExtensionFor(source));
    // Capacity preflight is conservative; the coherent online copy below determines authoritative closure.
    preliminary = await timedAsync(options.timing, "component verify", () =>
      acquireClosure(dirname(userPath), registrations(source), options, undefined, departedIds(source)),
    );
    await timedAsync(options.timing, "capacity preflight", async () =>
      capacityForConversion(
        root,
        (await plainPath(userPath, "file")).size +
          (liveHistorySize ?? 0) +
          preliminary!.components.reduce((n, c) => n + c.lease.identity.sizeBytes, 0),
      ),
    );
    options.signal?.throwIfAborted();
    await mkdir(root);
    const pendingUser = join(root, "user.sqlite.pending"),
      userPathCopy = join(root, "user.sqlite");
    await timedAsync(options.timing, "online copy", () => source.backup(pendingUser));
    options.fault?.("after-user-copy");
    options.signal?.throwIfAborted();
    const copied = new Database(pendingUser, { fileMustExist: true });
    let user: UserReport;
    try {
      validateCatalogReferenceControl(copied, options.controls, productionCompositionExtensionFor(copied));
      // Reuse only still-held native proofs for these exact source files. The copied
      // snapshot remains authoritative; any newly registered member is verified fully.
      skip = departedIds(copied);
      closure = await acquireClosure(dirname(userPath), registrations(copied), options, preliminary, skip);
      await capacityForConversion(
        root,
        (await plainPath(pendingUser, "file")).size +
          (liveHistorySize ?? 0) +
          closure.components.reduce((n, c) => n + c.lease.identity.sizeBytes, 0),
      );
      user = inspectUser(copied, options, closure, options.fast, options.timing);
      copied.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      copied.close();
    }
    await closed(pendingUser);
    await flush(pendingUser);
    await rename(pendingUser, userPathCopy);
    let priceHistory: BackupManifest["priceHistory"];
    if (liveHistorySize !== undefined) {
      const historyPath = join(root, PRICE_HISTORY_FILENAME);
      const pendingHistory = `${historyPath}.pending`;
      const live = new Database(liveHistoryPath, { readonly: true, fileMustExist: true });
      try {
        await timedAsync(options.timing, "online copy", () => live.backup(pendingHistory));
      } finally {
        live.close();
      }
      const historyCopy = new Database(pendingHistory, { fileMustExist: true });
      try {
        historyCopy.pragma("journal_mode = DELETE");
      } finally {
        historyCopy.close();
      }
      const captureDays = inspectPriceHistory(pendingHistory);
      await flush(pendingHistory);
      await rename(pendingHistory, historyPath);
      await sealWindowsOwnedOutputFile(historyPath);
      priceHistory = {
        sha256: await timedAsync(options.timing, "hashing", () => sha256File(historyPath)),
        sizeBytes: (await plainPath(historyPath, "file")).size,
        captureDays,
      };
    }
    sharedComponent = await copyClosure(
      closure!, root, options, options.timing, shared ? { directory: shared } : undefined,
    );
    options.fault?.("after-component-copy");
    options.signal?.throwIfAborted();
    const manifest: BackupManifest = {
      format,
      controls: structuredClone(options.controls),
      legacy: legacyCatalogRegistrationReceipt(options.legacy),
      userFile: "user.sqlite",
      userSha256: await timedAsync(options.timing, "hashing", () => sha256File(userPathCopy)),
      userSizeBytes: (await plainPath(userPathCopy, "file")).size,
      user: user!,
      ...(sharedComponent ? { sharedComponent } : {}),
      ...(priceHistory ? { priceHistory } : {}),
    };
    await sealWindowsOwnedOutputFile(userPathCopy);
    // Fast create is safe: the bundle is never pinned until verifyProductionCompositionBackup repeats the independent pass.
    if (!options.fast) {
      copiedClosure = await timedAsync(options.timing, "component verify", () =>
        acquireClosure(
          root, manifest.user.registrations, options, undefined, skip,
          sharedComponentPath(root, manifest.sharedComponent),
        ),
      );
      const guard = openCatalogFileGuard(userPathCopy);
      let independent: Database.Database | undefined;
      try {
        independent = openClosedUser(userPathCopy, guard);
        assert.deepEqual(inspectUser(independent, options, copiedClosure, false, options.timing), manifest.user);
      } finally {
        independent?.close();
        guard.close();
      }
    }
    options.fault?.("before-publication");
    options.signal?.throwIfAborted();
    closure!.assertHeld();
    copiedClosure?.assertHeld();
    await timedAsync(options.timing, "publish", () => publish(root, manifest));
    return manifest;
  } finally {
    source.close();
    closure?.close();
    copiedClosure?.close();
    preliminary?.close();
  }
}

export async function verifyProductionCompositionBackup(
  directory: string,
  authority: Authority,
  timing?: ProductionBackupTiming,
): Promise<BackupManifest> {
  const root = localConversionPath(directory);
  await plainPath(root, "directory");
  const guards: CatalogFileGuard[] = [];
  let closure: Closure | undefined, db: Database.Database | undefined;
  try {
    guards.push(openCatalogFileGuard(join(root, manifestFile)));
    guards.push(openCatalogFileGuard(join(root, "user.sqlite")));
    const body = JSON.parse(await readFile(join(root, manifestFile), "utf8")) as BackupManifest;
    assert.equal(body.format, format);
    assert.equal(body.userFile, "user.sqlite");
    assert.deepEqual(
      (await readdir(root)).sort(),
      ["backup.json", "components", "user.sqlite", ...(body.priceHistory ? [PRICE_HISTORY_FILENAME] : [])].sort(),
      "Unclassified backup files",
    );
    assert.deepEqual(body.controls, authority.controls);
    assert.deepEqual(body.legacy, legacyCatalogRegistrationReceipt(authority.legacy));
    if (body.priceHistory) {
      assert.match(body.priceHistory.sha256, /^[a-f0-9]{64}$/u, "Invalid price history hash");
      assert(
        Number.isSafeInteger(body.priceHistory.sizeBytes) && body.priceHistory.sizeBytes > 0,
        "Invalid price history size",
      );
      assert(Number.isSafeInteger(body.priceHistory.captureDays), "Invalid price history capture count");
    }
    const sharedComponent = sharedComponentPath(root, body.sharedComponent);
    if (sharedComponent) {
      try {
        await plainPath(sharedComponent, "file");
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          throw new Error(`Shared catalog component is missing: ${body.sharedComponent!.sha256}`);
        throw error;
      }
      assert.equal(
        await timedAsync(timing, "hashing", () => sha256File(sharedComponent)),
        body.sharedComponent!.sha256,
        "Shared catalog component hash changed",
      );
    }
    const path = join(root, "user.sqlite");
    await closed(path);
    assert.equal(await timedAsync(timing, "hashing", () => sha256File(path)), body.userSha256);
    assert.equal((await plainPath(path, "file")).size, body.userSizeBytes);
    let verifiedPriceHistory: BackupManifest["priceHistory"];
    if (body.priceHistory) {
      const historyPath = join(root, PRICE_HISTORY_FILENAME);
      await closed(historyPath);
      guards.push(openCatalogFileGuard(historyPath));
      const sha256 = await timedAsync(timing, "hashing", () => sha256File(historyPath));
      const sizeBytes = (await plainPath(historyPath, "file")).size;
      const captureDays = inspectPriceHistory(historyPath);
      assert.equal(sha256, body.priceHistory.sha256, "Backup price history hash changed");
      assert.equal(sizeBytes, body.priceHistory.sizeBytes, "Backup price history size changed");
      assert.equal(captureDays, body.priceHistory.captureDays, "Backup price history capture count changed");
      verifiedPriceHistory = { sha256, sizeBytes, captureDays };
    }
    db = openClosedUser(path, guards[1]!);
    validateCatalogReferenceControl(db, authority.controls, productionCompositionExtensionFor(db));
    const rows = registrations(db);
    const skip = departedIds(db);
    closure = await timedAsync(timing, "component verify", () =>
      acquireClosure(root, rows, authority, undefined, skip, sharedComponent),
    );
    const expectedNames = [
      ...(sharedComponent ? [] : ["legacy-catalog.sqlite"]),
      ...rows
        .filter((row) => row.generation_id !== "legacy-baseline" && !skip.has(row.generation_id))
        .map((row) => row.generation_id),
    ].sort();
    assert.deepEqual((await readdir(join(root, "components"))).sort(), expectedNames, "Unclassified backup members");
    for (const row of rows.filter(
      (row) => row.generation_id !== "legacy-baseline" && !skip.has(row.generation_id),
    ))
      assert.deepEqual(
        await readdir(join(root, "components", row.generation_id)),
        ["catalog.sqlite"],
        "Unclassified candidate backup files",
      );
    assert.deepEqual(
      body,
      {
        format,
        controls: authority.controls,
        legacy: legacyCatalogRegistrationReceipt(authority.legacy),
        userFile: "user.sqlite",
        userSha256: body.userSha256,
        userSizeBytes: body.userSizeBytes,
        user: inspectUser(db, authority, closure, false, timing),
        ...(body.sharedComponent ? { sharedComponent: body.sharedComponent } : {}),
        ...(verifiedPriceHistory ? { priceHistory: verifiedPriceHistory } : {}),
      },
      "Backup history and component closure reconciliation failed",
    );
    closure.assertHeld();
    for (const guard of guards) guard.assertHeld();
    return body;
  } finally {
    db?.close();
    closure?.close();
    for (const guard of guards) guard.close();
  }
}

/**
 * Reclaim shared component files that no retained checkpoint manifest references.
 * A missing manifest is a released checkpoint, but an unreadable or unrecognized
 * dependency blocks deletion: cleanup never guesses about a dependency it cannot
 * read. Stored components are sealed, so unseal before unlinking; a leftover copy
 * from a crashed run is removed, and any other name is skipped rather than guessed at.
 */
export async function reclaimUnreferencedSharedComponents(
  directory: string,
  retainedBundlePaths: readonly string[],
): Promise<void> {
  const root = localConversionPath(directory);
  try {
    await plainPath(root, "directory");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const referenced = new Set<string>();
  for (const bundle of retainedBundlePaths) {
    let body: BackupManifest;
    try {
      body = JSON.parse(await readFile(join(bundle, manifestFile), "utf8")) as BackupManifest;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      return;
    }
    const shared = body?.sharedComponent;
    if (!shared) continue;
    if (
      shared.path !== `../../${managedSharedComponentsDirectory}/${shared.sha256}.sqlite` ||
      !/^[a-f0-9]{64}$/u.test(shared.sha256)
    )
      return;
    referenced.add(shared.sha256);
  }
  for (const name of await readdir(root)) {
    const path = join(root, name);
    if (/^[a-f0-9]{64}\.sqlite$/u.test(name)) {
      if (referenced.has(name.slice(0, 64))) continue;
      unsealOwnedWindowsFile(path);
      await unlink(path);
    } else if (/^[a-f0-9]{64}\..+\.pending$/u.test(name)) {
      // A crashed copy left this behind; it was never referenced by a manifest.
      try { unsealOwnedWindowsFile(path); } catch { /* Already unsealed. */ }
      await unlink(path);
    }
  }
}

export async function restoreProductionCompositionBackup(
  options: Authority & {
    backupDirectory: string;
    destinationDirectory: string;
    signal?: AbortSignal;
    pinnedManifestSha256?: string;
    importBatchHashIndexUpgrade?: { backupManifestSha256: string };
    deckFormatUpgrade?: { backupManifestSha256: string };
    profileActivationUpgrade?: { backupManifestSha256: string };
    commanderFactsUpgrade?: { backupManifestSha256: string };
    namedCollectionsUpgrade?: { backupManifestSha256: string; migratedAt?: string };
    wishlistUpgrade?: { backupManifestSha256: string };
    binderPresentationUpgrade?: { backupManifestSha256: string };
    inventoryLotProxyUpgrade?: { backupManifestSha256: string };
    deckEntryCategoryUpgrade?: { backupManifestSha256: string };
    deckVersionTokensUpgrade?: { backupManifestSha256: string };
    deckVersionChecksUpgrade?: { backupManifestSha256: string };
    tradesUpgrade?: { backupManifestSha256: string };
    compactEvidenceUpgrade?: { backupManifestSha256: string; repack?: boolean };
    fault?: (point: "after-user-copy" | "after-component-copy" | "after-profile-activation-ddl" | "after-deck-format-ddl" | "after-facts-ddl" | "after-named-collections-ddl" | "after-named-collections-backfill" | "after-wishlist-ddl" | "after-binder-presentation-ddl" | "after-inventory-lot-proxy-ddl" | "after-deck-entry-category-ddl" | "after-deck-version-tokens-ddl" | "after-deck-version-checks-ddl" | "after-trades-ddl" | "after-named-collection-copy" | "after-named-collection-drop" | "after-named-collection-triggers" | "before-commit" | "after-compact-evidence" | "after-compact-evidence-vacuum" | "before-publication") => void;
  },
) {
  const source = localConversionPath(options.backupDirectory),
    root = localConversionPath(options.destinationDirectory);
  separate(source, root);
  await plainPath(dirname(root), "directory");
  await absent(root);
  const guards: CatalogFileGuard[] = [];
  let closure: Closure | undefined, copiedClosure: Closure | undefined;
  try {
    guards.push(openCatalogFileGuard(join(source, manifestFile)));
    // Bundle-only restore: re-check the pin while the manifest is guarded so a swap after the first hash is refused.
    if (options.pinnedManifestSha256) assert.equal(await sha256File(join(source, manifestFile)), options.pinnedManifestSha256, "Reviewed backup hash changed");
    const sourceUserGuard = openCatalogFileGuard(join(source, "user.sqlite"));
    guards.push(sourceUserGuard);
    if (options.importBatchHashIndexUpgrade) {
      assert.match(options.importBatchHashIndexUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.importBatchHashIndexUpgrade.backupManifestSha256, "Reviewed import-batch index upgrade backup hash changed");
    }
    if (options.profileActivationUpgrade) {
      assert.match(options.profileActivationUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.profileActivationUpgrade.backupManifestSha256, "Reviewed profile activation upgrade backup hash changed");
    }
    if (options.deckFormatUpgrade) {
      assert.match(options.deckFormatUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.deckFormatUpgrade.backupManifestSha256, "Reviewed deck-format upgrade backup hash changed");
    }
    if (options.commanderFactsUpgrade) {
      assert.match(options.commanderFactsUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.commanderFactsUpgrade.backupManifestSha256, "Reviewed upgrade backup hash changed");
    }
    assert([options.importBatchHashIndexUpgrade,options.deckFormatUpgrade,options.profileActivationUpgrade,options.commanderFactsUpgrade,options.namedCollectionsUpgrade,options.wishlistUpgrade,options.binderPresentationUpgrade,options.inventoryLotProxyUpgrade,options.deckEntryCategoryUpgrade,options.deckVersionTokensUpgrade,options.deckVersionChecksUpgrade,options.tradesUpgrade,options.compactEvidenceUpgrade].filter(Boolean).length<=1, "Apply composition upgrades separately");
    if (options.binderPresentationUpgrade) {
      assert.match(options.binderPresentationUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.binderPresentationUpgrade.backupManifestSha256, "Reviewed binder presentation upgrade backup hash changed");
    }
    if (options.compactEvidenceUpgrade) {
      assert.match(options.compactEvidenceUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.compactEvidenceUpgrade.backupManifestSha256, "Reviewed compact-evidence upgrade backup hash changed");
    }
    if (options.namedCollectionsUpgrade) {
      assert.match(options.namedCollectionsUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.namedCollectionsUpgrade.backupManifestSha256, "Reviewed named collection upgrade backup hash changed");
    }
    if (options.wishlistUpgrade) {
      assert.match(options.wishlistUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(
        await sha256File(join(source, manifestFile)),
        options.wishlistUpgrade.backupManifestSha256,
        "Reviewed wishlist upgrade backup hash changed",
      );
    }
    if (options.inventoryLotProxyUpgrade) {
      assert.match(options.inventoryLotProxyUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.inventoryLotProxyUpgrade.backupManifestSha256, "Reviewed lot proxy upgrade backup hash changed");
    }
    if (options.deckEntryCategoryUpgrade) {
      assert.match(options.deckEntryCategoryUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.deckEntryCategoryUpgrade.backupManifestSha256, "Reviewed deck entry category upgrade backup hash changed");
    }
    if (options.deckVersionTokensUpgrade) {
      assert.match(options.deckVersionTokensUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.deckVersionTokensUpgrade.backupManifestSha256, "Reviewed deck version tokens upgrade backup hash changed");
    }
    if (options.deckVersionChecksUpgrade) {
      assert.match(options.deckVersionChecksUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.deckVersionChecksUpgrade.backupManifestSha256, "Reviewed deck version checks upgrade backup hash changed");
    }

    if (options.tradesUpgrade) {
      assert.match(options.tradesUpgrade.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
      assert.equal(await sha256File(join(source, manifestFile)), options.tradesUpgrade.backupManifestSha256, "Reviewed trades upgrade backup hash changed");
    }
    const manifest = await verifyProductionCompositionBackup(source, options);
    if (manifest.priceHistory) {
      guards.push(openCatalogFileGuard(join(source, PRICE_HISTORY_FILENAME)));
      assert.equal(
        await sha256File(join(source, PRICE_HISTORY_FILENAME)),
        manifest.priceHistory.sha256,
        "Reviewed backup changed",
      );
    }
    const setAsideUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
    let skip: Set<string>;
    try {
      skip = departedIds(setAsideUser);
    } finally {
      setAsideUser.close();
    }
    if (options.inventoryLotProxyUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Lot proxy upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Lot proxy upgrade requires a healthy composition");
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        assert(!hasMergedProxyState(sourceUser), "Merged lot proxy state is already installed");
      } finally {
        sourceUser.close();
      }
    }
    if (options.deckEntryCategoryUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Deck entry category upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Deck entry category upgrade requires a healthy composition");
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        assert(
          !sourceUser.prepare("SELECT 1 FROM pragma_table_xinfo('deck_entries', 'main') WHERE name = 'category' COLLATE NOCASE").get(),
          "Deck entry category column already installed",
        );
      } finally {
        sourceUser.close();
      }
    }
    if (options.deckVersionChecksUpgrade) {
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        assert(!hasDeckVersionChecksTable(sourceUser), "Deck version checks table already installed");
      } finally {
        sourceUser.close();
      }
    }

    if (options.tradesUpgrade) {
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        assert(!hasTradesTable(sourceUser), "Trades table already installed");
      } finally {
        sourceUser.close();
      }
    }
    if (options.deckVersionTokensUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Deck version tokens upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Deck version tokens upgrade requires a healthy composition");
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        assert(
          !sourceUser.prepare("SELECT 1 FROM pragma_table_xinfo('deck_versions', 'main') WHERE name = 'tokens_json' COLLATE NOCASE").get(),
          "Deck version tokens column already installed",
        );
      } finally {
        sourceUser.close();
      }
    }
    if (options.profileActivationUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Profile activation upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Profile activation upgrade requires a healthy composition");
      assert(!manifest.user.rows.some(row => row.table === "commander_profile_activations"), "Profile activation already installed");
    }
    if (options.deckFormatUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Deck-format upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Deck-format upgrade requires a healthy composition");
    }
    if (options.wishlistUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Wishlist upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Wishlist upgrade requires a healthy composition");
      assert(!manifest.user.rows.some(row => row.table === "wishlist_schema"), "Wishlist already installed");
    }
    if (options.binderPresentationUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Binder presentation upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Binder presentation upgrade requires a healthy composition");
      assert(manifest.user.rows.some(row => row.table === "named_collections"), "Binder presentation upgrade requires named collections");
      assert(!manifest.user.rows.some(row => row.table === "named_collection_presentations"), "Binder presentation is already installed");
    }
    if (options.compactEvidenceUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Compact upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Compact upgrade requires a healthy composition");
      const compact = manifest.user.rows.some(row => row.table === "catalog_dependency_storage");
      assert(!compact || options.compactEvidenceUpgrade.repack === true, "Compact evidence already installed; explicit destination repack required");
      assert(!options.compactEvidenceUpgrade.repack || compact, "Evidence repack requires compact source");
    }
    if (options.namedCollectionsUpgrade) {
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Named collection upgrade requires healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Named collection upgrade requires healthy composition");
      assert(!manifest.user.rows.some(row => row.table === "named_collections"), "Named collections already installed");
    }
    if (options.commanderFactsUpgrade) {
      assert(!manifest.user.rows.some(row => row.table === "named_collections"), "Facts-only historical upgrade does not support named stores");
      assert.equal(manifest.user.snapshot.reference.gateState, "healthy", "Facts upgrade requires a healthy writer gate");
      assert.equal(manifest.user.snapshot.head.state, "healthy", "Facts upgrade requires a healthy selected composition");
      assert(!manifest.user.rows.some(row => commanderFactsTables.some(table => table === row.table)), "Facts storage already installed");
    }
    if (options.importBatchHashIndexUpgrade) {
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        const kind = importBatchHashIndexKind(sourceUser);
        assert.equal(
          kind,
          "legacy",
          kind === "current"
            ? "Import-batch hash index upgrade already installed"
            : "Import-batch hash index upgrade requires the exact legacy unique index",
        );
      } finally {
        sourceUser.close();
      }
    }
    if (options.deckFormatUpgrade) {
      const sourceUser = openClosedUser(join(source, "user.sqlite"), sourceUserGuard);
      try {
        assert(!hasOpenDeckFormats(sourceUser), "Deck format already upgraded");
      } finally {
        sourceUser.close();
      }
    }
    closure = await acquireClosure(
      source, manifest.user.registrations, options, undefined, skip,
      sharedComponentPath(source, manifest.sharedComponent),
    );
    closure.assertHeld();
    await capacityForConversion(
      root,
      manifest.userSizeBytes +
        (manifest.priceHistory?.sizeBytes ?? 0) +
        closure.components.reduce((n, c) => n + c.lease.identity.sizeBytes, 0),
    );
    options.signal?.throwIfAborted();
    await mkdir(root);
    const userPath = join(root, "user.sqlite");
    await copyFile(join(source, "user.sqlite"), userPath, constants.COPYFILE_EXCL);
    unsealOwnedWindowsFile(userPath);
    await chmod(userPath, 0o600);
    await flush(userPath);
    assert.equal(await sha256File(userPath), manifest.userSha256);
    if (manifest.priceHistory) {
      const historyPath = join(root, PRICE_HISTORY_FILENAME);
      await copyFile(join(source, PRICE_HISTORY_FILENAME), historyPath, constants.COPYFILE_EXCL);
      unsealOwnedWindowsFile(historyPath);
      await chmod(historyPath, 0o600);
      await flush(historyPath);
      assert.equal(await sha256File(historyPath), manifest.priceHistory.sha256, "Restored price history changed");
    }
    options.fault?.("after-user-copy");
    options.signal?.throwIfAborted();
    await copyClosure(closure, root, options);
    options.fault?.("after-component-copy");
    options.signal?.throwIfAborted();
    unsealOwnedWindowsFile(userPath);
    copiedClosure = await acquireClosure(root, manifest.user.registrations, options, undefined, skip);
    const db = new Database(userPath, { fileMustExist: true });
    let controls = options.controls;
    let upgrade: unknown;
    let upgradedUser: UserReport | undefined;
    try {
      assert.deepEqual(inspectUser(db, options, copiedClosure), manifest.user);
      const previousControls = controls;
      if (options.importBatchHashIndexUpgrade) {
        const kind = importBatchHashIndexKind(db);
        assert.equal(
          kind,
          "legacy",
          kind === "current"
            ? "Import-batch hash index upgrade already installed"
            : "Import-batch hash index upgrade requires the exact legacy unique index",
        );
        db.transaction(() => ensureImportBatchHashIndex(db)).immediate();
        controls = { ...controls, schemaSha256: catalogSchemaSha256(db) };
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, manifest.user.snapshot, "Import-batch index upgrade changed the catalog head");
        for (const row of manifest.user.rows) assert.deepEqual(catalogTableDigest(db, row.table), row, "Import-batch index upgrade changed existing rows");
        assert.equal(catalogSequencesSha256(db), manifest.user.sequencesSha256, "Import-batch index upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-import-batch-index-upgrade-v1",
          backupManifestSha256: options.importBatchHashIndexUpgrade.backupManifestSha256,
          previousControls,
          preservedRowsSha256: catalogEvidenceSha256(manifest.user.rows),
          preservedSequencesSha256: manifest.user.sequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.profileActivationUpgrade) {
        const result = upgradeCommanderProfileActivationSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Profile activation upgrade final snapshot changed");
        assert.deepEqual(
          upgradedUser.rows.filter(row => row.table !== "commander_profile_activations"),
          manifest.user.rows,
          "Profile activation upgrade changed a preserved table",
        );
        assert.equal(upgradedUser.rows.find(row => row.table === "commander_profile_activations")?.rows, 0);
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Profile activation upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-profile-activation-upgrade-v1",
          backupManifestSha256: options.profileActivationUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.snapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.deckFormatUpgrade) {
        // Only the fresh destination copy is mutable; every deck, rowid, trigger and
        // sequence must survive the deck_versions format-check widening.
        const result = upgradeDeckFormatSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Deck-format upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Deck-format upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Deck-format upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-deck-format-upgrade-v1",
          backupManifestSha256: options.deckFormatUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.commanderFactsUpgrade) {
        // Only the freshly copied, reconciled user file is modified. Expected DDL
        // comes from the verified old schema and repository-owned facts extension.
        validateCatalogReferenceControl(db, controls, productionCompositionExtension);
        const expected = new Database(":memory:");
        try {
          for (const type of ["table", "index", "trigger"])
            for (const row of db.prepare("SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name").all(type) as { sql: string }[]) expected.exec(row.sql);
          assert.equal(catalogSchemaSha256(expected), controls.schemaSha256, "Upgrade source DDL cannot be reproduced exactly");
          installCommanderFactsSchema(expected);
          controls = { ...controls, schemaSha256: catalogSchemaSha256(expected) };
        } finally { expected.close(); }
        db.transaction(() => {
          installCommanderFactsSchema(db);
          options.fault?.("after-facts-ddl");
          options.signal?.throwIfAborted();
          assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected facts upgrade schema");
          for (const row of manifest.user.rows) assert.deepEqual(catalogTableDigest(db, row.table), row, "Facts upgrade changed existing rows");
          assert.equal(catalogSequencesSha256(db), manifest.user.sequencesSha256, "Facts upgrade changed user sequences");
          assert.deepEqual(readProductionActivationSnapshot(db), manifest.user.snapshot, "Facts upgrade changed the catalog head or writer gate");
          for (const table of commanderFactsTables) assert.equal(db.prepare(`SELECT count(*) FROM ${table}`).pluck().get(), 0, "Facts upgrade must not invent a snapshot");
        }).immediate();
        validateCatalogReferenceControl(db, controls, productionCommanderFactsExtension);
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        upgrade = {
          format: "mtg-tool-commander-facts-upgrade-v1",
          backupManifestSha256: options.commanderFactsUpgrade.backupManifestSha256,
          previousControls,
          preservedRowsSha256: catalogEvidenceSha256(manifest.user.rows),
          preservedSequencesSha256: manifest.user.sequencesSha256,
          factsTablesEmpty: true,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.namedCollectionsUpgrade) {
        const result = upgradeNamedCollectionsSchema(db, controls, {
          migratedAt: options.namedCollectionsUpgrade.migratedAt,
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Named upgrade final snapshot changed");
        upgrade = {
          format: "mtg-tool-named-collections-upgrade-v1",
          backupManifestSha256: options.namedCollectionsUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          backfill: result.backfill,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.wishlistUpgrade) {
        // Only the fresh destination copy is mutable; the wishlist starts empty and nothing else changes.
        const result = upgradeWishlistSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Wishlist upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Wishlist upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Wishlist upgrade changed user sequences");
        assert(hasWishlistFacet(db), "Wishlist upgrade did not install the facet");
        upgrade = {
          format: "mtg-tool-wishlist-upgrade-v1",
          backupManifestSha256: options.wishlistUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          wishlistEmpty: true,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.binderPresentationUpgrade) {
        // Only the fresh destination copy is mutable; the presentation table
        // starts empty and every existing binder/holding row is preserved.
        const result = upgradeBinderPresentationSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Binder presentation upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Binder presentation upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Binder presentation upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-binder-presentation-upgrade-v1",
          backupManifestSha256: options.binderPresentationUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          presentationTableEmpty: true,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.inventoryLotProxyUpgrade) {
        const result = upgradeInventoryLotProxySchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Lot proxy upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Lot proxy upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Lot proxy upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-inventory-lot-proxy-upgrade-v1",
          backupManifestSha256: options.inventoryLotProxyUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.deckEntryCategoryUpgrade) {
        const result = upgradeDeckEntryCategorySchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Deck entry category upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Deck entry category upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Deck entry category upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-deck-entry-category-upgrade-v1",
          backupManifestSha256: options.deckEntryCategoryUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.deckVersionTokensUpgrade) {
        const result = upgradeDeckVersionTokensSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Deck version tokens upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Deck version tokens upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Deck version tokens upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-deck-version-tokens-upgrade-v1",
          backupManifestSha256: options.deckVersionTokensUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.deckVersionChecksUpgrade) {
        const result = upgradeDeckVersionChecksSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Deck version checks upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Deck version checks upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Deck version checks upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-deck-version-checks-upgrade-v1",
          backupManifestSha256: options.deckVersionChecksUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }

      if (options.tradesUpgrade) {
        const result = upgradeTradesSchema(db, controls, {
          signal: options.signal,
          fault: point => options.fault?.(point),
        });
        controls = result.controls;
        upgradedUser = inspectUser(db, { ...options, controls }, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Trades upgrade final snapshot changed");
        assert.deepEqual(
          Object.fromEntries(result.preservedRows.map(row => [row.table, row])),
          Object.fromEntries(manifest.user.rows.map(row => [row.table, row])),
          "Trades upgrade changed a preserved table",
        );
        assert.equal(result.preservedSequencesSha256, manifest.user.sequencesSha256, "Trades upgrade changed user sequences");
        upgrade = {
          format: "mtg-tool-trades-upgrade-v1",
          backupManifestSha256: options.tradesUpgrade.backupManifestSha256,
          previousControls,
          previousSnapshot: result.previousSnapshot,
          snapshot: result.snapshot,
          preservedRowsSha256: catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256: result.preservedSequencesSha256,
          nodeVersion: process.version,
          sqliteVersion: db.prepare("SELECT sqlite_version()").pluck().get(),
        };
      }
      if (options.compactEvidenceUpgrade) {
        const inputUser = join(source, "user.sqlite");
        const inputGuard = openCatalogFileGuard(inputUser);
        guards.push(inputGuard);
        const originalUser = openClosedUser(inputUser, inputGuard);
        let result: ReturnType<typeof upgradeProductionEvidenceStorage>;
        try {
          inputGuard.assertHeld();
          result = upgradeProductionEvidenceStorage(db, controls, originalUser, {repack:options.compactEvidenceUpgrade.repack,signal:options.signal,fault:point=>options.fault?.(point)});
          inputGuard.assertHeld();
        } finally { originalUser.close(); }
        controls = result.controls;
        upgradedUser = inspectUser(db, {...options,controls}, copiedClosure);
        assert.deepEqual(upgradedUser.snapshot, result.snapshot, "Compact upgrade final snapshot changed");
        upgrade = {format:"mtg-tool-compact-evidence-upgrade-v3",backupManifestSha256:options.compactEvidenceUpgrade.backupManifestSha256,
          previousControls,previousSnapshot:result.previousSnapshot,preservedRowsSha256:catalogEvidenceSha256(result.preservedRows),
          preservedSequencesSha256:result.preservedSequencesSha256,sets:result.sets,mappings:result.mappings,
          retainedSetIds:result.retainedSetIds,retiredSets:result.retiredSets,retiredMappings:result.retiredMappings,
          nodeVersion:process.version,sqliteVersion:db.prepare("SELECT sqlite_version()").pluck().get()};
      }
      // Labeling only: the exact independently pinned schema hash and extension
      // validation above remain authority. This never decides whether to upgrade.
      db.pragma("journal_mode=WAL");
      db.pragma("synchronous=FULL");
    } finally {
      db.close();
    }
    await flush(userPath);
    if (upgradedUser) {
      await closed(userPath);
      const userGuard = openCatalogFileGuard(userPath);
      guards.push(userGuard);
      const verified = openClosedUser(userPath, userGuard);
      try { assert.deepEqual(inspectUser(verified, { ...options, controls }, copiedClosure), upgradedUser, "Closed upgraded user changed before publication"); }
      finally { verified.close(); }
    }
    const finalUser = upgradedUser ?? manifest.user;
    const facts = finalUser.rows.some(row => row.table === "commander_facts");
    const named = finalUser.rows.some(row => row.table === "named_collections");
    const registeredDecks = finalUser.rows.some(row => row.table === "registered_decks");
    // shortcut: compact evidence is labeled from table presence; exact facet validation remains authority.
    const compactEvidence = finalUser.rows.some(row => row.table === "catalog_dependency_storage");
    const controlFormat = compactEvidence
      ? finalUser.rows.some(row => row.table === "catalog_dependency_retirements")
        ? "composition-compact-evidence-v3"
        : "composition-compact-evidence-v2"
      : registeredDecks
      ? facts ? "composition-facts-named-collections-registered-decks-v1" : "composition-named-collections-registered-decks-v1"
      : named
      ? facts ? "composition-facts-named-collections-v1" : "composition-named-collections-v1"
      : facts ? "composition-facts-v1" : "composition-v1";
    const checkpoint = {
      format: controls.format,
      controlFormat,
      stage: "restored-awaiting-application-selection",
      selectable: false,
      controls,
      userFile: "user.sqlite",
      legacy: legacyCatalogRegistrationReceipt(options.legacy),
      snapshot: finalUser.snapshot,
      ...(upgrade ? { upgrade } : {}),
    };
    options.fault?.("before-publication");
    options.signal?.throwIfAborted();
    closure.assertHeld();
    copiedClosure.assertHeld();
    for (const guard of guards) guard.assertHeld();
    const pending = join(root, "restoration.json.pending");
    await writeFile(pending, JSON.stringify(checkpoint, null, 2) + "\n", { flag: "wx" });
    await flush(pending);
    await rename(pending, join(root, "restoration.json"));
    return { ...checkpoint, userPath, receipt: legacyAt(options, root) };
  } finally {
    closure?.close();
    copiedClosure?.close();
    for (const guard of guards) guard.close();
  }
}

/** Restore from the bundle alone, with no surviving store checkpoint: the reviewed backup.json hash pins its own controls and legacy receipt. */
export async function restoreProductionCompositionBackupFromBundle(
  options: Omit<Parameters<typeof restoreProductionCompositionBackup>[0], keyof Authority | "pinnedManifestSha256"> & {
    backupManifestSha256: string;
  },
) {
  const manifestPath = join(localConversionPath(options.backupDirectory), manifestFile);
  assert.match(options.backupManifestSha256, /^[a-f0-9]{64}$/u, "Reviewed backup hash required");
  const bytes = await readFile(manifestPath);
  assert.equal(
    createHash("sha256").update(bytes).digest("hex"),
    options.backupManifestSha256,
    "Reviewed backup hash changed",
  );
  const { controls, legacy } = JSON.parse(bytes.toString("utf8")) as BackupManifest;
  // The pinned manifest only supplies authority; restore still re-verifies every byte against it.
  return restoreProductionCompositionBackup({ ...options, controls, legacy, pinnedManifestSha256: options.backupManifestSha256 });
}

