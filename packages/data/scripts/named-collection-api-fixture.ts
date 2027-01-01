// packages/data/scripts/named-collection-api-fixture.ts
//
// Authored offline production fixture helper for the named-collection HTTP
// regression. Synthetic-fixture classification: every input is authored here,
// but construction, upgrade, activation, reader/writer and preservation checks
// run through the real production stores. This module intentionally imports no
// application or test-runner code; it only builds/inspects/lifecycles stores.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalNamedCollectionNameKey } from "@mtg-tool/shared";
import Database from "better-sqlite3";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import {
  type CatalogRowDigest,
  catalogSequencesSha256,
  catalogTableDigest,
  createLegacyCatalogCache,
} from "../src/catalog-legacy-component.js";
import {
  type ProductionActivationSnapshot,
  cancelProductionActivation,
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import { openProductionCompositionReadStore } from "../src/catalog-production-composition-read-store.js";
import type { CatalogReadLease, CatalogReadStore } from "../src/catalog-read-store.js";
import {
  type CatalogReferenceControlIdentity,
  type CatalogReferenceToken,
  catalogSchemaSha256,
  readCatalogReferenceToken,
  validateCatalogReferenceControl,
  withCatalogReferenceToken,
} from "../src/catalog-reference-control.js";
import type { CatalogUserWritePlan, CatalogWriteStore } from "../src/catalog-user-writes.js";
import type { DatabaseConnection } from "../src/database.js";
import { openDatabase } from "../src/database.js";
import { activateCommanderProfile } from "../src/commander-profile-setup.js";
import { independentCommanderFactsSnapshot } from "../src/commander-facts-store.js";
import {
  commanderRulesProfileArtifactSchema,
  installCommanderRulesProfile,
} from "../src/commander-rules-profile-store.js";
import { catalogReviewBinding } from "../src/catalog-read-store.js";
import { createNamedImportedCollection } from "../src/named-collection-schema.js";
import { upgradeWishlistLists } from "../src/wishlist-lists-upgrade.js";
import { hasWishlistFacet, hasWishlistLists } from "../src/wishlist-schema.js";
import { upgradeWishlistSchema } from "../src/wishlist-upgrade.js";
import {
  installRegisteredDeckSchema,
  validateRegisteredDeckRows,
} from "../src/registered-decks-schema.js";
import { openImmutableCatalog } from "../src/catalog-verified-files.js";
import {
  unsealOwnedWindowsDirectory,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import {
  activateInitialProductionComposition,
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "./catalog-production-application.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";

const fixtureParent = fileURLToPath(
  new URL("../../../.local/named-collection-api/", import.meta.url),
);

const AUTHORED_MANUAL_SOURCE = "authored-manual";
const AUTHORED_TIMESTAMP = "2026-10-10T00:00:00.000Z";
const KNOWN_UNRESOLVED_PRINTING = "20000000-0000-4000-8000-000000000099";

export interface NamedCollectionFixturePaths {
  readonly original: string;
  readonly originalBackup: string;
  readonly converted: string;
  readonly initialState: string;
  readonly oldBackup: string;
  readonly namedUpgrade: string;
  readonly namedCheckpoint: string;
}

export interface NamedCollectionFixturePins {
  readonly initialCheckpoint: string;
  readonly oldBackupManifest: string;
  readonly namedCheckpoint: string;
}

export interface NamedCollectionFixtureIds {
  readonly idA: string;
  readonly nsA: string;
  readonly idB: string;
  readonly nsB: string;
  readonly manualId: string;
  readonly manualNamespace: string;
  readonly originalImportId: string;
  readonly originalImportNamespace: string;
}

export interface NamedCollectionFixtureSnapshot {
  readonly digests: Readonly<Record<string, CatalogRowDigest>>;
  readonly sequences: string;
  readonly schema: string;
  readonly reference: CatalogReferenceToken;
  readonly activation: ProductionActivationSnapshot;
}

export interface NamedCollectionFixtureSourceState {
  readonly namespace: string;
  readonly head: string | null;
  readonly previousHead: string | null;
  readonly batches: ReadonlyArray<Record<string, unknown>>;
  readonly snapshots: ReadonlyArray<Record<string, unknown>>;
  readonly lots: ReadonlyArray<Record<string, unknown>>;
}

export interface NamedCollectionFixtureCounters {
  acquisitions: number;
  releases: number;
  applies: number;
  delegateFailures: number;
}

export interface NamedCollectionFixtureCountedStores {
  readonly counters: NamedCollectionFixtureCounters;
  readonly reader: CatalogReadStore;
  readonly writer: CatalogWriteStore;
  setAcquireFailure(value: boolean): void;
}

export type ProductionStores = Awaited<ReturnType<typeof openProductionApplicationStores>>;

/** Retries one failed Windows ACL unseal start; a second failure still throws. */
export function retryUnseal(unseal: () => void): void {
  try {
    unseal();
  } catch {
    unseal();
  }
}

export interface NamedCollectionFixture {
  readonly root: string;
  readonly paths: NamedCollectionFixturePaths;
  readonly pins: NamedCollectionFixturePins;
  readonly ids: NamedCollectionFixtureIds;
  readonly printingId: string;
  readonly finish: string;
  readonly csvA: string;
  readonly csvB: string;
  readonly csvCorrection: string;
  readonly correctionsForWarning: ReadonlyArray<{ rowNumber: number; printingId: string }>;
  readonly stores: ProductionStores;
  readonly counted: NamedCollectionFixtureCountedStores;
  openOldStores(): Promise<ProductionStores>;
  reopenStores(): Promise<ProductionStores>;
  acquireFreshValidatedLease(): Promise<CatalogReadLease>;
  withLease<T>(work: (lease: CatalogReadLease) => T | Promise<T>): Promise<T>;
  takeSnapshot(): Promise<NamedCollectionFixtureSnapshot>;
  sourceState(namespace: string): Promise<NamedCollectionFixtureSourceState>;
  componentHashes(): Promise<Readonly<Record<string, string>>>;
  originalRows(): Promise<Readonly<Record<string, ReadonlyArray<Record<string, unknown>>>>>;
  preserveFailureReceipt(receipt: unknown): Promise<void>;
  dispose(): Promise<void>;
}

export function namedCollectionFixtureSnapshotOf(connection: DatabaseConnection): NamedCollectionFixtureSnapshot {
  const sqlite = connection.sqlite;
  const tables = (
    sqlite
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[]
  ).map((row) => row.name);
  const digests: Record<string, CatalogRowDigest> = {};
  for (const table of tables) digests[table] = catalogTableDigest(sqlite, table);
  return {
    digests,
    sequences: catalogSequencesSha256(sqlite),
    schema: catalogSchemaSha256(sqlite),
    reference: readCatalogReferenceToken(sqlite),
    activation: readProductionActivationSnapshot(sqlite),
  };
}

export function namedCollectionFixtureSourceStateOf(connection: DatabaseConnection, namespace: string): NamedCollectionFixtureSourceState {
  const sqlite = connection.sqlite;
  const headRow = sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
    .get(namespace) as { active_snapshot_id: string } | undefined;
  const head = headRow?.active_snapshot_id ?? null;
  const active = head
    ? (sqlite
        .prepare("SELECT previous_snapshot_id FROM collection_snapshots WHERE id=?")
        .get(head) as { previous_snapshot_id: string | null } | undefined)
    : undefined;
  const lots = head
    ? (sqlite
        .prepare(
          `SELECT lot.* FROM collection_snapshot_lots member
             JOIN inventory_lots lot ON lot.id=member.inventory_lot_id
            WHERE member.snapshot_id=? ORDER BY lot.id`,
        )
        .all(head) as Record<string, unknown>[])
    : [];
  return {
    namespace,
    head,
    previousHead: active?.previous_snapshot_id ?? null,
    batches: sqlite
      .prepare("SELECT * FROM import_batches WHERE source_namespace=? ORDER BY id")
      .all(namespace) as Record<string, unknown>[],
    snapshots: sqlite
      .prepare("SELECT * FROM collection_snapshots WHERE source_namespace=? ORDER BY rowid")
      .all(namespace) as Record<string, unknown>[],
    lots,
  };
}

function createCountedStores(source: { reader: CatalogReadStore; writer: CatalogWriteStore }): NamedCollectionFixtureCountedStores {
  const counters: NamedCollectionFixtureCounters = {
    acquisitions: 0,
    releases: 0,
    applies: 0,
    delegateFailures: 0,
  };
  let failAcquire = false;
  const reader: CatalogReadStore = {
    async acquire() {
      if (failAcquire) {
        counters.delegateFailures += 1;
        throw new Error("Injected delegate acquire failure");
      }
      // Preserve the exact lease object identity: downstream core write
      // authority is keyed by that object, so no synthetic lease may be created.
      const lease = await source.reader.acquire();
      counters.acquisitions += 1;
      const original = lease.release.bind(lease);
      let released = false;
      lease.release = () => {
        if (released) return;
        released = true;
        counters.releases += 1;
        original();
      };
      return lease;
    },
  };
  const writer: CatalogWriteStore = {
    async apply(lease, plan) {
      counters.applies += 1;
      return source.writer.apply(lease, plan);
    },
  };
  return {
    counters,
    reader,
    writer,
    setAcquireFailure(value: boolean) {
      failAcquire = value;
    },
  };
}

async function hostFixtureRoot(parent = fixtureParent): Promise<string> {
  await mkdir(parent, { recursive: true });
  return await mkdtemp(join(parent, "fixture-"));
}

/**
 * Reuses the committed compact-evidence rehearsal's authored activation advance:
 * each switch moves the head so a later destination-only upgrade has retained
 * active/previous evidence plus retired history to write. Fixture/proof only;
 * it never selects an application store.
 */
export async function advanceProductionComposition(
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
  count: number,
): Promise<void> {
  assert(Number.isSafeInteger(count) && count >= 1 && count <= 10, "Authored advance count outside fixture boundary");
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
      assert(typeof source === "string" && source, "Preserved All Cards source head required");
      const input = {
        components: [{ kind: "legacy" as const, generationId: "legacy-baseline" as const, receipt: handle.legacy, lease }],
        currentGenerationId: "legacy-baseline",
        historicalFallbackOrder: [],
        legacySourceSnapshotId: source,
      };
      cancelProductionActivation(db, prepareProductionCompositionActivation(db, input));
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

/** Fixture-only destination upgrade: add the current registered-deck facet to an authored named V1 store. */
export async function addRegisteredDeckFixtureFacet(
  checkpointPath: string,
  controls: CatalogReferenceControlIdentity,
): Promise<{ controls: CatalogReferenceControlIdentity; controlFormat: string; pin: string }> {
  const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
    controlFormat: string;
    controls: CatalogReferenceControlIdentity;
    userFile: string;
  };
  assert.equal(checkpoint.userFile, "user.sqlite");
  const db = new Database(join(dirname(checkpointPath), "user.sqlite"), { fileMustExist: true });
  try {
    validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
    const before = readProductionActivationSnapshot(db);
    assert.equal(before.head.state, "healthy", "Fixture facet upgrade requires a healthy composition");
    const expected = new Database(":memory:");
    let schemaSha256: string;
    try {
      for (const type of ["table", "index", "trigger"])
        for (const row of db
          .prepare(
            "SELECT sql FROM sqlite_master WHERE type=? AND name NOT LIKE 'sqlite_%' AND sql IS NOT NULL ORDER BY name",
          )
          .all(type) as { sql: string }[])
          expected.exec(row.sql);
      assert.equal(catalogSchemaSha256(expected), controls.schemaSha256, "Fixture source DDL cannot be reproduced");
      expected.transaction(() => installRegisteredDeckSchema(expected)).immediate();
      schemaSha256 = catalogSchemaSha256(expected);
    } finally {
      expected.close();
    }
    const nextControls = { ...controls, schemaSha256 };
    withCatalogReferenceToken(db, before.reference, () => {
      assert.equal(catalogSchemaSha256(db), controls.schemaSha256, "Fixture source schema changed");
      assert.deepEqual(readProductionActivationSnapshot(db), before, "Fixture source head changed");
      installRegisteredDeckSchema(db);
      assert.equal(catalogSchemaSha256(db), nextControls.schemaSha256, "Unexpected fixture facet DDL");
      validateRegisteredDeckRows(db);
      assert.deepEqual(readProductionActivationSnapshot(db), before, "Fixture facet changed the reference/head");
    });
    validateCatalogReferenceControl(db, nextControls, productionCompositionExtensionFor(db));
    const controlFormat = checkpoint.controlFormat.replace(
      /-named-collections-v1$/u,
      "-named-collections-registered-decks-v1",
    );
    assert.notEqual(controlFormat, checkpoint.controlFormat, "Fixture checkpoint is not a named V1 store");
    await writeFile(
      checkpointPath,
      `${JSON.stringify({ ...checkpoint, controls: nextControls, controlFormat }, null, 2)}\n`,
    );
    return { controls: nextControls, controlFormat, pin: await sha256File(checkpointPath) };
  } finally {
    db.close();
  }
}

/** Fixture-only update: rebuild the single authored wishlist as the multi-list wishlist facet. */
export async function addWishlistListsFixtureFacet(
  checkpointPath: string,
  controls: CatalogReferenceControlIdentity,
): Promise<{ controls: CatalogReferenceControlIdentity; pin: string }> {
  const checkpoint = JSON.parse(await readFile(checkpointPath, "utf8")) as {
    controlFormat: string;
    controls: CatalogReferenceControlIdentity;
    userFile: string;
  };
  assert.equal(checkpoint.userFile, "user.sqlite");
  const db = new Database(join(dirname(checkpointPath), "user.sqlite"), { fileMustExist: true });
  try {
    validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
    if (!hasWishlistFacet(db)) controls = upgradeWishlistSchema(db, controls).controls;
    if (!hasWishlistLists(db)) controls = upgradeWishlistLists(db, controls).controls;
    validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
    await writeFile(checkpointPath, `${JSON.stringify({ ...checkpoint, controls }, null, 2)}\n`);
    return { controls, pin: await sha256File(checkpointPath) };
  } finally {
    db.close();
  }
}

async function seedBundledModernRulesProfile(stores: ProductionStores): Promise<void> {
  const artifact = commanderRulesProfileArtifactSchema.parse(
    JSON.parse(
      await readFile(new URL("../../../data/rules-profiles/modern-2026-09-25-v1.json", import.meta.url), "utf8"),
    ),
  );
  assert.equal(artifact.format, "modern-paper", "Bundled Modern rules format drift");
  const lease = await stores.reader.acquire();
  let catalogSourceSnapshotId: string;
  let factsSourceSnapshotId: string | null;
  try {
    catalogSourceSnapshotId = catalogReviewBinding(lease).sourceSnapshotId;
    const facts = independentCommanderFactsSnapshot(lease.connection);
    factsSourceSnapshotId = facts.state === "available" ? facts.snapshotId : null;
  } finally {
    lease.release();
  }
  const result = await activateCommanderProfile(
    { reader: stores.reader, writer: stores.writer },
    [
      {
        artifact,
        catalogSourceSnapshotId,
        factsSourceSnapshotId,
        evaluatorVersion: "commander-legality-v1",
      },
    ],
    { format: artifact.format, clock: () => new Date(AUTHORED_TIMESTAMP) },
  );
  assert.equal(result.decision, "applied", "Bundled Modern rules profile must be installed once");
}

/**
 * Builds the authored production fixture and returns a handle with typed
 * construction/inspection/lifecycle helpers. The caller owns app construction.
 */
export async function createNamedCollectionFixture(options:{commanderFacts?:boolean;comparisonUnknownLots?:number;comparisonKnownLots?:number;comparisonPrintings?:number;seedOriginal?:(sqlite:Database.Database)=>void;distinctCards?:boolean;parent?:string;onCreated?:(root:string)=>Promise<void>;seedModernProfile?:boolean;wishlistLists?:boolean}={}): Promise<NamedCollectionFixture> {
  assert(Number.isInteger(options.comparisonUnknownLots ?? 0) && (options.comparisonUnknownLots ?? 0) >= 0 && (options.comparisonUnknownLots ?? 0) <= 2000, "Authored comparison lot count outside fixture boundary");
  assert(Number.isInteger(options.comparisonKnownLots ?? 0) && (options.comparisonKnownLots ?? 0) >= 0 && (options.comparisonKnownLots ?? 0) <= 2000, "Authored known comparison lot count outside fixture boundary");
  const commanderFacts = options.commanderFacts === true;
  const root = await hostFixtureRoot(options.parent);
  let constructingStores: ProductionStores | undefined;
  try {
  await options.onCreated?.(root);
  const paths: NamedCollectionFixturePaths = {
    original: join(root, "fixture.sqlite"),
    originalBackup: join(root, "original.sqlite"),
    converted: join(root, "converted"),
    initialState: join(root, "store"),
    oldBackup: join(root, "old-backup"),
    namedUpgrade: join(root, "named-upgrade"),
    namedCheckpoint: join(root, "named-upgrade", "restoration.json"),
  };

  // 1) Authored schema-15 fixture, then an empty authored manual source on the
  //    ORIGINAL authored schema before backup. No private rows or live input.
  const originalPath = await createMigrationFixture(root, true, true, options.comparisonPrintings, options.distinctCards);
  assert.equal(originalPath, paths.original, "Fixture path drift");
  {
    const db = openDatabase(paths.original);
    try {
      const catalogSourceSnapshotId = db.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").pluck().get() as string;
      installCommanderRulesProfile(db, {
        catalogSourceSnapshotId,
        installedAt: "2026-09-28T00:00:00.000Z",
        artifact: {
          schemaVersion: 1, profileId: "fixture-profile", format: "commander-paper-multiplayer",
          effectiveDate: "2026-09-28", updatePolicy: "new-profile-on-source-change",
          sources: ["commander-format-page", "rules-index", "comprehensive-rules", "banned-restricted-list"].map((kind, index) => ({
            kind, url: `https://rules.example.test/${kind}`, retrievedAt: "2026-09-28T00:00:00.000Z",
            declaredEffectiveDate: "2026-09-28", contentSha256: String(index + 1).repeat(64),
          })),
          bannedEnglishNames: ["Fixture Dawn // Fixture Dusk"], conditionalRestrictions: [],
        },
      });
      db.sqlite
        .prepare(
          "INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,?,?,?)",
        )
        .run(AUTHORED_MANUAL_SOURCE, "manual", AUTHORED_TIMESTAMP, AUTHORED_TIMESTAMP);
      options.seedOriginal?.(db.sqlite);
      // The migrated fixture lot belongs to the migrated import source; keep the
      // authored store internally consistent for the production comparator.
      db.sqlite.prepare("UPDATE inventory_lots SET source_namespace='fixture' WHERE id='new-lot'").run();
      if (options.comparisonUnknownLots || options.comparisonKnownLots) {
        // Explicit authored pre-upgrade state, never an importer validation bypass.
        // Keep this selected source internally consistent for the production comparator.
        const authoredPrinting = db.sqlite.prepare("SELECT printing_id FROM inventory_lots WHERE id='new-lot'").pluck().get() as string;
        const authoredOracle = db.sqlite.prepare("SELECT oracle_id FROM inventory_lots WHERE id='new-lot'").pluck().get() as string;
        const insert = db.sqlite.prepare("INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at) VALUES(?,NULL,?,NULL,'unknown','en',1,'manual','fixture',?)");
        const member = db.sqlite.prepare("INSERT INTO collection_snapshot_lots(snapshot_id,inventory_lot_id) VALUES('new-collection',?)");
        db.sqlite.transaction(() => {
          for (let i = 0; i < (options.comparisonUnknownLots ?? 0); i++) {
            const id = `ia83-authored-unresolved-${i}`;
            insert.run(id, authoredPrinting, AUTHORED_TIMESTAMP);
            member.run(id);
          }
          const known = db.sqlite.prepare("INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,source_kind,source_namespace,created_at) VALUES(?,?,?,'foil','unknown','en',1,'manual','fixture',?)");
          for (let i = 0; i < (options.comparisonKnownLots ?? 0); i++) {
            const id = `ia83-authored-known-${i}`;
            known.run(id, authoredOracle, authoredPrinting, AUTHORED_TIMESTAMP);
            member.run(id);
          }
        })();
      }
    } finally {
      db.close();
    }
  }

  // 2) Verified backup -> production conversion -> composition bootstrap.
  {
    const db = openDatabase(paths.original);
    try {
      await createVerifiedBackup(db, paths.originalBackup);
    } finally {
      db.close();
    }
  }
  await convertVerifiedCatalogBackup({
    verifiedBackupPath: paths.originalBackup,
    destinationDirectory: paths.converted,
  });
  const initial = await initializeProductionCatalogStore({
    conversionDirectory: paths.converted,
    destinationDirectory: paths.initialState,
    composition: true,
    commanderFacts,
    evidenceLayout: "legacy",
  });
  assert.equal(initial.controlFormat, commanderFacts?"composition-facts-v1":"composition-v1", "Initial bootstrap format drift");

  const pins: {
    initialCheckpoint: string;
    oldBackupManifest: string;
    namedCheckpoint: string;
  } = {
    initialCheckpoint: await sha256File(join(paths.initialState, "initialization.json")),
    oldBackupManifest: "",
    namedCheckpoint: "",
  };
  const oldHandle = await readProductionApplicationHandle(
    join(paths.initialState, "initialization.json"),
    pins.initialCheckpoint,
  );
  await activateInitialProductionComposition(oldHandle);
  await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: paths.oldBackup });
  pins.oldBackupManifest = await sha256File(join(paths.oldBackup, "backup.json"));

  // 3) Destination-only named-collections upgrade with the exact pinned hash.
  await restoreProductionCompositionBackup({
    ...oldHandle,
    backupDirectory: paths.oldBackup,
    destinationDirectory: paths.namedUpgrade,
    namedCollectionsUpgrade: { backupManifestSha256: pins.oldBackupManifest },
  });
  pins.namedCheckpoint = await sha256File(paths.namedCheckpoint);
  const namedHandle = await readProductionApplicationHandle(paths.namedCheckpoint, pins.namedCheckpoint);
  const registeredFacet = await addRegisteredDeckFixtureFacet(paths.namedCheckpoint, namedHandle.controls);
  pins.namedCheckpoint = registeredFacet.pin;
  if (options.wishlistLists) {
    const listsFacet = await addWishlistListsFixtureFacet(paths.namedCheckpoint, registeredFacet.controls);
    pins.namedCheckpoint = listsFacet.pin;
  }
  let applicationCheckpoint = paths.namedCheckpoint;
  let applicationCheckpointPin = pins.namedCheckpoint;
  let handle = await readProductionApplicationHandle(applicationCheckpoint, applicationCheckpointPin);
  // 4) Actual production application stores (native protections from process start).
  const stores: ProductionStores = await openProductionApplicationStores(handle);
  constructingStores = stores;
  if (options.seedModernProfile !== false) await seedBundledModernRulesProfile(stores);

  const ids: { -readonly [Key in keyof NamedCollectionFixtureIds]: NamedCollectionFixtureIds[Key] } = {
    idA: randomUUID(),
    nsA: `collection-${randomUUID()}`,
    idB: randomUUID(),
    nsB: `collection-${randomUUID()}`,
    manualId: "",
    manualNamespace: AUTHORED_MANUAL_SOURCE,
    originalImportId: "",
    originalImportNamespace: "fixture",
  };

  let printingId: string;
  {
    const lease = await stores.reader.acquire();
    try {
      printingId = (
        lease.connection.sqlite
          .prepare("SELECT printing_id FROM inventory_lots WHERE id=?")
          .get("new-lot") as { printing_id: string }
      ).printing_id;
      const manual = lease.connection.sqlite
        .prepare(
          `SELECT n.id FROM named_collections n
             JOIN collection_sources s ON s.namespace=n.source_namespace
            WHERE s.source_kind='manual' AND n.source_namespace=?`,
        )
        .get(AUTHORED_MANUAL_SOURCE) as { id: string } | undefined;
      assert(manual, "Authored manual identity must be backfilled by the named upgrade");
      ids.manualId = manual.id;
      const originalImport = lease.connection.sqlite
        .prepare(
          `SELECT n.id FROM named_collections n
             JOIN collection_sources s ON s.namespace=n.source_namespace
            WHERE s.source_kind='import' AND n.source_namespace=?`,
        )
        .get("fixture") as { id: string } | undefined;
      assert(originalImport, "Original migrated import identity must exist");
      ids.originalImportId = originalImport.id;
    } finally {
      lease.release();
    }
  }
  assert(printingId, "Known fixture printing must be readable");

  // 5) Seed empty imported A/B identity metadata through the actual guarded writer.
  {
    const lease = await stores.reader.acquire();
    try {
      const plan: CatalogUserWritePlan<void> = {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply(user) {
          createNamedImportedCollection(user.sqlite, {
            id: ids.idA,
            sourceNamespace: ids.nsA,
            displayName: "Alpha",
            nameKey: canonicalNamedCollectionNameKey("Alpha"),
            createdAt: AUTHORED_TIMESTAMP,
            updatedAt: AUTHORED_TIMESTAMP,
          });
          createNamedImportedCollection(user.sqlite, {
            id: ids.idB,
            sourceNamespace: ids.nsB,
            displayName: "Bravo",
            nameKey: canonicalNamedCollectionNameKey("Bravo"),
            createdAt: AUTHORED_TIMESTAMP,
            updatedAt: AUTHORED_TIMESTAMP,
          });
        },
      };
      await stores.writer.apply(lease, plan);
    } finally {
      lease.release();
    }
  }

  const counted = createCountedStores(stores);
  let disposed = false;
  let closed = false;

  const fixture: NamedCollectionFixture = {
    root,
    paths,
    pins,
    ids,
    printingId,
    finish: "foil",
    csvA: `scryfall_id,quantity,finish\n${printingId},2,foil\n`,
    csvB: `scryfall_id,quantity,finish\n${printingId},5,foil\n`,
    csvCorrection: `scryfall_id,quantity,finish\n${KNOWN_UNRESOLVED_PRINTING},2,foil\n`,
    correctionsForWarning: Object.freeze([{ rowNumber: 2, printingId }]),
    stores,
    counted,
    async openOldStores() {
      return await openProductionApplicationStores(oldHandle);
    },
    async reopenStores() {
      const reopenedHandle = await readProductionApplicationHandle(applicationCheckpoint, applicationCheckpointPin);
      return await openProductionApplicationStores(reopenedHandle);
    },
    async acquireFreshValidatedLease() {
      const verified = await openProductionCompositionReadStore(handle);
      try {
        const lease = await verified.acquire();
        const release = lease.release.bind(lease);
        lease.release = () => { try { release(); } finally { verified.close(); } };
        return lease;
      } catch (error) { verified.close(); throw error; }
    },
    async withLease<T>(work: (lease: CatalogReadLease) => T | Promise<T>): Promise<T> {
      const lease = await stores.reader.acquire();
      try {
        return await work(lease);
      } finally {
        lease.release();
      }
    },
    async takeSnapshot() {
      return await this.withLease((lease) => namedCollectionFixtureSnapshotOf(lease.connection));
    },
    async sourceState(namespace: string) {
      return await this.withLease((lease) => namedCollectionFixtureSourceStateOf(lease.connection, namespace));
    },
    async componentHashes() {
      return {
        originalDatabase: await sha256File(paths.original),
        originalArchive: await sha256File(join(root, "fixture.gz")),
        initializationCheckpoint: await sha256File(join(paths.initialState, "initialization.json")),
        restorationCheckpoint: await sha256File(paths.namedCheckpoint),
        originalBackup: await sha256File(paths.originalBackup),
        oldBackupUser: await sha256File(join(paths.oldBackup, "user.sqlite")),
        namedLegacyComponent: await sha256File(
          join(paths.namedUpgrade, "components", "legacy-catalog.sqlite"),
        ),
        oldBackupManifest: await sha256File(join(paths.oldBackup, "backup.json")),
        oldBackupLegacyComponent: await sha256File(
          join(paths.oldBackup, "components", "legacy-catalog.sqlite"),
        ),
      };
    },
    async originalRows() {
      return await this.withLease((lease) => {
        const sqlite = lease.connection.sqlite;
        const read = (sql: string) =>
          sqlite.prepare(sql).all() as Record<string, unknown>[];
        return {
          inventory_lots: read(
            "SELECT * FROM inventory_lots WHERE id IN ('old-lot','new-lot') ORDER BY id",
          ),
          collection_snapshots: read(
            "SELECT * FROM collection_snapshots WHERE source_namespace='fixture' ORDER BY rowid",
          ),
          collection_snapshot_lots: read(
            "SELECT member.* FROM collection_snapshot_lots member JOIN collection_snapshots snapshot ON snapshot.id=member.snapshot_id WHERE snapshot.source_namespace='fixture' ORDER BY member.snapshot_id, member.inventory_lot_id",
          ),
          decks: read("SELECT * FROM decks ORDER BY id"),
          deck_versions: read("SELECT * FROM deck_versions ORDER BY id"),
          deck_heads: read("SELECT * FROM deck_heads ORDER BY deck_id"),
          deck_entries: read("SELECT * FROM deck_entries ORDER BY version_id, entry_id"),
          deck_presentations: read("SELECT * FROM deck_presentations ORDER BY deck_id"),
          commander_rules_profiles: read("SELECT * FROM commander_rules_profiles ORDER BY profile_id"),
          commander_rules_profile_heads: read(
            "SELECT * FROM commander_rules_profile_heads ORDER BY format",
          ),
        } satisfies Record<string, ReadonlyArray<Record<string, unknown>>>;
      });
    },
    async preserveFailureReceipt(receipt: unknown) {
      await writeFile(
        join(root, "failure-receipt.json"),
        `${JSON.stringify(receipt, null, 2)}\n`,
        { flag: "wx" },
      );
    },
    async dispose() {
      if (disposed) return;
      disposed = true;
      if (!closed) {
        closed = true;
        stores.close();
      }
      assert.equal(dirname(resolve(root)), resolve(fixtureParent), "Cleanup parent must be the authored fixture parent");
      assert(/^fixture-[^\\/]+$/u.test(basename(root)), "Cleanup restricted to an authored fixture root");
      await (async function unseal(path: string): Promise<void> {
        const bounded = relative(resolve(root), resolve(path));
        assert(bounded === "" || (!bounded.startsWith("..") && !resolve(path).startsWith("\\\\")), "Unseal path outside authored root");
        retryUnseal(() => unsealOwnedWindowsDirectory(path));
        for (const entry of await readdir(path, { withFileTypes: true })) {
          assert(!entry.isSymbolicLink(), "Authored fixture cleanup refuses symlinks or junctions");
          const child = join(path, entry.name);
          if (entry.isDirectory()) await unseal(child);
          else retryUnseal(() => unsealOwnedWindowsFile(child));
        }
      })(root);
      await rm(root, { recursive: true, force: true });
    },
  };
  return fixture;
  } catch (error) {
    constructingStores?.close();
    await writeFile(join(root, "creation-failure-receipt.json"), JSON.stringify({ error: error instanceof Error ? error.stack : String(error), root }, null, 2), { flag: "wx" });
    throw error;
  }
}

/** Closes a separately opened production store handle exactly once. */
export function closeProductionStores(stores: ProductionStores): void {
  stores.close();
}

