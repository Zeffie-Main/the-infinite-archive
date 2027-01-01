import assert from "node:assert/strict";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { namedCollectionMergeResponseSchema } from "@mtg-tool/shared";
import Database from "better-sqlite3";
import { z } from "zod";
import { catalogEvidenceSha256 } from "./catalog-evidence-hash.js";
import { createLegacyCatalogCache, legacyCatalogRegistrationReceipt } from "./catalog-legacy-component.js";
import { bindCatalogSnapshotMemo } from "./catalog-snapshot-memo.js";
import { cleanupCatalogStampTemps, fileCatalogVerificationStamps } from "./catalog-verified-files.js";
import { namedCollectionRetirementFacetState } from "./named-collection-schema.js";

/** The store opened but its head/gate is not healthy; only then may an unselected store be discarded. */
export class ProductionStoreUnhealthyError extends Error {
  constructor(
    readonly availability: string,
    label = "Catalog head",
  ) {
    super(`${label} unavailable: ${availability}; smoke/recovery required`);
  }
}
import {
  createProductionCandidateCache,
  assertProductionCandidateLease,
  productionCandidateIdentity,
  productionCandidateManifestSchema,
} from "./catalog-production-candidate.js";
import {
  createProductionMappingResolver,
  verifyProductionComponentPairs,
  type ProductionMappingComponent,
} from "./catalog-production-mapping.js";
import {
  productionCompositionExtensionFor,
  productionCompositionInventoryMetadataFor,
  productionCompositionReferences,
  readProductionActivationSnapshot,
  readProductionComposition,
  type ProductionComposition,
  type ProductionActivationSnapshot,
} from "./catalog-production-activation.js";
import type { ProductionLegacyReadStoreOptions, ProductionLegacyReadStore } from "./catalog-production-read-store.js";
import type { CatalogReadLease } from "./catalog-read-store.js";
import { createGuardedCatalogReadView, type OriginalArtMapping } from "./catalog-read-view.js";
import { validateCatalogReferenceControl } from "./catalog-reference-control.js";
import { scanCatalogReferences, type Requirement } from "./catalog-dependency-inventory.js";
import { openImmutableCatalog } from "./catalog-verified-files.js";
import { registerProductionReferenceOrigin } from "./catalog-production-reference-origins.js";
import { withCatalogReferenceToken } from "./catalog-reference-control.js";
import { catalogReviewBinding } from "./catalog-read-store.js";
// Operator scripts load source readers while API routes load the built package.
// A single canonical issuer keeps opaque plan identity valid across that boundary.
import {
  CatalogUserWriteError,
  isPreparedDeckUserWrite,
  isPreparedDeckDeleteUserWrite,
  isPreparedCollectionUserWrite,
  isPreparedBinderCoverUserWrite,
  isPreparedNamedCollectionDeletionUserWrite,
  preparedNamedCollectionDeletionId,
  preparedNamedCollectionMergeSourceId,
  preparedDeckDeletionCollectionId,
  isPreparedNamedCollectionLifecycleUserWrite,
  type CatalogWriteStore,
} from "#catalog-user-writes";
import { drizzle } from "drizzle-orm/better-sqlite3";
import * as schema from "./schema.js";
import type { ProductionReferencePin } from "./catalog-production-mapping.js";
import { wishlistCoverFaces } from "./wishlist-schema.js";

const issuedReads = new WeakMap<
  CatalogReadLease,
  {
    userPath: string;
    components: ProductionMappingComponent[];
    composition: ProductionComposition;
    binding: ReturnType<typeof catalogReviewBinding>;
    connection: CatalogReadLease["connection"];
    art: OriginalArtMapping[];
    held(): void;
    acceptUserCommit(snapshot: ProductionActivationSnapshot, art: OriginalArtMapping[]): void;
  }
>();

/**
 * Small bounded identity snapshot for the retirement guard. V1 has no lifecycle
 * column and keeps its original behavior; an exact V2 facet is required before
 * any retirement projection is read. No inventory or per-card data is captured.
 */
function readNamedCollectionRetirementSnapshot(db: Database.Database): Map<string, string | null> | undefined {
  const facet = namedCollectionRetirementFacetState(db);
  if (facet === "malformed") throw new Error("Named collection retirement metadata is malformed");
  if (facet !== "exact") return undefined;
  return new Map(
    (
      db.prepare("SELECT id,retired_at FROM named_collections").all() as { id: string; retired_at: string | null }[]
    ).map((row) => [row.id, row.retired_at] as const),
  );
}

/**
 * Retirement-facet commit guard: identities are never hard-deleted and retirement may change only
 * through a frozen Core lifecycle plan. A genuine lifecycle plan may change at
 * most its one reviewed row; a new collection introduced by any plan must stay
 * active. This runs inside the exact writer transaction before commit.
 */
function assertNamedCollectionRetirementWrite(
  before: Map<string, string | null> | undefined,
  db: Database.Database,
  lifecycle: boolean,
): void {
  if (!before) return;
  const after = new Map(
    (
      db.prepare("SELECT id,retired_at FROM named_collections").all() as { id: string; retired_at: string | null }[]
    ).map((row) => [row.id, row.retired_at] as const),
  );
  let changed = 0;
  for (const [id, retiredAt] of before) {
    assert(after.has(id), "Named collection identity was deleted");
    if (after.get(id) !== retiredAt) changed++;
  }
  assert(
    lifecycle ? changed <= 1 : changed === 0,
    lifecycle
      ? "Lifecycle plan changed more than one collection retirement"
      : "Collection retirement changed without a frozen lifecycle plan",
  );
  for (const [id, retiredAt] of after)
    if (!before.has(id)) assert.equal(retiredAt, null, "New collection must be active");
}

/** Current candidate evidence is available only from a live core-issued response. */
export function productionCandidateFromRead(lease: CatalogReadLease, userPath: string) {
  const authority = issuedReads.get(lease);
  assert(
    authority && authority.userPath === userPath && authority.connection === lease.connection,
    "Expected core-issued production response authority",
  );
  authority.held();
  assert.deepEqual(catalogReviewBinding(lease), authority.binding, "Production response binding changed");
  const current = authority.components.find(
    (component) => component.generationId === authority.composition.currentGenerationId,
  );
  assert(current, "Current production component is missing");
  if (current.kind !== "candidate") return undefined;
  assertProductionCandidateLease(current.lease, current.manifest);
  assert.equal(current.manifest.source.snapshotId, lease.sourceSnapshotId, "Current candidate source changed");
  return { manifest: structuredClone(current.manifest), identity: { ...current.lease.identity } };
}

const candidateRegistration = z.strictObject({
  format: z.literal("mtg-tool-production-candidate-registration-v1"),
  path: z.string(),
  manifest: productionCandidateManifestSchema,
});
const identifier = z.string().min(1);
const validationKey = (snapshot: ProductionActivationSnapshot) =>
  JSON.stringify([
    snapshot.reference.referenceEpoch,
    snapshot.head.activeSetId,
    snapshot.head.sequence,
    snapshot.reference.gateRevision,
  ]);

export function resolvePresentationArt(
  sqlite: Database.Database,
  resolver: ReturnType<typeof createProductionMappingResolver>,
): OriginalArtMapping[] {
  const rows = sqlite
    .prepare(`SELECT DISTINCT artwork_printing_id printingId,artwork_face_index faceIndex
    FROM deck_presentations WHERE artwork_printing_id IS NOT NULL`)
    .all() as { printingId: string; faceIndex: number }[];
  // A binder cover is saved original art exactly like a deck presentation.
  if (sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collection_presentations'").get())
    rows.push(
      ...(sqlite
        .prepare(`SELECT DISTINCT cover_printing_id printingId,cover_face_index faceIndex
      FROM named_collection_presentations WHERE cover_printing_id IS NOT NULL`)
        .all() as { printingId: string; faceIndex: number }[]),
    );
  rows.push(...wishlistCoverFaces(sqlite));
  const unique = new Map(rows.map((row) => [JSON.stringify([row.printingId, row.faceIndex]), row]));
  return [...unique.values()].map((row) => ({
    ...row,
    generationId: resolver.resolve([{ family: "image", key: [row.printingId, row.faceIndex] }])[0]!.generationId,
  }));
}
function observeStage(
  input: ProductionLegacyReadStoreOptions,
  stage: Parameters<NonNullable<ProductionLegacyReadStoreOptions["onPerformanceStage"]>>[0],
  started: number,
) {
  try {
    input.onPerformanceStage?.(stage, performance.now() - started);
  } catch {
    // Diagnostic callbacks cannot authorize, interrupt or weaken a proof.
  }
}

type PrintingRegistryFact = {
  printing_id: string;
  oracle_id: string | null;
  oracle_id_state: string;
  oracle_id_reason: string | null;
};

/**
 * One set-based read for every printing's reviewed facts. A per-key `prepare` +
 * `SELECT` here dominated write preparation on the authored 5,735-row import.
 */
export function readPrintingRegistryFacts(
  sqlite: Database.Database,
  printings: readonly Pick<PrintingRegistryFact, "printing_id">[],
): Map<string, PrintingRegistryFact> {
  const facts = new Map<string, PrintingRegistryFact>();
  if (printings.length === 0) return facts;
  // 5,735 ids are ~230 KB, far below SQLITE_MAX_LENGTH, so one json_each array
  // keeps the whole lookup in a single statement.
  const rows = sqlite
    .prepare(
      `SELECT printing_id,oracle_id,oracle_id_state,oracle_id_reason FROM printings
      WHERE printing_id IN (SELECT value FROM json_each(?))`,
    )
    .all(JSON.stringify(printings.map((printing) => printing.printing_id))) as PrintingRegistryFact[];
  for (const row of rows) facts.set(row.printing_id, row);
  return facts;
}

type CatalogIdentityRow = Record<string, string | number | null>;

/**
 * Checks every reviewed registry identity against one set-based read, then
 * inserts the missing ones with one `json_each` statement. This replaces a
 * per-row `prepare` + `SELECT` (and optional insert).
 */
export function ensureCatalogIdentities(
  db: Database.Database,
  table: string,
  values: readonly object[],
  keys: readonly string[],
): void {
  if (values.length === 0) return;
  const rows = values as readonly CatalogIdentityRow[];
  const columns = Object.keys(rows[0]!);
  const unique = new Map<string, CatalogIdentityRow>();
  for (const row of rows) {
    const key = JSON.stringify(keys.map((column) => row[column]));
    const prior = unique.get(key);
    if (prior) assert.deepEqual(prior, row, "Conflicting local catalog identity");
    else unique.set(key, row);
  }
  const reviewed = [...unique.values()],
    payload = JSON.stringify(reviewed);
  const keyColumns = keys.map((column) => `json_extract(value,'$.${column}')`).join(","),
    selection =
      keys.length === 1
        ? `${keys[0]} IN (SELECT ${keyColumns} FROM json_each(?))`
        : `(${keys.join(",")}) IN (SELECT ${keyColumns} FROM json_each(?))`;
  // Read once and drop rows that already match, so an unchanged registry (the
  // normal import case) never runs the identity INSERT triggers.
  for (const existing of db.prepare(`SELECT * FROM ${table} WHERE ${selection}`).all(payload) as CatalogIdentityRow[]) {
    const key = JSON.stringify(keys.map((column) => existing[column])),
      row = unique.get(key);
    assert(row, "Conflicting local catalog identity");
    assert.deepEqual(existing, row, "Conflicting local catalog identity");
    unique.delete(key);
  }
  if (unique.size === 0) return;
  const missing = JSON.stringify([...unique.values()]);
  const inserted = db
    .prepare(
      `INSERT INTO ${table}(${columns.join(",")})
      SELECT ${columns.map((column) => `json_extract(value,'$.${column}')`).join(",")}
      FROM json_each(?) WHERE 1
      ON CONFLICT(${keys.join(",")}) DO NOTHING`,
    )
    .run(missing).changes;
  if (inserted === unique.size) return;
  // Only a racing writer could take a key after the locked lookup; verify it.
  for (const existing of db.prepare(`SELECT * FROM ${table} WHERE ${selection}`).all(missing) as CatalogIdentityRow[]) {
    const row = unique.get(JSON.stringify(keys.map((column) => existing[column])));
    assert(row, "Conflicting local catalog identity");
    assert.deepEqual(existing, row, "Conflicting local catalog identity");
  }
}
const registrySchema = z.strictObject({
  oracles: z.array(identifier),
  printings: z.array(
    z.strictObject({
      printing_id: identifier,
      oracle_id: identifier.nullable(),
      oracle_id_state: z.enum(["known", "unknown"]),
      oracle_id_reason: z.string().nullable(),
    }),
  ),
  finishes: z.array(z.strictObject({ printing_id: identifier, finish: identifier })),
  images: z.array(z.strictObject({ printing_id: identifier, face_index: z.number().int().safe().min(-1) })),
  sources: z
    .array(
      z.strictObject({
        source_snapshot_id: identifier,
        provider: identifier,
        feed: identifier,
        provider_updated_at: z.string().nullable(),
        provider_updated_state: z.enum(["known", "unknown"]),
        provider_updated_reason: z.string().nullable(),
        retrieved_at: identifier,
        content_sha256: identifier,
        source_schema: identifier,
      }),
    )
    .optional(),
});

/** One WAL snapshot and the entire guarded catalog closure per response. No application cutover is implied. */
export async function openProductionCompositionReadStore(
  input: ProductionLegacyReadStoreOptions,
): Promise<ProductionLegacyReadStore> {
  const userPath = resolve(input.userPath),
    root = dirname(userPath),
    controls = structuredClone(input.controls),
    receipt = structuredClone(input.legacy);
  assert.equal(input.userPath, userPath, "Production user path must be canonical and absolute");
  assert.equal(
    receipt.identity.path,
    join(root, "components", "legacy-catalog.sqlite"),
    "Legacy receipt is outside the production store",
  );
  const openStarted = performance.now();
  let owner: Database.Database;
  try {
    owner = new Database(userPath, { fileMustExist: true });
  } finally {
    observeStage(input, "reader-user-open", openStarted);
  }
  // Only the live runtime composition trusts a verified stamp; a failed background deep check blocks the store.
  const legacyCache = createLegacyCatalogCache(receipt, {
    stamps: fileCatalogVerificationStamps(receipt.identity.path, input.allowVerificationStamp),
    deferBackground: true,
    onStampResult: (matched) => {
      legacyStamp = matched === undefined ? "unavailable" : matched ? "matched" : "missed";
    },
    onDeepComplete: () => {
      verificationCompletedAt = new Date().toISOString();
    },
    onDeepFailure: (error) => {
      deepFailure = error;
      console.error("Catalog deep verification failed after startup; reads and writes are blocked", error);
    },
  });
  let legacyStamp = "cached";
  const candidateStamps = new Map<string, string>();
  const candidateCaches = new Map<string, ReturnType<typeof createProductionCandidateCache>>();
  let closed = false;
  let verificationStarted = false;
  let deepFailure: Error | undefined;
  let verificationCompletedAt: string | null = null;
  let validated: { key: string; art: OriginalArtMapping[] } | undefined;
  const release = (components: readonly ProductionMappingComponent[]) => {
    for (const component of components) component.lease.release();
  };
  function close() {
    if (closed) return;
    closed = true;
    try {
      owner.close();
    } finally {
      legacyCache.close();
      for (const cache of candidateCaches.values()) cache.close();
    }
  }
  async function acquireComponents(sqlite: Database.Database, composition: ProductionComposition) {
    const components: ProductionMappingComponent[] = [];
    try {
      for (const member of composition.members) {
        const memberStarted = performance.now();
        const row = sqlite
          .prepare("SELECT receipt_json,receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
          .get(member.generationId) as { receipt_json: string; receipt_sha256: string };
        const body: unknown = JSON.parse(row.receipt_json);
        assert.equal(catalogEvidenceSha256(body), member.receiptSha256, "Composition receipt changed");
        assert.equal(row.receipt_sha256, member.receiptSha256);
        if (member.generationId === "legacy-baseline") {
          assert.deepEqual(
            body,
            legacyCatalogRegistrationReceipt(receipt),
            "Legacy registration differs from initializer authority",
          );
          components.push({
            kind: "legacy",
            generationId: "legacy-baseline",
            receipt,
            lease: await legacyCache.acquire(receipt.identity),
          });
        } else {
          const registration = candidateRegistration.parse(body);
          assert.equal(JSON.stringify(registration), row.receipt_json, "Noncanonical candidate registration");
          assert.equal(registration.manifest.generationId, member.generationId, "Candidate member identity changed");
          assert.equal(
            registration.path,
            `components/${member.generationId}/catalog.sqlite`,
            "Candidate registration path is outside its owned member",
          );
          let cache = candidateCaches.get(member.receiptSha256);
          if (!cache) {
            const path = join(root, registration.path),
              stamps = fileCatalogVerificationStamps(path, cleanupCatalogStampTemps(path));
            cache = createProductionCandidateCache(registration.manifest, {
              stamps,
              deferBackground: !verificationStarted,
              onStampResult: (matched) => {
                candidateStamps.set(
                  member.generationId,
                  matched === undefined ? "unavailable" : matched ? "matched" : "missed",
                );
              },
              onDeepComplete: () => {
                verificationCompletedAt = new Date().toISOString();
              },
              onDeepFailure: (error) => {
                deepFailure = error;
                console.error("Catalog deep verification failed after startup; reads and writes are blocked", error);
              },
            });
            candidateCaches.set(member.receiptSha256, cache);
          }
          components.push({
            kind: "candidate",
            generationId: member.generationId,
            manifest: registration.manifest,
            lease: await cache.acquire(
              productionCandidateIdentity(join(root, "components", member.generationId), registration.manifest),
            ),
          });
        }
        observeStage(
          input,
          `component-${member.generationId}-stamp-${member.generationId === "legacy-baseline" ? legacyStamp : (candidateStamps.get(member.generationId) ?? "cached")}`,
          memberStarted,
        );
        if (member.generationId === "legacy-baseline") legacyStamp = "cached";
        else candidateStamps.set(member.generationId, "cached");
        assert(!closed, "Production catalog store closed during acquisition");
      }
      return components;
    } catch (error) {
      release(components);
      throw error;
    }
  }
  try {
    const validationStarted = performance.now();
    try {
      validateCatalogReferenceControl(
        owner,
        controls,
        productionCompositionExtensionFor(owner),
        input.startupValidation,
      );
    } finally {
      observeStage(input, "reader-user-validation", validationStarted);
    }
    const schemaVersion = owner.pragma("schema_version", { simple: true });
    const store: ProductionLegacyReadStore = {
      async acquire(): Promise<CatalogReadLease> {
        assert(!closed, "Production catalog read store is closed");
        assert(!deepFailure, "Catalog failed deep verification after startup; restore or rebuild it");
        const sqlite = new Database(userPath, { readonly: true, fileMustExist: true });
        let components: ProductionMappingComponent[] = [];
        try {
          sqlite.function("catalog_gate_authorized", () => 0);
          sqlite.function("catalog_activation_authorized", () => 0);
          sqlite.pragma("foreign_keys=ON");
          sqlite.pragma("query_only=ON");
          sqlite.exec("BEGIN");
          // Capture the user head before any asynchronous verification/acquisition.
          const snapshot = readProductionActivationSnapshot(sqlite);
          assert.equal(snapshot.reference.storeId, controls.storeId, "Production user store identity changed");
          assert.equal(
            sqlite.pragma("schema_version", { simple: true }),
            schemaVersion,
            "Production user schema changed since startup",
          );
          if (snapshot.head.state !== "healthy") throw new ProductionStoreUnhealthyError(snapshot.head.state);
          if (snapshot.reference.gateState !== "healthy")
            throw new ProductionStoreUnhealthyError(snapshot.reference.gateState, "Catalog writer gate");
          const composition = readProductionComposition(sqlite, snapshot.head.activeSetId!);
          const componentsStarted = performance.now();
          components = await acquireComponents(sqlite, composition);
          observeStage(input, "components", componentsStarted);
          const set = sqlite
            .prepare("SELECT source_snapshot_id FROM catalog_dependency_sets WHERE set_id=?")
            .get(snapshot.head.activeSetId!) as { source_snapshot_id: string };
          const key = validationKey(snapshot);
          let art: OriginalArtMapping[];
          if (validated?.key === key) art = validated.art;
          else {
            if (!validated) {
              const pairsStarted = performance.now();
              await verifyProductionComponentPairs(components.map((component) => component.lease));
              observeStage(input, "component-pairs", pairsStarted);
            }
            const sourceMismatch = "User catalog source provenance differs from verified catalog";
            const references = productionCompositionReferences(sqlite, composition, sourceMismatch);
            const resolver = createProductionMappingResolver({ components, ...composition, ...references });
            try {
              const captureStarted = performance.now();
              let mappingDuration = 0;
              // Startup needs coverage and resolved keys, without the activation snapshot's
              // canonical fingerprints, sorted reference rows or retained mapping evidence.
              const keys = new Map<string, Pick<Requirement, "family" | "key">>();
              const verifyKeys = () => {
                const started = performance.now();
                const batch = [...keys.values()];
                const proofs = resolver.resolve(batch);
                assert.equal(proofs.length, batch.length, "Resolver did not prove every reference key exactly once");
                batch.forEach((key, index) =>
                  assert.deepEqual(
                    { family: proofs[index]!.family, key: proofs[index]!.key },
                    key,
                    "Resolver proved a different reference key",
                  ),
                );
                keys.clear();
                mappingDuration += performance.now() - started;
              };
              scanCatalogReferences(sqlite, productionCompositionInventoryMetadataFor(sqlite), (family, key) => {
                if (key.some((value) => value === null)) return;
                keys.set(JSON.stringify([family, key]), { family, key: key as Requirement["key"] });
                if (keys.size === 32768) verifyKeys();
              });
              verifyKeys();
              observeStage(input, "reference-capture", captureStarted + mappingDuration);
              observeStage(input, "reference-mapping", performance.now() - mappingDuration);
              // Resolve original sources individually: new candidate sources need not be installed user references.
              for (const source of sqlite
                .prepare("SELECT * FROM catalog_sources ORDER BY source_snapshot_id")
                .iterate() as Iterable<Record<string, unknown>>) {
                if (references.retiredSources.has(String(source.source_snapshot_id))) continue;
                const proof = resolver.resolve([{ family: "source", key: [String(source.source_snapshot_id)] }])[0]!;
                const catalog = openImmutableCatalog(
                  components.find((component) => component.generationId === proof.generationId)!.lease,
                );
                try {
                  const actual = catalog.sqlite
                    .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
                    provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots WHERE id=?`)
                    .get(source.source_snapshot_id);
                  assert.deepEqual(actual, source, sourceMismatch);
                } finally {
                  catalog.close();
                }
              }
              const current = components.find(
                (component) => component.generationId === composition.currentGenerationId,
              )!;
              if (current.kind === "candidate")
                assert.equal(
                  set.source_snapshot_id,
                  current.manifest.source.snapshotId,
                  "Active candidate source changed",
                );
              else {
                const catalog = openImmutableCatalog(current.lease);
                try {
                  assert(
                    catalog.sqlite
                      .prepare("SELECT 1 FROM legacy_catalog_heads WHERE source_snapshot_id=?")
                      .get(set.source_snapshot_id),
                    "Active legacy source changed",
                  );
                } finally {
                  catalog.close();
                }
              }
              art = resolvePresentationArt(sqlite, resolver);
              input.onInventoryValidation?.();
              validated = { key, art };
            } finally {
              resolver.close();
            }
          }
          const order = [composition.currentGenerationId, ...composition.historicalFallbackOrder];
          let connection: CatalogReadLease["connection"] | undefined;
          let released = false;
          const getConnection = () => {
            assert(!released, "Production response lease is released");
            assert(sqlite.open, "Production response connection is closed");
            if (connection) return connection;
            const projectionStarted = performance.now();
            connection = createGuardedCatalogReadView(
              sqlite,
              order.map((id) => {
                const component = components.find((value) => value.generationId === id)!;
                return {
                  generationId: id,
                  path: component.lease.identity.path,
                  lease: component.lease,
                  sourceSnapshotIds:
                    component.kind === "legacy"
                      ? component.receipt.sourceSnapshotIds
                      : [component.manifest.source.snapshotId],
                };
              }),
              set.source_snapshot_id,
              art,
            );
            bindCatalogSnapshotMemo(
              connection,
              owner,
              JSON.stringify([snapshot.head.sequence, snapshot.head.activeSetId, set.source_snapshot_id, order]),
            );
            observeStage(input, "projection", projectionStarted);
            return connection;
          };
          const lease: CatalogReadLease = {
            get connection() {
              return getConnection();
            },
            storeId: controls.storeId,
            generationId: composition.currentGenerationId,
            dependencySetId: snapshot.head.activeSetId!,
            activationSequence: snapshot.head.sequence,
            referenceEpoch: snapshot.reference.referenceEpoch,
            gateRevision: snapshot.reference.gateRevision,
            sourceSnapshotId: set.source_snapshot_id,
            retainedGenerationIds: Object.freeze(order),
            release() {
              if (released) return;
              released = true;
              try {
                if (sqlite.open) sqlite.close();
              } finally {
                release(components);
              }
            },
          };
          issuedReads.set(lease, {
            userPath,
            components,
            composition,
            binding: catalogReviewBinding(lease),
            get connection() {
              return getConnection();
            },
            art: structuredClone(art),
            held() {
              assert(!released && sqlite.open, "Production response lease is released");
              for (const component of components) component.lease.assertHeld();
            },
            acceptUserCommit(committed, committedArt) {
              // Only promote this reader's exact already-validated predecessor.
              // Any later/outside write changes the key and receives a full scan.
              if (!closed && validated?.key === key) validated = { key: validationKey(committed), art: committedArt };
            },
          });
          return lease;
        } catch (error) {
          try {
            if (sqlite.open) sqlite.close();
          } finally {
            release(components);
          }
          throw error;
        }
      },
      verificationStatus() {
        const running =
          legacyCache.verificationRunning() ||
          [...candidateCaches.values()].some((cache) => cache.verificationRunning());
        return {
          state: deepFailure ? "failed" : running ? "running" : "verified",
          completedAt: verificationCompletedAt,
        };
      },
      verifiedCatalogKeys() {
        return [legacyCache, ...candidateCaches.values()].flatMap((cache) => cache.verifiedKeys());
      },
      startVerification() {
        verificationStarted = true;
        legacyCache.startBackground();
        for (const cache of candidateCaches.values()) cache.startBackground();
      },
      stopVerification() {
        // An API close must not permanently close a store its owner may reuse.
        legacyCache.stopBackground();
        for (const cache of candidateCaches.values()) cache.stopBackground();
      },
      async verifyNow() {
        assert(!deepFailure, "Catalog failed verification; restore or rebuild it");
        await Promise.all([
          legacyCache.verifyNow(),
          ...[...candidateCaches.values()].map((cache) => cache.verifyNow()),
        ]);
      },
      async warm() {
        const lease = await store.acquire();
        lease.release();
      },
      close,
    };
    // Verify every active component and prove the complete read view can open before serving any route.
    const initial = await store.acquire();
    try {
      void initial.connection;
    } finally {
      initial.release();
    }
    return store;
  } catch (error) {
    close();
    throw error;
  }
}

/** A cover-changing write must re-resolve art; a name/accent edit must not scan it. */
export function productionWriteReusesPresentationArt(
  preparedCollection: boolean,
  coverArtChanged: boolean,
  preparedBinderDeletion: boolean,
): boolean {
  return (preparedCollection && !coverArtChanged) || preparedBinderDeletion;
}

/** Uses core-issued response authority and validates new dependencies before entering the guarded writer transaction. */
export function openProductionCompositionWriteStore(
  input: ProductionLegacyReadStoreOptions,
): CatalogWriteStore & { close(): void } {
  const userPath = resolve(input.userPath),
    controls = structuredClone(input.controls);
  assert.equal(userPath, input.userPath, "Production user path must be canonical and absolute");
  const openStarted = performance.now();
  let db: Database.Database;
  try {
    db = new Database(userPath, { fileMustExist: true });
  } finally {
    observeStage(input, "writer-user-open", openStarted);
  }
  let closed = false;
  try {
    const validationStarted = performance.now();
    try {
      validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db), input.startupValidation);
    } finally {
      observeStage(input, "writer-user-validation", validationStarted);
    }
  } catch (error) {
    db.close();
    throw error;
  }
  const schemaVersion = db.pragma("schema_version", { simple: true });
  return {
    async apply(lease, plan) {
      let workError: unknown;
      let workFailed = false;
      let resolver: ReturnType<typeof createProductionMappingResolver> | undefined;
      const preparationStarted = performance.now();
      try {
        assert(!closed, "Production catalog writer is closed");
        const authority = issuedReads.get(lease);
        assert(
          authority && authority.userPath === userPath && authority.connection === lease.connection,
          "Expected core-issued production response authority",
        );
        authority.held();
        assert.deepEqual(catalogReviewBinding(lease), authority.binding, "Production response binding changed");
        assert.equal(
          db.pragma("schema_version", { simple: true }),
          schemaVersion,
          "Production user schema changed since startup",
        );
        const snapshot = readProductionActivationSnapshot(db);
        assert.equal(snapshot.head.state, "healthy", "Catalog-dependent writers are gated");
        const set = db
          .prepare("SELECT generation_id,source_snapshot_id FROM catalog_dependency_sets WHERE set_id=?")
          .get(snapshot.head.activeSetId!) as { generation_id: string; source_snapshot_id: string };
        assert.deepEqual(
          {
            version: 1,
            storeId: snapshot.reference.storeId,
            generationId: set.generation_id,
            dependencySetId: snapshot.head.activeSetId,
            activationSequence: snapshot.head.sequence,
            referenceEpoch: snapshot.reference.referenceEpoch,
            gateRevision: snapshot.reference.gateRevision,
            sourceSnapshotId: set.source_snapshot_id,
          },
          authority.binding,
          "Stale catalog user-write review",
        );
        const registry = registrySchema.parse(structuredClone(plan.registry));
        const pinsStarted = performance.now();
        const sourceMismatch = "Source registry differs from guarded provenance";
        const { referencePins: pins, retiredSources } = productionCompositionReferences(
          db,
          authority.composition,
          sourceMismatch,
        );
        observeStage(input, "write-reference-pins", pinsStarted);
        const preparedDeck = isPreparedDeckUserWrite(plan, lease.connection);
        const preparedDelete = isPreparedDeckDeleteUserWrite(plan, lease.connection);
        const preparedCollection = isPreparedCollectionUserWrite(plan, lease.connection);
        const preparedLifecycle = isPreparedNamedCollectionLifecycleUserWrite(plan, lease.connection);
        const preparedBinderDeletion = isPreparedNamedCollectionDeletionUserWrite(plan, lease.connection);
        const mergeSourceId = preparedNamedCollectionMergeSourceId(plan, lease.connection);
        if (preparedLifecycle)
          assert(
            Object.values(registry).every((rows) => rows.length === 0),
            "Lifecycle metadata writes cannot introduce catalog references",
          );
        const additions: ProductionReferencePin[] = [];
        const referenceIdentityExists = {
          image: db.prepare("SELECT 1 FROM catalog_image_identities WHERE printing_id=? AND face_index=?"),
          source: db.prepare("SELECT 1 FROM catalog_sources WHERE source_snapshot_id=?"),
        } as const;
        const catalogProjection = {
          image: lease.connection.sqlite.prepare("SELECT * FROM printing_images WHERE printing_id=? AND face_index=?"),
          source: lease.connection.sqlite.prepare("SELECT * FROM source_snapshots WHERE id=?"),
        } as const;
        for (const [family, rows, table, columns] of [
          ["image", registry.images, "catalog_image_identities", ["printing_id", "face_index"]],
          ["source", registry.sources ?? [], "catalog_sources", ["source_snapshot_id"]],
        ] as const) {
          for (const value of rows) {
            const row = value as unknown as Record<string, string | number | null>;
            const key = columns.map((column) => row[column]!) as (string | number)[];
            if (referenceIdentityExists[family].get(...key)) continue;
            const catalogTable = family === "image" ? "printing_images" : "source_snapshots";
            const catalogColumns = family === "image" ? columns : ["id"];
            const projected = catalogProjection[family].get(...key) as Record<string, unknown> | undefined;
            assert(projected, "Unknown new reference origin");
            const origin = authority.components.find((component) => {
              const catalog = openImmutableCatalog(component.lease);
              try {
                const actual = catalog.sqlite
                  .prepare(
                    `SELECT * FROM ${catalogTable} WHERE ${catalogColumns.map((column) => `${column}=?`).join(" AND ")}`,
                  )
                  .get(...key) as Record<string, unknown> | undefined;
                if (!actual) return false;
                // Source status is a control-plane projection, not part of immutable provenance.
                return Object.entries(actual).every(
                  ([column, content]) => column === "status" || projected[column] === content,
                );
              } finally {
                catalog.close();
              }
            });
            assert(origin, "Projected reference lacks guarded origin evidence");
            const pin: ProductionReferencePin = { family, key, generationId: origin.generationId };
            const prior = pins.find(
              (value) => value.family === family && JSON.stringify(value.key) === JSON.stringify(key),
            );
            assert(
              !prior || prior.generationId === pin.generationId,
              "New reference conflicts with its reviewed origin",
            );
            if (!prior) pins.push(pin);
            additions.push(pin);
          }
        }
        if (preparedDelete || preparedBinderDeletion || mergeSourceId !== undefined)
          assert(
            Object.values(registry).every((rows) => rows.length === 0),
            "Deletion and merge cannot add references",
          );
        else {
          const resolverStarted = performance.now();
          resolver = createProductionMappingResolver({
            components: authority.components,
            ...authority.composition,
            referencePins: pins,
            retiredSources,
          });
          observeStage(input, "write-mapping-resolver", resolverStarted);
        }
        // Prove every key in one call under the same held native leases; resolve()
        // brackets that single pass with its before/after lease proof.
        const dependencies: Pick<Requirement, "family" | "key">[] = [];
        for (const oracle of registry.oracles) dependencies.push({ family: "oracle", key: [oracle] });
        const printingFacts = readPrintingRegistryFacts(lease.connection.sqlite, registry.printings);
        for (const printing of registry.printings) {
          dependencies.push({ family: "printing", key: [printing.printing_id] });
          assert.deepEqual(
            printingFacts.get(printing.printing_id),
            printing,
            "Printing registry differs from reviewed facts",
          );
          if (printing.oracle_id !== null)
            dependencies.push({ family: "printing-oracle", key: [printing.printing_id, printing.oracle_id] });
        }
        for (const row of registry.finishes)
          dependencies.push({ family: "finish", key: [row.printing_id, row.finish] });
        for (const row of registry.images)
          dependencies.push({ family: "image", key: [row.printing_id, row.face_index] });
        if (dependencies.length > 0) resolver!.resolve(dependencies);
        for (const source of registry.sources ?? []) {
          // Its stored row is proven above, and ensureCatalogIdentities refuses a registry row that differs from it.
          if (retiredSources.has(source.source_snapshot_id)) continue;
          const proof = resolver!.resolve([{ family: "source", key: [source.source_snapshot_id] }])[0]!;
          const catalog: ReturnType<typeof openImmutableCatalog> = openImmutableCatalog(
            authority.components.find((component) => component.generationId === proof.generationId)!.lease,
          );
          try {
            assert.deepEqual(
              catalog.sqlite
                .prepare(`SELECT id source_snapshot_id,provider,feed,provider_updated_at,provider_updated_state,
              provider_updated_reason,retrieved_at,content_sha256,source_schema FROM source_snapshots WHERE id=?`)
                .get(source.source_snapshot_id),
              source,
              sourceMismatch,
            );
          } finally {
            catalog.close();
          }
        }
        observeStage(input, "write-preparation", preparationStarted);
        const transactionStarted = performance.now();
        let dependencyCommit: { snapshot: ProductionActivationSnapshot; art: OriginalArtMapping[] } | undefined;
        const result = withCatalogReferenceToken(db, snapshot.reference, () => {
          assert.deepEqual(readProductionActivationSnapshot(db), snapshot, "Stale catalog activation token");
          authority.held();
          ensureCatalogIdentities(
            db,
            "catalog_oracle_identities",
            registry.oracles.map((oracle_id) => ({ oracle_id })),
            ["oracle_id"],
          );
          ensureCatalogIdentities(db, "catalog_printing_identities", registry.printings, ["printing_id"]);
          ensureCatalogIdentities(db, "catalog_finish_identities", registry.finishes, ["printing_id", "finish"]);
          ensureCatalogIdentities(db, "catalog_image_identities", registry.images, ["printing_id", "face_index"]);
          ensureCatalogIdentities(db, "catalog_sources", registry.sources ?? [], ["source_snapshot_id"]);
          for (const pin of additions) registerProductionReferenceOrigin(db, pin);
          try {
            const namedRetirementBefore = readNamedCollectionRetirementSnapshot(db);
            const facetIdentitiesBefore =
              !namedRetirementBefore &&
              db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='registered_decks'").get()
                ? db
                    .prepare<[], { id: string; source_namespace: string }>(
                      "SELECT * FROM named_collections ORDER BY id",
                    )
                    .all()
                : undefined;
            const readMergeHeads =
              mergeSourceId === undefined
                ? undefined
                : db.prepare<[], { source_namespace: string; active_snapshot_id: string }>(
                    "SELECT * FROM collection_source_heads ORDER BY source_namespace",
                  );
            const mergeHeadsBefore = readMergeHeads?.all();
            if (preparedLifecycle)
              assert(namedRetirementBefore, "Lifecycle metadata plan requires the exact V2 retirement facet");
            let applied: ReturnType<typeof plan.apply>;
            applied = plan.apply({
              sqlite: db,
              db: drizzle(db, { schema }),
              close() {
                throw new Error("Transaction owns user connection");
              },
            });
            const coverArtChanged = preparedCollection && isPreparedBinderCoverUserWrite(plan, lease.connection);
            assertNamedCollectionRetirementWrite(namedRetirementBefore, db, preparedLifecycle);
            if (facetIdentitiesBefore) {
              const after = db.prepare("SELECT * FROM named_collections ORDER BY id").all() as { id: string }[];
              const deletedId =
                mergeSourceId ??
                preparedNamedCollectionDeletionId(plan, lease.connection) ??
                preparedDeckDeletionCollectionId(plan, lease.connection);
              if (deletedId !== undefined) {
                assert(
                  facetIdentitiesBefore.some((row) => row.id === deletedId),
                  "Reviewed collection is absent",
                );
                assert.deepEqual(
                  after,
                  facetIdentitiesBefore.filter((row) => row.id !== deletedId),
                  "Deletion changed identities beyond its reviewed collection",
                );
              } else {
                const afterIds = new Set(after.map((row) => row.id));
                assert(
                  facetIdentitiesBefore.every((row) => afterIds.has(row.id)),
                  "Named collection identity deleted without a frozen deletion plan",
                );
              }
            }
            if (readMergeHeads && mergeHeadsBefore) {
              const report = namedCollectionMergeResponseSchema.parse(applied);
              assert.equal(report.sourceId, mergeSourceId, "Merge deleted a different source");
              const source = facetIdentitiesBefore?.find((row) => row.id === mergeSourceId);
              const destination = facetIdentitiesBefore?.find((row) => row.id === report.destinationId);
              assert(source && destination && source !== destination, "Merge needs two reviewed identities");
              const previousDestination = mergeHeadsBefore.find(
                (head) => head.source_namespace === destination.source_namespace,
              );
              assert(
                previousDestination && previousDestination.active_snapshot_id !== report.destinationSnapshotId,
                "Merge must advance the destination head",
              );
              assert(
                db
                  .prepare(`SELECT 1 FROM collection_snapshots
                  WHERE id = ? AND source_namespace = ? AND previous_snapshot_id = ?`)
                  .get(
                    report.destinationSnapshotId,
                    destination.source_namespace,
                    previousDestination.active_snapshot_id,
                  ),
                "Merge destination snapshot must extend its reviewed history",
              );
              assert.deepEqual(
                readMergeHeads.all(),
                mergeHeadsBefore
                  .filter((head) => head.source_namespace !== source.source_namespace)
                  .map((head) =>
                    head === previousDestination ? { ...head, active_snapshot_id: report.destinationSnapshotId } : head,
                  ),
                "Merge changed heads beyond its source and destination",
              );
            }
            assert.equal(
              db.pragma("schema_version", { simple: true }),
              schemaVersion,
              "Production user schema changed during user write",
            );
            const postcheckStarted = performance.now();
            if (preparedDeck || preparedCollection || preparedBinderDeletion || mergeSourceId !== undefined) {
              // Registry additions were resolved under held native authority above.
              // Sealed import/deck callbacks introduce only these proved references;
              // imports append history without changing deck artwork. Verify the
              // final schema/head/gate/closure and native authority before commit.
              assert.equal(
                db.pragma("schema_version", { simple: true }),
                schemaVersion,
                "Production user schema changed during prepared user write",
              );
              const committed = readProductionActivationSnapshot(db);
              assert.deepEqual(committed.head, snapshot.head, "Stale catalog activation token");
              assert.deepEqual(
                { ...committed.reference, referenceEpoch: snapshot.reference.referenceEpoch },
                snapshot.reference,
                "Stale catalog gate token",
              );
              assert.deepEqual(
                readProductionComposition(db, committed.head.activeSetId!),
                authority.composition,
                "Production composition changed during prepared user write",
              );
              authority.held();
              const art = productionWriteReusesPresentationArt(
                preparedCollection,
                coverArtChanged,
                preparedBinderDeletion || mergeSourceId !== undefined,
              )
                ? authority.art
                : preparedDelete
                  ? (
                      db
                        .prepare(`SELECT DISTINCT artwork_printing_id printingId,artwork_face_index faceIndex
                    FROM deck_presentations WHERE artwork_printing_id IS NOT NULL`)
                        .all() as { printingId: string; faceIndex: number }[]
                    ).map((row) => {
                      const prior = authority.art.find(
                        (value) => value.printingId === row.printingId && value.faceIndex === row.faceIndex,
                      );
                      assert(prior, "Deletion cannot introduce new artwork");
                      return { ...prior };
                    })
                  : resolvePresentationArt(db, resolver!);
              dependencyCommit = { snapshot: committed, art };
            }
            observeStage(input, "write-postcheck", postcheckStarted);
            return applied;
          } catch (error) {
            workFailed = true;
            workError = error;
            throw error;
          }
        });
        // The synchronous transaction has successfully committed. No callback or
        // await may intervene between commit and this process-local handoff.
        if (dependencyCommit) authority.acceptUserCommit(dependencyCommit.snapshot, dependencyCommit.art);
        observeStage(input, "write-transaction", transactionStarted);
        return result;
      } catch (error) {
        if (workFailed) throw workError;
        if (error instanceof Error && error.message.includes("Stale"))
          throw new CatalogUserWriteError("Catalog or user state changed after preview; review again", 409);
        throw new CatalogUserWriteError("Catalog write unavailable; verification or recovery required", 503, {
          cause: error,
        });
      } finally {
        resolver?.close();
      }
    },
    close() {
      if (closed) return;
      closed = true;
      db.close();
    },
  };
}
