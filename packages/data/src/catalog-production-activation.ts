import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, resolve } from "node:path";
import Database from "better-sqlite3";
import { z } from "zod";
import {
  appendCompactEvidence,
  appendCompactEvidenceRetirement,
  compactEvidenceTables,
  compactEvidenceTablesV3,
  compactEvidenceVersion,
  installCompactEvidence,
  readCompactEvidence,
  readCompactEvidenceRetirement,
  type StoredDependencyEvidence,
  validateCompactEvidence,
} from "./catalog-compact-evidence.js";
import { createCatalogDependencyResolver } from "./catalog-dependency-resolver.js";
import { catalogEvidenceSha256 } from "./catalog-evidence-hash.js";
import {
  assertLegacyCatalogLease,
  catalogSequencesSha256,
  catalogTableDigest,
  type LegacyCatalogReceipt,
  legacyCatalogRegistrationReceipt,
} from "./catalog-legacy-component.js";
import {
  assertProductionCandidateLease,
  type ProductionCandidateManifest,
  productionCandidateSourceRow,
} from "./catalog-production-candidate.js";
import {
  createProductionMappingResolver,
  type ProductionMappingComponent,
  type ProductionReferencePin,
  productionSourceColumns,
} from "./catalog-production-mapping.js";
import {
  installProductionReferenceOrigins,
  productionReferenceOriginsTable,
  readProductionReferencePins,
  validateProductionReferenceOrigins,
} from "./catalog-production-reference-origins.js";
import {
  type CatalogControlExtension,
  type CatalogReferenceControlIdentity,
  type CatalogReferenceToken,
  catalogSchemaSha256,
  changeCatalogWriterGate,
  convertedUserMetadataTables,
  maximumCatalogCounter,
  readCatalogReferenceToken,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "./catalog-reference-control.js";
import { captureCatalogReferenceSnapshot } from "./catalog-reference-snapshot.js";
import { openImmutableCatalog, type VerifiedCatalogFileLease } from "./catalog-verified-files.js";
import { commanderFactsTables, installCommanderFactsSchema } from "./commander-facts-store.js";
import { addDeckEntryCategorySql } from "./deck-entry-category-schema.js";
import { addDeckVersionChecksSql, hasDeckVersionChecksTable } from "./deck-version-checks-schema.js";
import { addTradesSql, hasTradesTable } from "./trades-schema.js";
import { addDeckVersionTokensSql } from "./deck-version-tokens-schema.js";
import { addInventoryLotFlagsSql, addMergedProxyStateSql } from "./lot-proxy-status.js";
import {
  hasBinderPresentationFacet,
  hasNamedCollectionRetirementFacet,
  installNamedCollectionRetirementSchema,
  installNamedCollectionSchema,
  namedCollectionPresentationTables,
  namedCollectionTables,
  validateNamedCollectionRetirementRows,
  validateNamedCollectionRows,
} from "./named-collection-schema.js";
import {
  hasRegisteredDeckFacet,
  installRegisteredDeckSchema,
  registeredDeckTables,
  validateRegisteredDeckRows,
} from "./registered-decks-schema.js";
import { hasWishlistFacet, wishlistTablesFor, withWishlistFacet } from "./wishlist-schema.js";

const productionActivationTables = [
  "catalog_store_components",
  "catalog_dependency_sets",
  "catalog_dependency_mappings",
  "catalog_activation_jobs",
  "catalog_activation_control",
] as const;
export const productionInventoryMetadata = [
  ...convertedUserMetadataTables,
  "catalog_store_metadata",
  "catalog_reference_control",
  ...productionActivationTables,
] as const;
const hash = catalogEvidenceSha256;
const permissions = new WeakMap<Database.Database, { allowed: boolean }>();
interface ProductionActivationHead {
  sequence: string;
  activeSetId: string | null;
  previousSetId: string | null;
  jobId: string | null;
  switchedReferenceEpoch: string;
  state: "unselected" | "pending-smoke" | "healthy" | "blocked";
}
interface SetRow {
  set_id: string;
  generation_id: string;
  source_snapshot_id: string;
  reference_epoch: string;
  inventory_sha256: string;
  mappings_sha256: string;
  mappings_count: number;
}
interface JobRow {
  job_id: string;
  set_id: string;
  revision: bigint;
  state: string;
  expected_json: string;
  diagnostic: string | null;
}
export interface ProductionActivationSnapshot {
  reference: CatalogReferenceToken;
  head: ProductionActivationHead;
}
/** Opaque, process-local preparation result. Restart recovery uses persisted pending control instead. */
export interface PreparedProductionActivation {
  readonly jobId: string;
  readonly setId: string;
}
interface Preparation {
  snapshot: ProductionActivationSnapshot;
  assertHeld(): void;
}
const preparations = new WeakMap<object, Preparation>();

const compositionFormat = "mtg-tool-catalog-composition-v1";
const compositionTables = [
  "catalog_composition_schema",
  "catalog_set_compositions",
  productionReferenceOriginsTable,
] as const;
const productionCompositionInventoryMetadata = [...productionInventoryMetadata, ...compositionTables] as const;
const hasProductionTable = (db: Database.Database, name: string) =>
  Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name));
export function productionCompositionInventoryMetadataFor(db: Database.Database): readonly string[] {
  return [
    ...productionCompositionInventoryMetadata.filter(
      (name) => !hasProductionTable(db, "catalog_dependency_storage") || name !== "catalog_dependency_mappings",
    ),
    ...(hasProductionTable(db, "catalog_dependency_storage") ? compactTablesFor(db) : []),
    ...(hasProductionTable(db, "commander_fact_snapshots") ? commanderFactsTables : []),
    ...(hasProductionTable(db, "named_collections") ? namedCollectionTables : []),
    ...(hasBinderPresentationFacet(db) ? namedCollectionPresentationTables : []),
    ...(hasRegisteredDeckFacet(db) ? registeredDeckTables : []),
    ...(hasDeckVersionChecksTable(db) ? ["deck_version_checks"] : []),
    ...(hasTradesTable(db) ? ["trades"] : []),
  ];
}
/** Facet dispatch is followed by exact independently pinned schema validation. */
export function productionCompositionExtensionFor(db: Database.Database): CatalogControlExtension {
  const facts = hasProductionTable(db, "commander_fact_snapshots");
  const named = hasProductionTable(db, "named_collections");
  const namedRetirement = named && hasNamedCollectionRetirementFacet(db);
  const registeredDecks = hasRegisteredDeckFacet(db);
  let base: CatalogControlExtension;
  if (registeredDecks) {
    assert(named, "Registered decks require named collections");
    assert(!namedRetirement, "Registered decks do not support the named-collection retirement facet");
    base = facts ? productionRegisteredDecksFactsExtension : productionRegisteredDecksExtension;
  } else
    base = named
      ? facts
        ? namedRetirement
          ? productionNamedCollectionsFactsRetirementExtension
          : productionNamedCollectionsFactsExtension
        : namedRetirement
          ? productionNamedCollectionsRetirementExtension
          : productionNamedCollectionsExtension
      : facts
        ? productionCommanderFactsExtension
        : productionCompositionExtension;
  // The fresh named-collection extension owns the presentation table; a store
  // from before that facet keeps its exact pinned schema and validates without it.
  const presented = hasBinderPresentationFacet(db) ? base : withoutBinderPresentationFacet(base);
  const wishlist = hasWishlistFacet(db) ? withWishlistFacet(presented, wishlistTablesFor(db)) : presented;
  const checked = hasDeckVersionChecksTable(db) ? withDeckVersionChecks(wishlist) : wishlist;
  const faceted = hasTradesTable(db) ? withTrades(checked) : checked;
  return hasProductionTable(db, "catalog_dependency_storage")
    ? compactProductionExtension(faceted, compactEvidenceVersion(db))
    : faceted;
}
function withoutBinderPresentationFacet(base: CatalogControlExtension): CatalogControlExtension {
  return {
    ...base,
    tables: base.tables.filter((name) => !namedCollectionPresentationTables.some((table) => table === name)),
  };
}
function compactTablesFor(db: Database.Database): readonly string[] {
  return compactEvidenceVersion(db) === 3 ? compactEvidenceTablesV3 : compactEvidenceTables;
}
/** Fresh-store installation reuses this wrapper; existing stores reach it through the facet dispatch above. */
export function compactProductionExtension(base: CatalogControlExtension, version: 2 | 3): CatalogControlExtension {
  return {
    tables: [
      ...base.tables.filter((name) => name !== "catalog_dependency_mappings"),
      ...(version === 3 ? compactEvidenceTablesV3 : compactEvidenceTables),
    ],
    install(db) {
      base.install(db);
      assert.equal(
        (db.prepare("SELECT count(*) n FROM catalog_dependency_mappings").get() as { n: number }).n,
        0,
        "Expected an empty compiled control template",
      );
      db.exec("DROP TABLE catalog_dependency_mappings");
      installCompactEvidence(db, version);
    },
    validate(db) {
      base.validate(db);
      validateCompactEvidence(db);
      if (version === 3) {
        for (const row of db
          .prepare("SELECT set_id FROM catalog_dependency_retirements ORDER BY set_id")
          .iterate() as Iterable<{ set_id: string }>)
          assert(productionEvidenceRetired(db, row.set_id), "Missing compact retirement receipt");
      }
    },
  };
}
/** A receipt authorizes historical payload absence, never current/rollback proof absence. */
export function productionEvidenceRetired(db: Database.Database, setId: string): boolean {
  if (!hasProductionTable(db, "catalog_dependency_storage")) return false;
  const receipt = readCompactEvidenceRetirement(db, setId);
  if (!receipt) return false;
  const snapshot = readProductionActivationSnapshot(db);
  assert(
    setId !== snapshot.head.activeSetId && setId !== snapshot.head.previousSetId,
    "A current or rollback dependency proof cannot be retired",
  );
  assert(
    BigInt(receipt.activation_sequence) <= BigInt(snapshot.head.sequence),
    "Retirement is newer than activation head",
  );
  assert(
    BigInt(receipt.reference_epoch) <= BigInt(snapshot.reference.referenceEpoch),
    "Retirement is newer than reference head",
  );
  return true;
}
/** Both physical layouts expose the exact historical tuple order to verified consumers. */
export function* readProductionDependencyEvidence(
  db: Database.Database,
  setId: string,
): Iterable<StoredDependencyEvidence> {
  if (hasProductionTable(db, "catalog_dependency_storage")) yield* readCompactEvidence(db, setId);
  else
    yield* db
      .prepare("SELECT family,key_json,evidence_json FROM catalog_dependency_mappings WHERE set_id=? ORDER BY rowid")
      .iterate(setId) as Iterable<StoredDependencyEvidence>;
}
/** Destination-copy operation only. The restore coordinator owns source/target
 * separation, native admission and manifest-last publication; never call on a selected store. */
export function upgradeProductionEvidenceStorage(
  db: Database.Database,
  previous: CatalogReferenceControlIdentity,
  source: Database.Database,
  options: {
    repack?: boolean;
    signal?: AbortSignal;
    fault?: (point: "after-compact-evidence" | "after-compact-evidence-vacuum") => void;
  } = {},
) {
  assert(!db.readonly && !db.inTransaction, "Compact evidence upgrade requires an owned writable copy");
  assert(hasProductionTable(db, "catalog_composition_schema"), "Compact evidence requires a composition store");
  const compact = hasProductionTable(db, "catalog_dependency_storage");
  assert(
    !compact || compactEvidenceVersion(db) === 2 || options.repack === true,
    "Compact evidence is already installed; explicit destination repack required",
  );
  assert(!options.repack || compact, "Evidence repack requires existing compact evidence");
  const base = productionCompositionExtensionFor(db);
  validateCatalogReferenceControl(db, previous, base);
  const before = readProductionActivationSnapshot(db);
  assert(
    source.readonly && resolve(source.name).toLowerCase() !== resolve(db.name).toLowerCase(),
    "Compact upgrade requires a distinct verified read-only source",
  );
  validateCatalogReferenceControl(source, previous, productionCompositionExtensionFor(source));
  assert.deepEqual(
    readProductionActivationSnapshot(source),
    before,
    "Compact upgrade source snapshot differs from destination",
  );
  assert(
    before.head.state === "healthy" && before.reference.gateState === "healthy",
    "Compact upgrade requires a healthy composition",
  );
  const tables = db
    .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as { name: string }[];
  const proofTables = new Set<string>(["catalog_dependency_mappings", ...compactEvidenceTablesV3]);
  const preservedRows = tables
    .filter(({ name }) => !proofTables.has(name))
    .map(({ name }) => catalogTableDigest(db, name));
  const preservedSequencesSha256 = catalogSequencesSha256(db);
  const expected = new Database(":memory:");
  let schemaSha256: string;
  try {
    for (const type of ["table", "index", "trigger"]) for (const row of expectedDdl(db, type)) expected.exec(row.sql);
    assert.equal(catalogSchemaSha256(expected), previous.schemaSha256, "Compact upgrade source DDL changed");
    expected
      .transaction(() => {
        dropEvidenceLayout(expected);
        installCompactEvidence(expected, 3);
      })
      .immediate();
    schemaSha256 = catalogSchemaSha256(expected);
  } finally {
    expected.close();
  }
  const controls = { ...previous, schemaSha256 };
  let mappings = 0,
    sets = 0,
    retiredSets = 0,
    retiredMappings = 0;
  const retainedSetIds = new Set(
    [before.head.activeSetId, before.head.previousSetId].filter((id): id is string => id !== null),
  );
  const basis = {
    activeSetId: before.head.activeSetId!,
    previousSetId: before.head.previousSetId,
    sequence: before.head.sequence,
    referenceEpoch: before.reference.referenceEpoch,
    sourceSchemaSha256: previous.schemaSha256,
  };
  options.signal?.throwIfAborted();
  withCatalogReferenceToken(db, before.reference, () =>
    authorized(db, () => {
      assert.equal(catalogSchemaSha256(db), previous.schemaSha256, "Compact upgrade source schema changed");
      assert.deepEqual(readProductionActivationSnapshot(db), before, "Compact upgrade source head changed");
      const setCount = (source.prepare("SELECT count(*) n FROM catalog_dependency_sets").get() as { n: number }).n;
      assert(setCount <= 10000, "Compact upgrade activation ledger exceeds bounded migration budget");
      const sourceSets = source
        .prepare("SELECT set_id,mappings_count FROM catalog_dependency_sets ORDER BY set_id")
        .all() as { set_id: string; mappings_count: number }[];
      dropEvidenceLayout(db);
      installCompactEvidence(db, 3);
      for (const set of sourceSets) {
        options.signal?.throwIfAborted();
        if (!retainedSetIds.has(set.set_id)) {
          const prior = compact ? readCompactEvidenceRetirement(source, set.set_id) : undefined;
          appendCompactEvidenceRetirement(
            db,
            set.set_id,
            prior
              ? {
                  activeSetId: prior.active_set_id,
                  previousSetId: prior.previous_set_id,
                  sequence: prior.activation_sequence,
                  referenceEpoch: prior.reference_epoch,
                  sourceSchemaSha256: prior.source_schema_sha256,
                }
              : basis,
          );
          retiredSets++;
          retiredMappings += set.mappings_count;
          assert(Number.isSafeInteger(retiredMappings), "Retired evidence count exceeds safe integer budget");
          sets++;
          continue;
        }
        assert(!productionEvidenceRetired(source, set.set_id), "Retained proof is already retired");
        function* input() {
          let ordinal = 0;
          for (const row of readProductionDependencyEvidence(source, set.set_id)) {
            if (!(ordinal++ % 256)) options.signal?.throwIfAborted();
            yield row;
          }
        }
        appendCompactEvidence(db, set.set_id, input());
        const original = readProductionDependencyEvidence(source, set.set_id)[Symbol.iterator]();
        try {
          for (const actual of readCompactEvidence(db, set.set_id)) {
            const next = original.next();
            assert(!next.done, "Compact evidence has extra tuples");
            assert.deepEqual(actual, next.value, "Compact evidence changed literal tuple bytes/order");
            if (!(mappings++ % 256)) options.signal?.throwIfAborted();
          }
          assert.equal(original.next().done, true, "Compact evidence lost tuples");
        } finally {
          original.return?.();
        }
        sets++;
      }
      options.fault?.("after-compact-evidence");
      options.signal?.throwIfAborted();
      assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Unexpected compact evidence DDL");
      assert.deepEqual(
        readProductionActivationSnapshot(db),
        before,
        "Compact evidence changed head/reference controls",
      );
      assert.deepEqual(readProductionActivationSnapshot(source), before, "Compact upgrade source snapshot changed");
    }),
  );
  // DROP frees pages; only the separately owned destination is vacuumed.
  db.exec("VACUUM");
  options.fault?.("after-compact-evidence-vacuum");
  options.signal?.throwIfAborted();
  validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
  for (const row of preservedRows)
    assert.deepEqual(catalogTableDigest(db, row.table), row, `Compact evidence changed ${row.table}`);
  assert.equal(catalogSequencesSha256(db), preservedSequencesSha256, "Compact evidence changed sequences");
  assert.deepEqual(readProductionActivationSnapshot(db), before, "Compact evidence changed reference/head");
  return {
    controls,
    preservedRows,
    preservedSequencesSha256,
    previousSnapshot: before,
    snapshot: before,
    sets,
    mappings,
    retainedSetIds: [...retainedSetIds],
    retiredSets,
    retiredMappings,
    evidenceVersion: 3 as const,
  };
}
/** Only a separately owned restore destination uses this schema replacement. No live row GC. */
function dropEvidenceLayout(db: Database.Database): void {
  if (hasProductionTable(db, "catalog_dependency_storage")) {
    db.exec("DROP TABLE catalog_dependency_set_chunks; DROP TABLE catalog_dependency_chunks");
    if (hasProductionTable(db, "catalog_dependency_retirements")) db.exec("DROP TABLE catalog_dependency_retirements");
    db.exec("DROP TABLE catalog_dependency_storage");
  } else db.exec("DROP TABLE catalog_dependency_mappings");
}
function expectedDdl(db: Database.Database, type: string) {
  return db
    .prepare(
      "SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
    )
    .all(type) as { sql: string }[];
}
const generation = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,95}$/u);
const compositionSchema = z.strictObject({
  format: z.literal(compositionFormat),
  currentGenerationId: generation,
  historicalFallbackOrder: z.array(generation).max(9),
  referencePins: z.array(
    z.strictObject({
      family: z.enum(["image", "source"]),
      key: z
        .array(z.union([z.string(), z.number().int()]))
        .min(1)
        .max(2),
      generationId: generation,
    }),
  ),
  members: z
    .array(z.strictObject({ generationId: generation, receiptSha256: z.string().regex(/^[a-f0-9]{64}$/u) }))
    .min(1)
    .max(10),
  // Last and optional, so a set that retires nothing keeps the older canonical JSON.
  retirement: z
    .strictObject({
      retiredAt: z.iso.datetime(),
      components: z
        .array(
          z.strictObject({
            generationId: generation,
            receiptSha256: z.string().regex(/^[a-f0-9]{64}$/u),
            reason: z.enum(["superseded", "failed-update"]),
          }),
        )
        .min(1),
    })
    .optional(),
});
export type ProductionComposition = z.infer<typeof compositionSchema>;

/** Delete-proof evidence that one corrupt, never-served component was renamed out of the served closure. */
const componentSetAsideFormat = "mtg-tool-component-set-aside-v1";
const canonicalCount = z.string().regex(/^(0|[1-9][0-9]{0,19})$/u);
const componentSetAsideSchema = z.strictObject({
  format: z.literal(componentSetAsideFormat),
  message: z.string().min(1).max(2048),
  failedSetId: z.string().min(1),
  failedJobId: z.string().min(1),
  failedSequence: canonicalCount,
  previousSetId: z.string().min(1),
  generationId: generation,
  receiptSha256: z.string().regex(/^[a-f0-9]{64}$/u),
  quarantinePath: z.string().min(1),
  observedState: z.enum(["present", "absent"]),
  observedSizeBytes: canonicalCount.nullable(),
  observedMtimeNs: canonicalCount.nullable(),
});
export type ComponentSetAside = z.infer<typeof componentSetAsideSchema>;
/** File evidence observed before the component directory is renamed; the block transaction fills the rest. */
export interface ComponentSetAsideInput {
  message: string;
  generationId: string;
  receiptSha256: string;
  quarantinePath: string;
  observedState: "present" | "absent";
  observedSizeBytes: string | null;
  observedMtimeNs: string | null;
}
export interface ProductionCompositionInput {
  components: readonly ProductionMappingComponent[];
  currentGenerationId: string;
  /** Required only when choosing a preserved legacy source head. */
  legacySourceSnapshotId?: string;
  historicalFallbackOrder: readonly string[];
  referencePins?: readonly ProductionReferencePin[];
  /** Versions this set leaves out. The record counts only once the set's activation has succeeded. */
  retirement?: ProductionRetirementInput;
}
interface ProductionRetirementInput {
  retiredAt: string;
  components: readonly { generationId: string; reason: "superseded" | "failed-update" }[];
}

/** Independently derived schema authority is required; old legacy-only controls cannot accept these tables. */
export const productionCompositionExtension: CatalogControlExtension = {
  tables: [...productionActivationTables, ...compositionTables],
  install(db) {
    productionActivationExtension.install(db);
    installProductionReferenceOrigins(db);
    db.exec(`CREATE TABLE catalog_composition_schema(singleton INTEGER PRIMARY KEY CHECK(singleton=1),
      version INTEGER NOT NULL CHECK(version=1),format TEXT NOT NULL CHECK(format='${compositionFormat}'));
      INSERT INTO catalog_composition_schema VALUES(1,1,'${compositionFormat}');
      CREATE TABLE catalog_set_compositions(set_id TEXT PRIMARY KEY NOT NULL REFERENCES catalog_dependency_sets(set_id),
        composition_json TEXT NOT NULL,composition_sha256 TEXT NOT NULL);`);
    for (const operation of ["INSERT", "UPDATE", "DELETE"])
      db.exec(`CREATE TRIGGER production_composition_v1_schema_${operation.toLowerCase()} BEFORE ${operation} ON catalog_composition_schema
        BEGIN SELECT RAISE(ABORT,'Catalog composition schema is immutable'); END`);
    db.exec(`CREATE TRIGGER production_composition_v1_set_insert_owner BEFORE INSERT ON catalog_set_compositions
      BEGIN SELECT CASE WHEN catalog_activation_authorized()!=1 THEN RAISE(ABORT,'Production composition owner required') END; END`);
    for (const operation of ["UPDATE", "DELETE"])
      db.exec(`CREATE TRIGGER production_composition_v1_set_${operation.toLowerCase()}_immutable BEFORE ${operation} ON catalog_set_compositions
        BEGIN SELECT RAISE(ABORT,'Catalog composition evidence is immutable'); END`);
  },
  validate(db) {
    productionActivationExtension.validate(db);
    validateProductionReferenceOrigins(db);
    assert.deepEqual(
      db.prepare("SELECT * FROM catalog_composition_schema").all(),
      [{ singleton: 1, version: 1, format: compositionFormat }],
      "Unsupported catalog composition version",
    );
    const snapshot = readProductionActivationSnapshot(db);
    if (snapshot.head.activeSetId) validateActiveComposition(db, snapshot.head.activeSetId);
  },
};

/** Explicit bootstrap schema choice; existing selected stores are never upgraded implicitly. */
export const productionCommanderFactsExtension: CatalogControlExtension = {
  tables: [...productionCompositionExtension.tables, ...commanderFactsTables],
  install(db) {
    productionCompositionExtension.install(db);
    installCommanderFactsSchema(db);
  },
  validate(db) {
    productionCompositionExtension.validate(db);
  },
};

/** Explicit named facet; existing base/facts extension identities remain unchanged. */
const productionNamedCollectionsExtension: CatalogControlExtension = {
  tables: [...productionCompositionExtension.tables, ...namedCollectionTables, ...namedCollectionPresentationTables],
  install(db) {
    productionCompositionExtension.install(db);
    installNamedCollectionSchema(db);
  },
  validate(db) {
    productionCompositionExtension.validate(db);
    validateNamedCollectionRows(db);
  },
};
const productionNamedCollectionsFactsExtension: CatalogControlExtension = {
  tables: [...productionCommanderFactsExtension.tables, ...namedCollectionTables, ...namedCollectionPresentationTables],
  install(db) {
    productionCommanderFactsExtension.install(db);
    installNamedCollectionSchema(db);
  },
  validate(db) {
    productionCommanderFactsExtension.validate(db);
    validateNamedCollectionRows(db);
  },
};
/** Slice-1 fresh-store facet: stable registered-deck links, with no allocation tables or triggers. */
function withRegisteredDeckFacet(base: CatalogControlExtension): CatalogControlExtension {
  return {
    tables: [...base.tables, ...registeredDeckTables],
    install(db) {
      base.install(db);
      installRegisteredDeckSchema(db);
    },
    validate(db) {
      base.validate(db);
      validateRegisteredDeckRows(db);
    },
  };
}
export const productionRegisteredDecksExtension = withRegisteredDeckFacet(productionNamedCollectionsExtension);
const productionRegisteredDecksFactsExtension = withRegisteredDeckFacet(productionNamedCollectionsFactsExtension);
const registeredDecksFactsWishlist = withWishlistFacet(productionRegisteredDecksFactsExtension);
function withDeckVersionChecks(base: CatalogControlExtension): CatalogControlExtension {
  return {
    ...base,
    tables: [...base.tables, "deck_version_checks"],
    install(db) {
      base.install(db);
      db.exec(addDeckVersionChecksSql);
    },
  };
}

function withTrades(base: CatalogControlExtension): CatalogControlExtension {
  return {
    ...base,
    tables: [...base.tables, "trades"],
    install(db) {
      base.install(db);
      db.exec(addTradesSql);
    },
  };
}

/** New empty stores include the current holding and deck entry formats during initialization. */
export const productionRegisteredDecksFactsWishlistExtension = withTrades(
  withDeckVersionChecks({
    ...registeredDecksFactsWishlist,
    install(db) {
      registeredDecksFactsWishlist.install(db);
      db.exec(addMergedProxyStateSql);
      db.exec(addInventoryLotFlagsSql);
      db.exec(addDeckEntryCategorySql);
      db.exec(addDeckVersionTokensSql);
    },
  }),
);

/** Explicit V2 named retirement facet; V1 identities above remain unchanged. */
const productionNamedCollectionsRetirementExtension: CatalogControlExtension = {
  tables: [...productionCompositionExtension.tables, ...namedCollectionTables, ...namedCollectionPresentationTables],
  install(db) {
    productionCompositionExtension.install(db);
    installNamedCollectionRetirementSchema(db);
  },
  validate(db) {
    productionCompositionExtension.validate(db);
    validateNamedCollectionRetirementRows(db);
  },
};
const productionNamedCollectionsFactsRetirementExtension: CatalogControlExtension = {
  tables: [...productionCommanderFactsExtension.tables, ...namedCollectionTables, ...namedCollectionPresentationTables],
  install(db) {
    productionCommanderFactsExtension.install(db);
    installNamedCollectionRetirementSchema(db);
  },
  validate(db) {
    productionCommanderFactsExtension.validate(db);
    validateNamedCollectionRetirementRows(db);
  },
};

export function readProductionComposition(db: Database.Database, setId: string): ProductionComposition {
  const row = db
    .prepare("SELECT composition_json,composition_sha256 FROM catalog_set_compositions WHERE set_id=?")
    .get(setId) as { composition_json: string; composition_sha256: string } | undefined;
  assert(row, "Missing production composition evidence");
  const composition = compositionSchema.parse(JSON.parse(row.composition_json));
  assert.equal(hash(composition), row.composition_sha256, "Production composition hash changed");
  assert.equal(JSON.stringify(composition), row.composition_json, "Noncanonical production composition evidence");
  const set = readSet(db, setId);
  assert.equal(set.generation_id, composition.currentGenerationId, "Composition and active set disagree");
  const ids = composition.members.map((member) => member.generationId);
  assert.equal(new Set(ids).size, ids.length, "Duplicate composition generation");
  assert(
    ids.includes("legacy-baseline") && ids.includes(composition.currentGenerationId),
    "Incomplete composition identity",
  );
  assert.deepEqual(
    [...composition.historicalFallbackOrder].sort(),
    ids.filter((id) => id !== composition.currentGenerationId).sort(),
    "Composition fallback does not cover its retained closure",
  );
  for (const member of composition.members) {
    const receipt = db
      .prepare("SELECT receipt_json,receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
      .get(member.generationId) as { receipt_json: string; receipt_sha256: string } | undefined;
    assert(
      receipt &&
        receipt.receipt_sha256 === member.receiptSha256 &&
        hash(JSON.parse(receipt.receipt_json)) === member.receiptSha256,
      "Composition member receipt changed",
    );
  }
  const retiring = new Set<string>();
  for (const entry of composition.retirement?.components ?? []) {
    assert.notEqual(entry.generationId, "legacy-baseline", "The legacy baseline can never be retired");
    assert(!ids.includes(entry.generationId), "A composition cannot keep a version it retires");
    assert(!retiring.has(entry.generationId), "Duplicate component retirement record");
    retiring.add(entry.generationId);
    assert.equal(
      registeredReceiptSha256(db, entry.generationId),
      entry.receiptSha256,
      "Retired component receipt changed",
    );
  }
  return composition;
}
function registeredReceiptSha256(db: Database.Database, generationId: string): string {
  const sha256 = db
    .prepare("SELECT receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
    .pluck()
    .get(generationId) as string | undefined;
  assert(sha256, "Retirement names an unregistered component");
  return sha256;
}
/** Versions retired by a set whose activation succeeded. A failed or unfinished set retires nothing. */
export function readRetiredComponentIds(db: Database.Database): Set<string> {
  const retired = new Set<string>();
  if (!hasProductionTable(db, "catalog_set_compositions")) return retired;
  for (const setId of db
    .prepare(
      `SELECT set_id FROM catalog_set_compositions JOIN catalog_activation_jobs USING(set_id)
        WHERE state='succeeded' AND instr(composition_json,'"retirement"')>0 ORDER BY set_id`,
    )
    .pluck()
    .all() as string[])
    for (const { generationId } of readProductionComposition(db, setId).retirement?.components ?? []) {
      assert(!retired.has(generationId), "Duplicate component retirement record");
      retired.add(generationId);
    }
  return retired;
}
/** A version that was ever served may be missing from the active set only with a set-aside or retirement record. */
function validateActiveComposition(db: Database.Database, activeSetId: string): void {
  const active = readProductionComposition(db, activeSetId);
  const retired = readRetiredComponentIds(db);
  const accounted = new Set([...readSetAsideIds(db), ...retired]);
  for (const { generationId } of active.members) {
    assert(!retired.has(generationId), "The active composition names a retired component");
    accounted.add(generationId);
  }
  for (const { generationId } of active.retirement?.components ?? []) accounted.add(generationId);
  for (const generationId of db
    .prepare(
      `SELECT DISTINCT generation_id FROM catalog_dependency_sets JOIN catalog_activation_jobs USING(set_id)
        WHERE state='succeeded'`,
    )
    .pluck()
    .all() as string[])
    assert(accounted.has(generationId), "A previous component is missing without a retirement record");
}
/** Whether a saved source equals the source in its own version's registered receipt, which outlives the file. */
export function receiptProvesSource(db: Database.Database, pin: ProductionReferencePin): boolean {
  const row = db.prepare("SELECT * FROM catalog_sources WHERE source_snapshot_id=?").get(pin.key[0]) as
    | Record<string, unknown>
    | undefined;
  const registered = db
    .prepare("SELECT receipt_json,receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
    .get(pin.generationId) as { receipt_json: string; receipt_sha256: string } | undefined;
  if (pin.family !== "source" || !row || !registered) return false;
  const receipt = JSON.parse(registered.receipt_json) as { manifest?: ProductionCandidateManifest };
  const source = receipt.manifest?.source;
  if (!source || source.snapshotId !== pin.key[0] || source.providerUpdatedAt.state !== "known") return false;
  if (hash(receipt) !== registered.receipt_sha256) return false;
  const proven = productionCandidateSourceRow(source);
  return productionSourceColumns.every((column) => row[column] === proven[column]);
}
/** The source pins whose version is retired, each proven by that version's receipt; any mismatch is refused. */
export function provenRetiredSources(
  db: Database.Database,
  pins: readonly ProductionReferencePin[],
  retired: ReadonlySet<string>,
  mismatch: string,
): Map<string, string> {
  const proven = new Map<string, string>();
  for (const pin of pins) {
    if (pin.family !== "source" || !retired.has(pin.generationId)) continue;
    assert(receiptProvesSource(db, pin), mismatch);
    proven.set(String(pin.key[0]), pin.generationId);
  }
  return proven;
}
/** The set's own pins plus every immutable origin, except art origins on versions that left the store. */
export function productionCompositionReferences(
  db: Database.Database,
  composition: Pick<ProductionComposition, "referencePins" | "retirement">,
  mismatch = "Invalid production reference pin",
): { referencePins: ProductionReferencePin[]; retiredSources: Map<string, string> } {
  const retired = readRetiredComponentIds(db);
  for (const { generationId } of composition.retirement?.components ?? []) retired.add(generationId);
  const referencePins = readProductionReferencePins(db, composition.referencePins, retired);
  return { referencePins, retiredSources: provenRetiredSources(db, referencePins, retired, mismatch) };
}
function persistComposition(db: Database.Database, setId: string, composition: ProductionComposition): void {
  db.prepare("INSERT INTO catalog_set_compositions VALUES(?,?,?)").run(
    setId,
    JSON.stringify(composition),
    hash(composition),
  );
}
/** A record is valid only while its generation is the failed set's current, never served and in exactly one composition. */
function validateComponentSetAside(
  db: Database.Database,
  record: ComponentSetAside,
  job: { job_id: string; set_id: string; state: string },
): void {
  assert.equal(job.state, "blocked", "Set-aside record must belong to a blocked job");
  assert.equal(record.failedJobId, job.job_id, "Set-aside record names another failed job");
  assert.equal(record.failedSetId, job.set_id, "Set-aside record names another failed set");
  assert.notEqual(record.generationId, "legacy-baseline", "The legacy baseline can never be set aside");
  assert.equal(record.quarantinePath, `set-aside/${record.generationId}`, "Unsafe set-aside quarantine path");
  if (record.observedState === "absent")
    assert(
      record.observedSizeBytes === null && record.observedMtimeNs === null,
      "Absent set-aside record carries file metadata",
    );
  else
    assert(
      record.observedSizeBytes !== null && record.observedMtimeNs !== null,
      "Present set-aside record lacks file metadata",
    );
  const failed = readSet(db, record.failedSetId);
  assert.equal(failed.generation_id, record.generationId, "Set-aside generation is not the failed set's current");
  const composition = readProductionComposition(db, record.failedSetId);
  assert.equal(composition.currentGenerationId, record.generationId, "Set-aside composition current changed");
  const receipt = db
    .prepare("SELECT receipt_json,receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
    .get(record.generationId) as { receipt_json: string; receipt_sha256: string } | undefined;
  assert(
    receipt &&
      receipt.receipt_sha256 === record.receiptSha256 &&
      hash(JSON.parse(receipt.receipt_json)) === record.receiptSha256,
    "Set-aside registry receipt changed",
  );
  assert(
    !db.prepare("SELECT 1 FROM catalog_activation_jobs WHERE set_id=? AND state='succeeded'").get(record.failedSetId),
    "A served set or rollback member cannot be set aside",
  );
  assert.notEqual(record.previousSetId, record.failedSetId, "Set-aside previous set is the failed set");
  const previous = readProductionComposition(db, record.previousSetId);
  assert(
    !previous.members.some((member) => member.generationId === record.generationId),
    "Set-aside generation is in the previous composition",
  );
  let appearances = 0;
  for (const row of db.prepare("SELECT composition_json FROM catalog_set_compositions").all() as {
    composition_json: string;
  }[])
    if (
      compositionSchema
        .parse(JSON.parse(row.composition_json))
        .members.some((member) => member.generationId === record.generationId)
    )
      appearances++;
  assert.equal(appearances, 1, "Set-aside generation must appear in exactly one composition");
  const head = readProductionActivationSnapshot(db);
  assert(
    BigInt(record.failedSequence) <= BigInt(head.head.sequence),
    "Set-aside record is newer than the activation head",
  );
}
/** Every blocked journal record of this format is revalidated; a malformed or stale record leaves the store blocked. */
export function readComponentSetAsides(db: Database.Database): ComponentSetAside[] {
  const rows = db
    .prepare(
      "SELECT job_id,set_id,state,diagnostic FROM catalog_activation_jobs WHERE state='blocked' AND diagnostic IS NOT NULL ORDER BY job_id",
    )
    .all() as { job_id: string; set_id: string; state: string; diagnostic: string }[];
  const records: ComponentSetAside[] = [];
  const generations = new Set<string>();
  for (const row of rows) {
    if (!row.diagnostic.includes(componentSetAsideFormat)) continue;
    const record = componentSetAsideSchema.parse(JSON.parse(row.diagnostic));
    assert.equal(JSON.stringify(record), row.diagnostic, "Noncanonical component set-aside record");
    validateComponentSetAside(db, record, row);
    assert(!generations.has(record.generationId), "Duplicate component set-aside record");
    generations.add(record.generationId);
    records.push(record);
  }
  return records;
}
function componentSetAsideRecord(
  expected: ProductionActivationSnapshot,
  input: ComponentSetAsideInput,
): ComponentSetAside {
  assert(
    expected.head.state === "pending-smoke" &&
      expected.head.activeSetId &&
      expected.head.jobId &&
      expected.head.previousSetId,
    "Set-aside record requires a pending failed set with a previous set",
  );
  return componentSetAsideSchema.parse({
    format: componentSetAsideFormat,
    message: input.message,
    failedSetId: expected.head.activeSetId,
    failedJobId: expected.head.jobId,
    failedSequence: expected.head.sequence,
    previousSetId: expected.head.previousSetId,
    generationId: input.generationId,
    receiptSha256: input.receiptSha256,
    quarantinePath: input.quarantinePath,
    observedState: input.observedState,
    observedSizeBytes: input.observedSizeBytes,
    observedMtimeNs: input.observedMtimeNs,
  });
}
function readSetAsideIds(db: Database.Database): Set<string> {
  return new Set(readComponentSetAsides(db).map((record) => record.generationId));
}
function assertRegisteredCoverage(
  db: Database.Database,
  included: ReadonlySet<string>,
  retirement: ProductionComposition["retirement"],
  verb: "include" | "register",
): void {
  const setAside = readSetAsideIds(db);
  const retired = readRetiredComponentIds(db);
  for (const id of included) {
    assert(!setAside.has(id), `Activation cannot ${verb} a set-aside component`);
    assert(!retired.has(id), `Activation cannot ${verb} a retired component`);
  }
  const gone = new Set([...setAside, ...retired]);
  for (const { generationId } of retirement?.components ?? []) {
    assert(!gone.has(generationId), "Activation cannot retire a component that already left");
    gone.add(generationId);
  }
  for (const id of db.prepare("SELECT generation_id FROM catalog_store_components").pluck().all() as string[])
    assert(included.has(id) || gone.has(id), "Activation cannot omit a retained registered component");
}
function compositionSelection(db: Database.Database, input: ProductionCompositionInput): ActivationSelection {
  assert(permissions.has(db), "Composition activation requires a validated owner");
  assert.deepEqual(
    db.prepare("SELECT * FROM catalog_composition_schema").all(),
    [{ singleton: 1, version: 1, format: compositionFormat }],
    "Composition activation requires explicit versioned controls",
  );
  const components = input.components.map((component) =>
    component.kind === "legacy"
      ? { ...component, receipt: structuredClone(component.receipt) }
      : { ...component, manifest: structuredClone(component.manifest) },
  );
  const componentIds = new Set(components.map((component) => component.generationId));
  // Activating a stored composition again carries its record along; a version is recorded only once.
  const retired = readRetiredComponentIds(db);
  const leaving = input.retirement?.components.filter(({ generationId }) => !retired.has(generationId));
  const retirement = leaving?.length
    ? {
        retiredAt: input.retirement!.retiredAt,
        components: leaving.map(({ generationId, reason }) => ({
          generationId,
          receiptSha256: registeredReceiptSha256(db, generationId),
          reason,
        })),
      }
    : undefined;
  assertRegisteredCoverage(db, componentIds, retirement, "include");
  const root = dirname(resolve(db.name));
  const registrations = components.map((component) => {
    generation.parse(component.generationId);
    const path =
      component.kind === "legacy"
        ? "components/legacy-catalog.sqlite"
        : `components/${component.generationId}/catalog.sqlite`;
    assert.equal(
      resolve(component.lease.identity.path).toLowerCase(),
      resolve(root, path).toLowerCase(),
      "Registered component must belong to this store",
    );
    const receipt =
      component.kind === "legacy"
        ? legacyCatalogRegistrationReceipt(component.receipt)
        : { format: "mtg-tool-production-candidate-registration-v1", path, manifest: component.manifest };
    return { generationId: component.generationId, body: JSON.stringify(receipt), sha256: hash(receipt) };
  });
  const assertHeld = () => {
    for (const component of components) {
      if (component.kind === "legacy") assertLegacyCatalogLease(component.lease, component.receipt);
      else assertProductionCandidateLease(component.lease, component.manifest);
    }
  };
  assertHeld();
  const current = components.find((component) => component.generationId === input.currentGenerationId);
  assert(current, "Missing current composition component");
  let sourceSnapshotId: string;
  if (current.kind === "candidate") {
    assert(input.legacySourceSnapshotId === undefined, "Candidate selection cannot carry a legacy source head");
    sourceSnapshotId = current.manifest.source.snapshotId;
  } else {
    assert(input.legacySourceSnapshotId, "Legacy composition selection requires an original source head");
    const catalog = openImmutableCatalog(current.lease);
    try {
      assert(
        catalog.sqlite
          .prepare("SELECT 1 FROM legacy_catalog_heads WHERE source_snapshot_id=?")
          .get(input.legacySourceSnapshotId),
        "Legacy composition source is not an original head",
      );
    } finally {
      catalog.close();
    }
    sourceSnapshotId = input.legacySourceSnapshotId;
  }
  const { referencePins, retiredSources } = productionCompositionReferences(db, {
    referencePins: [...(input.referencePins ?? [])],
    retirement,
  });
  const composition = compositionSchema.parse({
    format: compositionFormat,
    currentGenerationId: input.currentGenerationId,
    historicalFallbackOrder: [...input.historicalFallbackOrder],
    referencePins,
    members: registrations.map((row) => ({ generationId: row.generationId, receiptSha256: row.sha256 })),
    ...(retirement ? { retirement } : {}),
  });
  const resolver = createProductionMappingResolver({
    ...input,
    components,
    referencePins: composition.referencePins,
    retiredSources,
  });
  return {
    generationId: input.currentGenerationId,
    sourceSnapshotId,
    registrations,
    metadataTables: productionCompositionInventoryMetadataFor(db),
    composition,
    assertHeld,
    resolve: resolver.resolve,
    close: () => resolver.close(),
  };
}
export function prepareProductionCompositionActivation(
  db: Database.Database,
  input: ProductionCompositionInput,
): PreparedProductionActivation {
  return prepareSelection(db, compositionSelection(db, input));
}
export function completeProductionCompositionSmoke(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  input: ProductionCompositionInput,
): ProductionActivationSnapshot {
  return completeSelectionSmoke(db, expected, compositionSelection(db, input));
}

/** Readers keep the previous healthy head until both the switch and smoke commit. */
export function publishVerifiedProductionComposition(
  db: Database.Database,
  prepared: PreparedProductionActivation,
  input: ProductionCompositionInput,
): void {
  assert(!db.inTransaction && permissions.has(db), "Expected validated top-level production smoke connection");
  const selection = compositionSelection(db, input);
  try {
    db.transaction(() => {
      const pending = switchProductionActivation(db, prepared);
      completeSelectionSmokeWork(db, pending, selection);
    }).immediate();
  } finally {
    selection.close();
  }
}
export function prepareProductionCompositionFallback(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  input: ProductionCompositionInput,
  diagnostic?: string,
): PreparedProductionActivation {
  assert.deepEqual(readProductionActivationSnapshot(db), expected, "Stale production composition fallback");
  assert(
    expected.head.state === "blocked" && expected.head.previousSetId,
    "Composition fallback requires a retained previous set",
  );
  assert(
    db
      .prepare("SELECT 1 FROM catalog_activation_jobs WHERE set_id=? AND state='succeeded'")
      .get(expected.head.previousSetId),
    "Previous composition has no successful smoke evidence",
  );
  const selection = compositionSelection(db, input);
  try {
    const previous = readProductionComposition(db, expected.head.previousSetId);
    const retained = new Set(previous.members.map((member) => member.generationId));
    assert.equal(
      selection.generationId,
      previous.currentGenerationId,
      "Fallback must select the previous current generation",
    );
    assert.equal(
      selection.sourceSnapshotId,
      readSet(db, expected.head.previousSetId).source_snapshot_id,
      "Fallback must preserve the previous source head",
    );
    const original = new Map(previous.referencePins.map((pin) => [JSON.stringify([pin.family, pin.key]), pin]));
    const origins = readProductionReferencePins(db, []);
    for (const pin of selection.composition!.referencePins) {
      const earlier = original.get(JSON.stringify([pin.family, pin.key]));
      if (earlier) {
        assert.deepEqual(pin, earlier, "Fallback must preserve original pins");
        original.delete(JSON.stringify([pin.family, pin.key]));
      } else
        assert(
          origins.some((origin) => JSON.stringify(origin) === JSON.stringify(pin)),
          "Fallback may add only immutable current reference origins",
        );
    }
    assert.equal(original.size, 0, "Fallback must preserve original pins");
    assert.deepEqual(
      selection.composition!.historicalFallbackOrder.filter((id) => retained.has(id)),
      previous.historicalFallbackOrder,
      "Fallback must preserve the previous historical precedence",
    );
    for (const member of previous.members)
      assert(
        selection.composition!.members.some(
          (item) => item.generationId === member.generationId && item.receiptSha256 === member.receiptSha256,
        ),
        "Fallback cannot omit or change a previous component",
      );
  } catch (error) {
    selection.close();
    throw error;
  }
  return prepareSelection(db, selection, expected, diagnostic);
}

/** Startup fallback: build and launch a fresh verified set from the retained previous card list. */
export function completeProductionPreviousRecovery(
  db: Database.Database,
  blocked: ProductionActivationSnapshot,
  components: readonly ProductionMappingComponent[],
  diagnostic: string,
): ProductionActivationSnapshot {
  assert(
    blocked.head.state === "blocked" && blocked.head.previousSetId,
    "Previous recovery requires a blocked head and retained previous set",
  );
  const previousSetId = blocked.head.previousSetId!;
  const previous = readProductionComposition(db, previousSetId);
  const setAside = readSetAsideIds(db);
  assert(!setAside.has(previous.currentGenerationId), "Previous recovery cannot launch a set-aside component");
  const available = components.filter((component) => !setAside.has(component.generationId));
  // A full store has no room for versions the previous set never used, so the recovery set retires them.
  const previousIds = new Set(previous.members.map((member) => member.generationId));
  const retained =
    available.length > 10 ? available.filter((component) => previousIds.has(component.generationId)) : available;
  const leaving = available.filter((component) => !retained.includes(component));
  const previousCurrent = retained.find((component) => component.generationId === previous.currentGenerationId);
  assert(previousCurrent, "Previous current component is not registered");
  const historicalFallbackOrder = [...previous.historicalFallbackOrder];
  for (const component of retained)
    if (
      component.generationId !== previous.currentGenerationId &&
      !historicalFallbackOrder.includes(component.generationId)
    )
      historicalFallbackOrder.push(component.generationId);
  const input: ProductionCompositionInput = {
    components: retained,
    currentGenerationId: previous.currentGenerationId,
    historicalFallbackOrder,
    referencePins: previous.referencePins,
    ...(leaving.length
      ? {
          retirement: {
            retiredAt: new Date().toISOString(),
            components: leaving.map(({ generationId }) => ({ generationId, reason: "failed-update" as const })),
          },
        }
      : {}),
    ...(previousCurrent.kind === "legacy"
      ? { legacySourceSnapshotId: readSet(db, previousSetId).source_snapshot_id }
      : {}),
  };
  const prepared = prepareProductionCompositionFallback(db, blocked, input, diagnostic);
  return completeProductionCompositionSmoke(db, switchProductionActivation(db, prepared), input);
}

function authorized<T>(db: Database.Database, work: () => T): T {
  const permission = permissions.get(db);
  assert(permission, "Activation requires a validated production control connection");
  assert(db.inTransaction && !permission.allowed, "Activation mutation requires its own synchronous transaction");
  permission.allowed = true;
  try {
    return work();
  } finally {
    permission.allowed = false;
  }
}

/** Exact owner-supplied extension; no synthetic control tables or stored DDL grant authority. */
export const productionActivationExtension: CatalogControlExtension = {
  tables: productionActivationTables,
  install(db) {
    assert(db.inTransaction, "Activation controls must be installed atomically with reference guards");
    assert.equal(
      readCatalogReferenceToken(db).gateState,
      "blocked",
      "Unselected production activation must start blocked",
    );
    db.exec(`
      CREATE TABLE catalog_store_components(generation_id TEXT PRIMARY KEY NOT NULL,
        receipt_json TEXT NOT NULL,receipt_sha256 TEXT NOT NULL);
      CREATE TABLE catalog_dependency_sets(set_id TEXT PRIMARY KEY NOT NULL,
        generation_id TEXT NOT NULL REFERENCES catalog_store_components(generation_id),source_snapshot_id TEXT NOT NULL,
        reference_epoch TEXT NOT NULL,inventory_sha256 TEXT NOT NULL,mappings_sha256 TEXT NOT NULL,
        mappings_count INTEGER NOT NULL CHECK(typeof(mappings_count)='integer' AND mappings_count>=0));
      CREATE TABLE catalog_dependency_mappings(set_id TEXT NOT NULL REFERENCES catalog_dependency_sets(set_id),
        family TEXT NOT NULL,key_json TEXT NOT NULL,evidence_json TEXT NOT NULL,PRIMARY KEY(set_id,family,key_json));
      CREATE TABLE catalog_activation_jobs(job_id TEXT PRIMARY KEY NOT NULL,
        set_id TEXT NOT NULL REFERENCES catalog_dependency_sets(set_id),revision INTEGER NOT NULL
          CHECK(typeof(revision)='integer' AND revision>=0),
        state TEXT NOT NULL CHECK(state IN ('prepared','cancelled','pending-smoke','succeeded','blocked')),
        expected_json TEXT NOT NULL,diagnostic TEXT);
      CREATE TABLE catalog_activation_control(id INTEGER PRIMARY KEY CHECK(id=1),
        activation_sequence INTEGER NOT NULL CHECK(typeof(activation_sequence)='integer' AND activation_sequence>=0),
        active_set_id TEXT REFERENCES catalog_dependency_sets(set_id),previous_set_id TEXT REFERENCES catalog_dependency_sets(set_id),
        job_id TEXT REFERENCES catalog_activation_jobs(job_id),switched_reference_epoch INTEGER NOT NULL
          CHECK(typeof(switched_reference_epoch)='integer' AND switched_reference_epoch>=0),
        state TEXT NOT NULL CHECK(state IN ('unselected','pending-smoke','healthy','blocked')));
      INSERT INTO catalog_activation_control VALUES(1,0,NULL,NULL,NULL,0,'unselected');
    `);
    for (const table of productionActivationTables)
      for (const operation of ["INSERT", "UPDATE", "DELETE"]) {
        db.exec(`CREATE TRIGGER production_activation_v1_${table}_${operation.toLowerCase()}_owner
        BEFORE ${operation} ON ${table} BEGIN SELECT CASE WHEN catalog_activation_authorized()!=1
          THEN RAISE(ABORT,'Production activation owner required') END; END`);
      }
    for (const table of ["catalog_store_components", "catalog_dependency_sets", "catalog_dependency_mappings"])
      for (const operation of ["UPDATE", "DELETE"])
        db.exec(`CREATE TRIGGER production_activation_v1_${table}_${operation.toLowerCase()}_immutable
        BEFORE ${operation} ON ${table} BEGIN SELECT RAISE(ABORT,'Catalog activation evidence is immutable'); END`);
    db.exec(`CREATE TRIGGER production_activation_v1_job_transition BEFORE UPDATE ON catalog_activation_jobs BEGIN
      SELECT CASE WHEN NEW.job_id=OLD.job_id AND NEW.set_id=OLD.set_id AND NEW.expected_json=OLD.expected_json
        AND OLD.revision<${maximumCatalogCounter} AND NEW.revision=OLD.revision+1 AND
        ((OLD.state='prepared' AND NEW.state IN ('cancelled','pending-smoke')) OR
         (OLD.state='pending-smoke' AND NEW.state IN ('succeeded','blocked')) OR
         (OLD.state='blocked' AND NEW.state='succeeded')) THEN 0
        ELSE RAISE(ABORT,'Invalid production activation job transition') END; END;
      CREATE TRIGGER production_activation_v1_control_transition BEFORE UPDATE ON catalog_activation_control BEGIN
        SELECT CASE WHEN NEW.id=OLD.id AND
          ((OLD.activation_sequence<${maximumCatalogCounter} AND NEW.activation_sequence=OLD.activation_sequence+1
            AND NEW.previous_set_id IS OLD.active_set_id AND NEW.active_set_id IS NOT NULL
            AND NEW.job_id IS NOT NULL AND NEW.state='pending-smoke') OR
           (NEW.activation_sequence=OLD.activation_sequence AND NEW.active_set_id IS OLD.active_set_id
            AND NEW.previous_set_id IS OLD.previous_set_id AND NEW.job_id IS OLD.job_id
            AND NEW.switched_reference_epoch=OLD.switched_reference_epoch AND
            ((OLD.state='pending-smoke' AND NEW.state IN ('healthy','blocked')) OR
             (OLD.state='blocked' AND NEW.state='healthy')))) THEN 0
          ELSE RAISE(ABORT,'Invalid production activation control transition') END; END;
    `);
    for (const table of ["catalog_activation_control", "catalog_activation_jobs"]) {
      db.exec(`CREATE TRIGGER production_activation_v1_${table}_delete_immutable BEFORE DELETE ON ${table}
        BEGIN SELECT RAISE(ABORT,'Catalog activation control cannot be removed'); END`);
    }
    db.exec(`CREATE TRIGGER production_activation_v1_control_insert_immutable BEFORE INSERT ON catalog_activation_control
      BEGIN SELECT RAISE(ABORT,'Catalog activation control cannot be replaced'); END`);
  },
  validate(db) {
    const permission = { allowed: false };
    permissions.set(db, permission);
    db.function("catalog_activation_authorized", () => (permission.allowed ? 1 : 0));
    const snapshot = readProductionActivationSnapshot(db);
    assert.equal(
      snapshot.reference.gateState,
      snapshot.head.state === "unselected" ? "blocked" : snapshot.head.state,
      "Catalog head and writer gate disagree",
    );
    if (snapshot.head.state !== "unselected") {
      const job = readJob(db, snapshot.head.jobId!);
      assert.equal(job.set_id, snapshot.head.activeSetId, "Catalog activation job/head mismatch");
      assert.equal(
        job.state,
        snapshot.head.state === "healthy" ? "succeeded" : snapshot.head.state,
        "Catalog activation job/gate mismatch",
      );
    }
    // Any malformed or stale set-aside record leaves the store blocked.
    readComponentSetAsides(db);
  },
};

export function readProductionActivationSnapshot(db: Database.Database): ProductionActivationSnapshot {
  const rows = db.prepare("SELECT * FROM catalog_activation_control").safeIntegers().all() as {
    id: bigint;
    activation_sequence: bigint;
    active_set_id: string | null;
    previous_set_id: string | null;
    job_id: string | null;
    switched_reference_epoch: bigint;
    state: ProductionActivationHead["state"];
  }[];
  assert.equal(rows.length, 1, "Missing production activation control");
  const row = rows[0]!;
  assert.equal(row.id, 1n);
  for (const counter of [row.activation_sequence, row.switched_reference_epoch])
    assert(
      typeof counter === "bigint" && counter >= 0n && counter <= maximumCatalogCounter,
      "Invalid activation counter",
    );
  assert(["unselected", "pending-smoke", "healthy", "blocked"].includes(row.state), "Unknown activation state");
  if (row.state === "unselected")
    assert(
      row.activation_sequence === 0n &&
        row.active_set_id === null &&
        row.previous_set_id === null &&
        row.job_id === null,
      "Invalid unselected catalog head",
    );
  else assert(row.active_set_id && row.job_id && row.activation_sequence > 0n, "Incomplete selected catalog head");
  return {
    reference: readCatalogReferenceToken(db),
    head: {
      sequence: String(row.activation_sequence),
      activeSetId: row.active_set_id,
      previousSetId: row.previous_set_id,
      jobId: row.job_id,
      switchedReferenceEpoch: String(row.switched_reference_epoch),
      state: row.state,
    },
  };
}
function readJob(db: Database.Database, id: string): JobRow {
  const row = db.prepare("SELECT * FROM catalog_activation_jobs WHERE job_id=?").safeIntegers().get(id) as
    | JobRow
    | undefined;
  assert(
    row && row.revision >= 0n && row.revision <= maximumCatalogCounter,
    "Missing or invalid production activation job",
  );
  return row;
}
function readSet(db: Database.Database, id: string): SetRow {
  const row = db.prepare("SELECT * FROM catalog_dependency_sets WHERE set_id=?").get(id) as SetRow | undefined;
  assert(row, "Missing production catalog dependency set");
  return row;
}

/** Full user inventory and indexed catalog evidence run before the bounded switch transaction. */
export function prepareProductionLegacyActivation(
  db: Database.Database,
  receipt: LegacyCatalogReceipt,
  lease: VerifiedCatalogFileLease<object>,
  sourceSnapshotId: string,
): PreparedProductionActivation {
  return prepareLegacyActivation(db, receipt, lease, sourceSnapshotId);
}

/** Recovery prepares a fresh set against current user references; it never restores older user history. */
export function prepareProductionLegacyFallback(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  receipt: LegacyCatalogReceipt,
  lease: VerifiedCatalogFileLease<object>,
): PreparedProductionActivation {
  assert.deepEqual(readProductionActivationSnapshot(db), expected, "Stale production fallback snapshot");
  assert(
    expected.head.state === "blocked" && expected.head.previousSetId,
    "Fallback requires a blocked head and retained previous set",
  );
  const previous = readSet(db, expected.head.previousSetId);
  assert.equal(previous.generation_id, "legacy-baseline", "Unsupported production fallback component");
  assert(
    db.prepare("SELECT 1 FROM catalog_activation_jobs WHERE set_id=? AND state='succeeded'").get(previous.set_id),
    "Previous catalog set has no successful smoke evidence",
  );
  return prepareLegacyActivation(db, receipt, lease, previous.source_snapshot_id, expected);
}

interface ActivationSelection {
  generationId: string;
  sourceSnapshotId: string;
  registrations: readonly ComponentRegistration[];
  metadataTables: readonly string[];
  composition?: ProductionComposition;
  assertHeld(): void;
  resolve: ReturnType<typeof createCatalogDependencyResolver>;
  close(): void;
}
interface ComponentRegistration {
  generationId: string;
  body: string;
  sha256: string;
}
function registerSelection(db: Database.Database, selection: ActivationSelection): void {
  const ids = new Set(selection.registrations.map((row) => row.generationId));
  assertRegisteredCoverage(db, ids, selection.composition?.retirement, "register");
  for (const row of selection.registrations) {
    const existing = db
      .prepare("SELECT receipt_json,receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
      .get(row.generationId);
    if (existing)
      assert.deepEqual(
        existing,
        { receipt_json: row.body, receipt_sha256: row.sha256 },
        "Registered component changed",
      );
    else db.prepare("INSERT INTO catalog_store_components VALUES(?,?,?)").run(row.generationId, row.body, row.sha256);
  }
}
function legacySelection(
  receipt: LegacyCatalogReceipt,
  lease: VerifiedCatalogFileLease<object>,
  sourceSnapshotId: string,
): ActivationSelection {
  receipt = structuredClone(receipt);
  assertLegacyCatalogLease(lease, receipt);
  const catalog = openImmutableCatalog(lease);
  try {
    assert(
      catalog.sqlite.prepare("SELECT 1 FROM legacy_catalog_heads WHERE source_snapshot_id=?").get(sourceSnapshotId),
      "Legacy activation must select an original active source head",
    );
    const registered = legacyCatalogRegistrationReceipt(receipt);
    return {
      generationId: "legacy-baseline",
      sourceSnapshotId,
      registrations: [{ generationId: "legacy-baseline", body: JSON.stringify(registered), sha256: hash(registered) }],
      metadataTables: productionInventoryMetadata,
      assertHeld: () => assertLegacyCatalogLease(lease, receipt),
      resolve: createCatalogDependencyResolver(catalog.sqlite, "legacy-baseline"),
      close: () => catalog.close(),
    };
  } catch (error) {
    catalog.close();
    throw error;
  }
}
function prepareLegacyActivation(
  db: Database.Database,
  receipt: LegacyCatalogReceipt,
  lease: VerifiedCatalogFileLease<object>,
  sourceSnapshotId: string,
  recovery?: ProductionActivationSnapshot,
): PreparedProductionActivation {
  return prepareSelection(db, legacySelection(receipt, lease, sourceSnapshotId), recovery);
}
function prepareSelection(
  db: Database.Database,
  selection: ActivationSelection,
  recovery?: ProductionActivationSnapshot,
  diagnostic?: string,
): PreparedProductionActivation {
  try {
    return prepareSelectionWork(db, selection, recovery, diagnostic);
  } finally {
    selection.close();
  }
}
function prepareSelectionWork(
  db: Database.Database,
  selection: ActivationSelection,
  recovery?: ProductionActivationSnapshot,
  diagnostic?: string,
): PreparedProductionActivation {
  assert(permissions.has(db) && !db.inTransaction, "Expected validated production activation connection");
  selection.assertHeld();
  const captured = db.transaction(() => {
    const snapshot = readProductionActivationSnapshot(db);
    if (recovery) assert.deepEqual(snapshot, recovery, "Stale production fallback preparation");
    else
      assert(
        snapshot.head.state === "unselected" || snapshot.head.state === "healthy",
        "Resolve pending/blocked activation before preparing another",
      );
    const inventory = captureCatalogReferenceSnapshot(db, selection.metadataTables);
    return { snapshot, inventory };
  })();
  try {
    captured.inventory.map(selection.resolve);
    const ticket = Object.freeze({ jobId: randomUUID(), setId: randomUUID() });
    db.transaction(() => {
      assert.deepEqual(
        readProductionActivationSnapshot(db),
        captured.snapshot,
        "Stale production activation preparation",
      );
      selection.assertHeld();
      authorized(db, () => {
        registerSelection(db, selection);
        db.prepare("INSERT INTO catalog_dependency_sets VALUES(?,?,?,?,?,?,?)").run(
          ticket.setId,
          selection.generationId,
          selection.sourceSnapshotId,
          captured.snapshot.reference.referenceEpoch,
          captured.inventory.inventorySha256,
          captured.inventory.mappingsSha256,
          captured.inventory.requirementsCount,
        );
        if (selection.composition) persistComposition(db, ticket.setId, selection.composition);
        if (hasProductionTable(db, "catalog_dependency_storage")) {
          function* tuples() {
            for (const mapping of captured.inventory.mappings())
              yield {
                family: mapping.family,
                key_json: JSON.stringify(mapping.key),
                evidence_json: JSON.stringify(mapping),
              };
          }
          appendCompactEvidence(db, ticket.setId, tuples());
        } else {
          const insert = db.prepare("INSERT INTO catalog_dependency_mappings VALUES(?,?,?,?)");
          for (const mapping of captured.inventory.mappings())
            insert.run(ticket.setId, mapping.family, JSON.stringify(mapping.key), JSON.stringify(mapping));
        }
        db.prepare("INSERT INTO catalog_activation_jobs VALUES(?,?,0,'prepared',?,?)").run(
          ticket.jobId,
          ticket.setId,
          JSON.stringify(captured.snapshot),
          diagnostic ?? null,
        );
      });
    }).immediate();
    preparations.set(ticket, { snapshot: captured.snapshot, assertHeld: selection.assertHeld });
    return ticket;
  } finally {
    captured.inventory.close();
    selection.close();
  }
}

export function cancelProductionActivation(db: Database.Database, ticket: PreparedProductionActivation): void {
  const prepared = preparations.get(ticket);
  assert(prepared, "Unknown production preparation ticket");
  db.transaction(() =>
    authorized(db, () => {
      const job = readJob(db, ticket.jobId);
      assert.equal(job.state, "prepared", "Activation job is no longer cancellable");
      db.prepare("UPDATE catalog_activation_jobs SET state='cancelled',revision=revision+1 WHERE job_id=?").run(
        ticket.jobId,
      );
    }),
  ).immediate();
}

/** Only token comparisons and atomic head/job/gate publication occur in this short transaction. */
export function switchProductionActivation(
  db: Database.Database,
  ticket: PreparedProductionActivation,
): ProductionActivationSnapshot {
  const prepared = preparations.get(ticket);
  assert(prepared, "Unknown production preparation ticket");
  prepared.assertHeld();
  return db
    .transaction(() => {
      assert.deepEqual(readProductionActivationSnapshot(db), prepared.snapshot, "Stale production activation switch");
      const job = readJob(db, ticket.jobId);
      assert.equal(job.state, "prepared", "Cancelled or changed production activation job");
      assert.equal(job.set_id, ticket.setId);
      assert.equal(job.expected_json, JSON.stringify(prepared.snapshot));
      assert.equal(readSet(db, ticket.setId).reference_epoch, prepared.snapshot.reference.referenceEpoch);
      authorized(db, () => {
        db.prepare("UPDATE catalog_activation_jobs SET state='pending-smoke',revision=revision+1 WHERE job_id=?").run(
          ticket.jobId,
        );
        db.prepare(`UPDATE catalog_activation_control SET activation_sequence=activation_sequence+1,
        previous_set_id=active_set_id,active_set_id=?,job_id=?,switched_reference_epoch=?,state='pending-smoke' WHERE id=1`).run(
          ticket.setId,
          ticket.jobId,
          BigInt(prepared.snapshot.reference.referenceEpoch),
        );
        changeCatalogWriterGate(db, prepared.snapshot.reference, "pending-smoke");
      });
      return readProductionActivationSnapshot(db);
    })
    .immediate();
}

/** Startup recovery repeats current-reference smoke under a fresh or still-held verified native lease. */
export function completeProductionLegacySmoke(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  receipt: LegacyCatalogReceipt,
  lease: VerifiedCatalogFileLease<object>,
): ProductionActivationSnapshot {
  const set = readSet(db, expected.head.activeSetId!);
  return completeSelectionSmoke(db, expected, legacySelection(receipt, lease, set.source_snapshot_id));
}
function completeSelectionSmoke(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  selection: ActivationSelection,
): ProductionActivationSnapshot {
  try {
    assert(!db.inTransaction && permissions.has(db), "Expected validated top-level production smoke connection");
    return completeSelectionSmokeWork(db, expected, selection);
  } finally {
    selection.close();
  }
}
function completeSelectionSmokeWork(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  selection: ActivationSelection,
): ProductionActivationSnapshot {
  const setAside = readSetAsideIds(db);
  for (const row of selection.registrations)
    assert(!setAside.has(row.generationId), "Smoke cannot include a set-aside component");
  selection.assertHeld();
  const inventory = db.transaction(() => {
    assert.deepEqual(readProductionActivationSnapshot(db), expected, "Stale production smoke snapshot");
    assert(
      expected.head.state === "pending-smoke" || expected.head.state === "blocked",
      "Production smoke is not pending",
    );
    return captureCatalogReferenceSnapshot(db, selection.metadataTables);
  })();
  try {
    const set = readSet(db, expected.head.activeSetId!);
    assert.equal(set.generation_id, selection.generationId, "Production smoke current generation changed");
    assert.equal(set.source_snapshot_id, selection.sourceSnapshotId, "Production smoke source changed");
    if (selection.composition)
      assert.deepEqual(
        readProductionComposition(db, set.set_id),
        selection.composition,
        "Registered production composition changed",
      );
    assert.equal(
      set.reference_epoch,
      expected.reference.referenceEpoch,
      "Reference changes require new activation evidence",
    );
    assert.equal(
      inventory.inventorySha256,
      set.inventory_sha256,
      "Current user inventory differs from activation preparation",
    );
    for (const row of selection.registrations)
      assert.deepEqual(
        db
          .prepare("SELECT receipt_json,receipt_sha256 FROM catalog_store_components WHERE generation_id=?")
          .get(row.generationId),
        { receipt_json: row.body, receipt_sha256: row.sha256 },
        "Registered catalog receipt changed",
      );
    {
      const resolver = selection.resolve;
      const compact = hasProductionTable(db, "catalog_dependency_storage");
      const stream = compact ? readCompactEvidence(db, set.set_id) : undefined;
      const registered = compact
        ? undefined
        : db.prepare(
            "SELECT evidence_json FROM catalog_dependency_mappings WHERE set_id=? AND family=? AND key_json=?",
          );
      if (!compact)
        assert.equal(
          (
            db.prepare("SELECT count(*) n FROM catalog_dependency_mappings WHERE set_id=?").get(set.set_id) as {
              n: number;
            }
          ).n,
          set.mappings_count,
          "Registered dependency count changed",
        );
      const mappingsSha256 = inventory.map((keys) => {
        const values = resolver(keys);
        for (const mapping of values) {
          if (stream) {
            const saved = stream.next();
            assert(!saved.done, "Registered dependency evidence ended early");
            assert.deepEqual(
              saved.value,
              { family: mapping.family, key_json: JSON.stringify(mapping.key), evidence_json: JSON.stringify(mapping) },
              "Registered compact dependency evidence changed",
            );
          } else
            assert.deepEqual(
              registered!.get(set.set_id, mapping.family, JSON.stringify(mapping.key)),
              { evidence_json: JSON.stringify(mapping) },
              "Registered dependency evidence changed",
            );
        }
        return values;
      }, false);
      if (stream) assert.equal(stream.next().done, true, "Registered compact dependency evidence has extra rows");
      assert.equal(inventory.requirementsCount, set.mappings_count);
      assert.equal(mappingsSha256, set.mappings_sha256);
    }
    return db
      .transaction(() => {
        assert.deepEqual(readProductionActivationSnapshot(db), expected, "Stale production smoke completion");
        selection.assertHeld();
        authorized(db, () => {
          db.prepare("UPDATE catalog_activation_jobs SET state='succeeded',revision=revision+1 WHERE job_id=?").run(
            expected.head.jobId!,
          );
          db.exec("UPDATE catalog_activation_control SET state='healthy' WHERE id=1");
          changeCatalogWriterGate(db, expected.reference, "healthy");
        });
        return readProductionActivationSnapshot(db);
      })
      .immediate();
  } finally {
    inventory.close();
    selection.close();
  }
}

export function blockProductionActivation(
  db: Database.Database,
  expected: ProductionActivationSnapshot,
  diagnostic: string,
  setAside?: ComponentSetAsideInput,
): ProductionActivationSnapshot {
  assert(diagnostic.length > 0 && diagnostic.length <= 2048, "Invalid production activation diagnostic");
  const record = setAside ? componentSetAsideRecord(expected, setAside) : undefined;
  return db
    .transaction(() => {
      assert.deepEqual(readProductionActivationSnapshot(db), expected, "Stale production smoke failure");
      assert.equal(expected.head.state, "pending-smoke", "Production activation is not pending smoke");
      if (record)
        validateComponentSetAside(db, record, {
          job_id: expected.head.jobId!,
          set_id: expected.head.activeSetId!,
          state: "blocked",
        });
      authorized(db, () => {
        db.prepare(
          "UPDATE catalog_activation_jobs SET state='blocked',revision=revision+1,diagnostic=? WHERE job_id=?",
        ).run(record ? JSON.stringify(record) : diagnostic, expected.head.jobId!);
        db.exec("UPDATE catalog_activation_control SET state='blocked' WHERE id=1");
        changeCatalogWriterGate(db, expected.reference, "blocked");
      });
      return readProductionActivationSnapshot(db);
    })
    .immediate();
}
