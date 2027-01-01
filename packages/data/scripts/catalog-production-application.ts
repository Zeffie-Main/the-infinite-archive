// Explicit operator-selected, independently hash-pinned production checkpoints.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { z } from "zod";
import { backupPriceHistoryPath, createVerifiedBackup, sha256File } from "../src/backup.js";
import { openCatalogFileGuard } from "../src/catalog-file-guard.js";
import { scryfallBulkItemSchema } from "../src/scryfall-client.js";
import {
  SCRYFALL_ALL_CARDS_FEED,
  SCRYFALL_CATALOG_PROVIDER,
  SCRYFALL_CATALOG_SOURCE_SCHEMA,
} from "../src/catalog-source.js";
import { stageScryfallCatalog } from "../src/catalog-staging.js";
import {
  catalogSequencesSha256,
  catalogTableDigest,
  createLegacyCatalogCache,
  legacyCatalogTables,
} from "../src/catalog-legacy-component.js";
import { importBatchHashIndexKind } from "../src/import-batch-index.js";
import {
  cleanupCatalogStampTemps,
  fullCatalogVerificationStamps,
  openImmutableCatalog,
  type VerifiedCatalogFileLease,
} from "../src/catalog-verified-files.js";
import { openDatabase, assertCurrentUserStoreFile, type DatabaseConnection } from "../src/database.js";
import { CURRENT_SCHEMA_VERSION, getSchemaVersion } from "../src/migrations.js";
import { CURRENT_STORE_REQUIRED } from "../src/registered-decks-schema.js";
import {
  productionCompositionExtensionFor,
  readProductionActivationSnapshot,
  prepareProductionCompositionActivation,
  switchProductionActivation,
  completeProductionCompositionSmoke,
  type ProductionActivationSnapshot,
} from "../src/catalog-production-activation.js";
import {
  type CatalogReferenceControlIdentity,
  createCatalogStartupValidation,
  consumeCatalogStartupValidation,
  hasCommanderProfileActivationStorage,
  hasOpenDeckFormats,
  hasRulesProfileFormats,
  validateCatalogReferenceControl,
} from "../src/catalog-reference-control.js";
import {
  openProductionCompositionReadStore,
  openProductionCompositionWriteStore,
  ProductionStoreUnhealthyError,
} from "../src/catalog-production-composition-read-store.js";
import type { ProductionLegacyReadStoreOptions } from "../src/catalog-production-read-store.js";
import { upgradeCommanderProfileActivationSchema } from "../src/commander-profile-activation-upgrade.js";
import { InsufficientConversionCapacityError } from "../src/conversion-capacity.js";
import { upgradeDeckEntryCategorySchema } from "../src/deck-entry-category-upgrade.js";
import { upgradeDeckFormatSchema } from "../src/deck-format-upgrade.js";
import { hasDeckVersionChecksTable } from "../src/deck-version-checks-schema.js";
import { upgradeDeckVersionChecksSchema } from "../src/deck-version-checks-upgrade.js";
import { hasTradesTable } from "../src/trades-schema.js";
import { upgradeTradesSchema } from "../src/trades-upgrade.js";
import { upgradeDeckVersionTokensSchema } from "../src/deck-version-tokens-upgrade.js";
import { upgradeInventoryLotFlagsSchema, upgradeInventoryLotProxySchema } from "../src/inventory-lot-proxy-upgrade.js";
import { hasInventoryLotFlags, hasMergedProxyState } from "../src/lot-proxy-status.js";
import { upgradeBinderPresentationSchema } from "../src/named-collection-presentation-upgrade.js";
import { hasBinderPresentationFacet } from "../src/named-collection-schema.js";
import { upgradeRulesProfileFormatSchema } from "../src/rules-profile-format-upgrade.js";
import { upgradeWishlistLists, wishlistListsUpgradeTables } from "../src/wishlist-lists-upgrade.js";
import { hasWishlistFacet, hasWishlistLists } from "../src/wishlist-schema.js";
import { upgradeWishlistSchema } from "../src/wishlist-upgrade.js";
import { managedBackupFileNames } from "./catalog-managed-backup.js";
import { openClosedUser } from "./catalog-production-composition-backup.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  absoluteLocalConversionPath,
  capacityForConversion,
  flush,
  localConversionPath,
  openPosixComponentDirectories,
  plainPath,
  unsealOwnedWindowsDirectory,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";
import { readBundledCatalog, unpackBundledCatalog } from "./catalog-bundled-first-run.js";
import {
  convertVerifiedCatalogBackup,
  type FirstRunConversion,
  prepareFirstRunConversion,
} from "./catalog-production-conversion.js";
import {
  createProductionCatalogMaintenanceStore,
  type ProductionRefreshConfiguration,
  type ProductionRulesDataConfiguration,
} from "./catalog-production-maintenance.js";

const sha = z.string().regex(/^[a-f0-9]{64}$/u);
// Additional publication evidence remains covered by the caller's independently supplied full-file hash.
const currentControlFormats = new Set([
  "composition-compact-evidence-v2",
  "composition-named-collections-registered-decks-v1",
  "composition-facts-named-collections-registered-decks-v1",
]);

// An app update writes a new user file and checkpoint as one same-id pair beside the originals (#1919).
const uuidPattern = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const upgradedCheckpointName = new RegExp(`^restoration-upgrade-(${uuidPattern})\\.json$`, "u");
const upgradedUserFileName = (id: string) => `user-upgrade-${id}.sqlite`;
function checkpointUserFileName(checkpointPath: string): string {
  const id = upgradedCheckpointName.exec(basename(checkpointPath))?.[1];
  return id ? upgradedUserFileName(id) : "user.sqlite";
}

/** Pure admission predicate: only the current registered-deck checkpoint formats pass. */
export function isCurrentControlFormat(value: unknown): boolean {
  return typeof value === "string" && currentControlFormats.has(value);
}

/**
 * Early application admission: the raw checkpoint names a current store and the
 * user file has the registered-deck facet with no retired ledger marker. This
 * runs before checkpointSchema so an old control format never becomes a ZodError.
 */
export async function assertCurrentStoreCheckpoint(checkpointPath: string): Promise<void> {
  const path = localConversionPath(checkpointPath);
  const raw = JSON.parse(await readFile(path, "utf8")) as { controlFormat?: unknown; userFile?: unknown } | null;
  if (
    !raw ||
    typeof raw !== "object" ||
    !isCurrentControlFormat(raw.controlFormat) ||
    (raw.userFile !== undefined && raw.userFile !== checkpointUserFileName(path))
  )
    throw new Error(CURRENT_STORE_REQUIRED);
  assertCurrentUserStoreFile(join(dirname(path), checkpointUserFileName(path)));
}

const checkpointSchema = z.object({
  format: z.literal("mtg-tool-catalog-store-v1"),
  controlFormat: z.enum([
    "composition-compact-evidence-v3",
    "composition-compact-evidence-v2",
    "composition-v1",
    "composition-facts-v1",
    "composition-named-collections-v1",
    "composition-facts-named-collections-v1",
    "composition-named-collections-registered-decks-v1",
    "composition-facts-named-collections-registered-decks-v1",
  ]),
  stage: z.enum(["initialized-pending-legacy-activation", "restored-awaiting-application-selection"]),
  selectable: z.literal(false),
  userFile: z.string(),
  controls: z.strictObject({
    format: z.literal("mtg-tool-catalog-store-v1"),
    storeId: z.uuid(),
    originUserSha256: sha,
    schemaSha256: sha,
  }),
  legacy: z.strictObject({
    identity: z.strictObject({
      path: z.literal("components/legacy-catalog.sqlite"),
      format: z.literal("mtg-tool-catalog-conversion-v1"),
      schemaVersion: z.literal(1),
      normalizationVersion: z.literal("preserved-schema-15"),
      runtimeVersion: z.string().min(1),
      sourceManifestSha256: sha,
      sha256: sha,
      sizeBytes: z.number().int().positive(),
    }),
    schemaSha256: sha,
    originDatabaseSha256: sha,
    sourceSnapshotIds: z.array(z.string().min(1)).min(1),
    rows: z.array(z.strictObject({ table: z.string(), rows: z.number().int().nonnegative(), sha256: sha })),
    sequencesSha256: sha,
  }),
});

const refreshConfigurationSchema = z.strictObject({
  format: z.literal("mtg-tool-catalog-refresh-configuration-v1"),
  source: z.literal("latest-scryfall").optional(),
  candidate: z.strictObject({
    kind: z.enum(["authored-offline-archive", "permitted-scryfall-archive"]),
    generationId: z
      .string()
      .regex(/^[a-z][a-z0-9-]{0,63}$/u)
      .refine((id) => id !== "legacy-baseline"),
    compressedFilePath: z.string().min(1),
    compressedSha256: sha,
    retrievedAt: z.iso.datetime({ offset: true }),
    bulkItem: z
      .object({
        id: z.uuid(),
        type: z.literal("all_cards"),
        name: z.string().trim().min(1),
        updated_at: z.iso.datetime({ offset: true }),
        jsonl_download_uri: z.url().refine((url) => url.startsWith("https://")),
        compressed_size: z.number().int().positive(),
      })
      .passthrough(),
    batchSize: z.number().int().positive().max(10000).optional(),
    minimumRecords: z.number().int().positive().optional(),
    maximumLineBytes: z.number().int().positive().optional(),
    maximumUncompressedBytes: z.number().int().positive().optional(),
  }),
});

/** Hash-pinned operator configuration selects local-archive or explicit latest-Scryfall refresh. */
export async function readProductionRefreshConfiguration(
  configurationPath: string,
  expectedSha256: string,
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
): Promise<ProductionRefreshConfiguration> {
  sha.parse(expectedSha256);
  const path = localConversionPath(configurationPath);
  const guard = openCatalogFileGuard(path);
  try {
    const bytes = await readFile(path);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      expectedSha256,
      "Reviewed refresh configuration hash changed",
    );
    const configuration = refreshConfigurationSchema.parse(JSON.parse(bytes.toString("utf8")));
    const candidate = configuration.candidate;
    assert(!configuration.source || candidate.kind === "permitted-scryfall-archive", "Latest refresh requires a permitted Scryfall source");
    const compressedFilePath = localConversionPath(candidate.compressedFilePath);
    if (!configuration.source) {
      // A retired refresh input must not prevent opening an already validated store.
      await plainPath(compressedFilePath, "file").catch((error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;
      });
    }
    guard.assertHeld();
    return {
      ...(configuration.source ? { source: configuration.source } : {}),
      candidate: {
        ...candidate,
        compressedFilePath,
        directory: join(dirname(handle.userPath), "components", candidate.generationId),
      },
    };
  } finally {
    guard.close();
  }
}

const rulesDataLimit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const rulesDataConfigurationSchema = z.union([
  z.strictObject({
    format: z.literal("mtg-tool-rules-data-configuration-v1"),
    archive: z.strictObject({ path: z.string().min(1), sha256: sha, bulkItem: scryfallBulkItemSchema.refine(item => item.type === "oracle_cards") }),
    minimumRecords: rulesDataLimit.optional(), maximumDownloadBytes: rulesDataLimit.optional(),
    maximumLineBytes: rulesDataLimit.optional(), maximumUncompressedBytes: rulesDataLimit.optional(),
  }),
  z.strictObject({
    format: z.literal("mtg-tool-rules-data-configuration-v1"), source: z.literal("latest-scryfall"),
    minimumRecords: rulesDataLimit, maximumDownloadBytes: rulesDataLimit,
    maximumLineBytes: rulesDataLimit, maximumUncompressedBytes: rulesDataLimit,
  }),
]);

/** Hash-pinned operator selection of a verified archive or bounded latest-Scryfall Oracle refresh. */
export async function readProductionRulesDataConfiguration(configurationPath: string, expectedSha256: string,
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>): Promise<ProductionRulesDataConfiguration> {
  sha.parse(expectedSha256);
  const path = localConversionPath(configurationPath);
  const guard = openCatalogFileGuard(path);
  try {
    const bytes = await readFile(path);
    assert.equal(createHash("sha256").update(bytes).digest("hex"), expectedSha256, "Reviewed rules-data configuration hash changed");
    const input = rulesDataConfigurationSchema.parse(JSON.parse(bytes.toString("utf8")));
    const workingDirectory = join(dirname(handle.userPath), "rules-data-staging");
    if ("source" in input) {
      guard.assertHeld();
      const { format: _format, ...configuration } = input;
      return { ...configuration, workingDirectory };
    }
    const archivePath = localConversionPath(input.archive.path);
    await plainPath(archivePath, "file");
    guard.assertHeld();
    const { format: _format, ...configuration } = input;
    return { ...configuration, archive: { ...input.archive, path: archivePath }, workingDirectory };
  } finally { guard.close(); }
}

export async function readProductionApplicationHandle(
  checkpointPath: string,
  expectedSha256: string,
  options: { requireUserFile?: boolean } = {},
) {
  sha.parse(expectedSha256);
  const path = localConversionPath(checkpointPath);
  assert(
    ["initialization.json", "restoration.json"].includes(basename(path)) || upgradedCheckpointName.test(basename(path)),
    "Published production checkpoint required",
  );
  const guard = openCatalogFileGuard(path);
  try {
    const bytes = await readFile(path);
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      expectedSha256,
      "Reviewed production checkpoint hash changed",
    );
    const checkpoint = checkpointSchema.parse(JSON.parse(bytes.toString("utf8")));
    assert.equal(
      basename(path) === "initialization.json",
      checkpoint.stage === "initialized-pending-legacy-activation",
      "Production checkpoint name does not match its stage",
    );
    assert.equal(checkpoint.userFile, checkpointUserFileName(path), "Production checkpoint names another user file");
    const userPath = join(dirname(path), checkpoint.userFile);
    assert.deepEqual(
      checkpoint.legacy.rows.map((row) => row.table),
      legacyCatalogTables,
    );
    // Independent backup recovery must not require a surviving original user file.
    if (options.requireUserFile !== false) await plainPath(userPath, "file");
    guard.assertHeld();
    return {
      userPath,
      controls: checkpoint.controls,
      legacy: {
        ...checkpoint.legacy,
        identity: { ...checkpoint.legacy.identity, path: join(dirname(path), "components", "legacy-catalog.sqlite") },
      },
    };
  } finally {
    guard.close();
  }
}

/** Explicit initial activation; never selects a configured application or rewinds a later head. */
export async function activateInitialProductionComposition(
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
  afterSwitch?: (db: Database.Database, expected: ProductionActivationSnapshot) => void,
  initializedLease?: VerifiedCatalogFileLease<object>,
) {
  const db = new Database(handle.userPath, { fileMustExist: true });
  const cache = createLegacyCatalogCache(handle.legacy, {
    stamps: fullCatalogVerificationStamps(handle.legacy.identity.path),
  });
  try {
    validateCatalogReferenceControl(db, handle.controls, productionCompositionExtensionFor(db));
    assert.equal(
      readProductionActivationSnapshot(db).head.state,
      "unselected",
      "Initial activation requires an unselected store",
    );
    const lease = initializedLease ?? await cache.acquire(handle.legacy.identity);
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
        components: [
          { kind: "legacy" as const, generationId: "legacy-baseline" as const, receipt: handle.legacy, lease },
        ],
        currentGenerationId: "legacy-baseline",
        historicalFallbackOrder: [],
        legacySourceSnapshotId: source,
      };
      const prepared = prepareProductionCompositionActivation(db, input);
      const switched = switchProductionActivation(db, prepared);
      afterSwitch?.(db, switched);
      completeProductionCompositionSmoke(db, switched, input);
      return readProductionActivationSnapshot(db);
    } finally {
      if (!initializedLease) lease.release();
    }
  } finally {
    cache.close();
    db.close();
  }
}

/** Sweeps stale stamp temps; any doubt (odd location, failed cleanup) means the documented full verification. */
export function productionStampReuseAllowed(handle: { userPath: string; legacy: { identity: { path: string } } }): boolean {
  const same = (a: string, b: string) =>
    process.platform === "win32" ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b);
  const expected = join(dirname(handle.userPath), "components", "legacy-catalog.sqlite");
  return same(handle.legacy.identity.path, expected) && cleanupCatalogStampTemps(handle.legacy.identity.path);
}

/** Opens the same production stores used by HTTP acceptance; callers own lifecycle. */
export async function openProductionApplicationStores(
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
  configuration?: ProductionRefreshConfiguration,
  rulesConfiguration?: ProductionRulesDataConfiguration,
  diagnostics?: Pick<ProductionLegacyReadStoreOptions, "onPerformanceStage">,
) {
  const observe = (stage: string, started: number) => {
    try { diagnostics?.onPerformanceStage?.(stage, performance.now() - started); } catch { /* Diagnostic only. */ }
  };
  await openPosixComponentDirectories(join(dirname(handle.userPath), "components"));
  let started = performance.now();
  const allowVerificationStamp = productionStampReuseAllowed(handle);
  observe("stamp-cleanup", started);
  // Existing pre-schema-17 compositions still carry the unique batch hash index.
  // The application never mutates a reviewed store on startup; point the operator
  // at the destination-only upgrade command instead.
  started = performance.now();
  {
    const inspection = new Database(handle.userPath, { readonly: true, fileMustExist: true });
    try {
      if (importBatchHashIndexKind(inspection) === "legacy") {
        throw new Error(
          "Production composition store predates schema 17 (unique import-batch hash index). " +
            "After a verified backup, run `pnpm --filter @mtg-tool/data catalog:store upgrade-import-index " +
            "<checkpoint.json> <reviewed-sha256> <backup-directory> <backup-manifest-sha256> <absent-destination>`, " +
            "then select the new store.",
        );
      }
    } finally {
      inspection.close();
    }
  }
  observe("import-index", started);
  // One full store admission per start: every owner reuses this proof and rechecks
  // its own connection's schema, metadata, token and file identity.
  const startup = createCatalogStartupValidation(handle.userPath);
  started = performance.now();
  const admission = new Database(handle.userPath, { fileMustExist: true });
  try {
    try {
      validateCatalogReferenceControl(admission, handle.controls, productionCompositionExtensionFor(admission), startup);
    } finally {
      observe("startup-admission", started);
    }
    let reader: Awaited<ReturnType<typeof openProductionCompositionReadStore>> | undefined;
    let writer: ReturnType<typeof openProductionCompositionWriteStore> | undefined;
    const maintenance = createProductionCatalogMaintenanceStore(
      { ...handle, startupValidation: startup },
      configuration,
      rulesConfiguration,
      () => {
        assert(reader, "Application catalog reader is not ready");
        return reader;
      },
      undefined,
      { onPerformanceStage: diagnostics?.onPerformanceStage },
    );
    try {
      assert(maintenance.recover, "Production startup recovery owner required");
      started = performance.now();
      await maintenance.recover();
      observe("recovery", started);
      started = performance.now();
      maintenance.prepareStatusConnection();
      observe("status-connection", started);
      started = performance.now();
      writer = openProductionCompositionWriteStore({ ...handle, ...diagnostics, startupValidation: startup });
      observe("writer-connection", started);
      started = performance.now();
      reader = await openProductionCompositionReadStore({
        ...handle,
        ...diagnostics,
        allowVerificationStamp,
        startupValidation: startup,
      });
      observe("reader-connection", started);
      // Refuse selection of blocked/unselected or incomplete current closure before constructing an API.
      started = performance.now();
      const lease = await reader.acquire();
      lease.release();
      observe("closure-validation", started);
      started = performance.now();
      const availability = (await maintenance.status()).availability;
      if (availability !== "healthy") throw new ProductionStoreUnhealthyError(availability);
      observe("maintenance-status", started);
      // Every startup owner has now validated; later refresh, backup and manual
      // recovery must scan the store as they did before shared admission.
      consumeCatalogStartupValidation(startup);
      const ownedReader = reader,
        ownedWriter = writer;
      return {
        reader: ownedReader,
        writer: ownedWriter,
        maintenance,
        // The owning initializer has completed real recovery and native admission.
        // HTTP gets runtime operations, not another startup recovery command.
        // Standalone/raw factory callers retain maintenance.recover above.
        runtimeMaintenance: {
          rulesDataWorkingDirectory: rulesConfiguration?.workingDirectory,
          status: maintenance.status,
          check: maintenance.check,
          needsNormalizationRestage: maintenance.needsNormalizationRestage,
          refresh: maintenance.refresh,
          reviewBackupDestination: maintenance.reviewBackupDestination,
          backup: maintenance.backup,
          rulesStatus: maintenance.rulesStatus,
          refreshRulesData: maintenance.refreshRulesData,
        },
        close() {
          maintenance.close();
          ownedWriter.close();
          ownedReader.close();
        },
      };
    } catch (error) {
      // A failed start must not leave a live session for a later owner.
      consumeCatalogStartupValidation(startup);
      maintenance.close();
      writer?.close();
      reader?.close();
      throw error;
    }
  } finally {
    // Keep the admission connection open until every startup owner has taken
    // over: closing it first would checkpoint a WAL left by an unclean shutdown
    // and invalidate the proof before the owners can reuse it.
    admission.close();
  }
}

// An app update brings an installed store's saved data up to date (#1919). The selected
// files are never written: upgrades run on a verified copy, and one rename of the
// selection file, done last, moves the app to it.
const missingColumn = (db: Database.Database, table: string, column: string) =>
  !db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column);
/** Oldest first. A new store upgrade is one entry: what its absence looks like, and the function that adds it. */
const userStoreUpgrades: readonly {
  name: string;
  needed(db: Database.Database): boolean;
  /** Tables this upgrade rewrites and checks itself; every other table must keep its exact rows. */
  rebuilds?: readonly string[];
  run(
    db: Database.Database,
    controls: CatalogReferenceControlIdentity,
  ): { controls: CatalogReferenceControlIdentity };
}[] = [
  { name: "wishlist", needed: (db) => !hasWishlistFacet(db), run: upgradeWishlistSchema },
  { name: "binder-presentation", needed: (db) => !hasBinderPresentationFacet(db), run: upgradeBinderPresentationSchema },
  { name: "deck-format", needed: (db) => !hasOpenDeckFormats(db), run: upgradeDeckFormatSchema },
  {
    name: "profile-activation",
    needed: (db) => !hasCommanderProfileActivationStorage(db),
    run: upgradeCommanderProfileActivationSchema,
  },
  { name: "lot-proxy", needed: (db) => !hasMergedProxyState(db), run: upgradeInventoryLotProxySchema },
  {
    name: "deck-entry-category",
    needed: (db) => missingColumn(db, "deck_entries", "category"),
    run: upgradeDeckEntryCategorySchema,
  },
  {
    name: "deck-version-tokens",
    needed: (db) => missingColumn(db, "deck_versions", "tokens_json"),
    run: upgradeDeckVersionTokensSchema,
  },
  {
    name: "deck-version-checks",
    needed: (db) => !hasDeckVersionChecksTable(db),
    run: upgradeDeckVersionChecksSchema,
  },
  { name: "lot-marks", needed: (db) => !hasInventoryLotFlags(db), run: upgradeInventoryLotFlagsSchema },
  { name: "rules-profile-formats", needed: (db) => !hasRulesProfileFormats(db), run: upgradeRulesProfileFormatSchema },
  {
    name: "wishlist-lists",
    needed: (db) => hasWishlistFacet(db) && !hasWishlistLists(db),
    rebuilds: wishlistListsUpgradeTables,
    run: upgradeWishlistLists,
  },
  { name: "trades", needed: (db) => !hasTradesTable(db), run: upgradeTradesSchema },
];
const sqliteSuffixes = ["", "-wal", "-journal", "-shm"] as const;
const upgradeEntryName = new RegExp(
  `^(?:user-upgrade-(${uuidPattern})\\.sqlite(?:-wal|-journal|-shm)?|restoration-upgrade-(${uuidPattern})\\.json(?:\\.pending)?)$`,
  "u",
);

/** Shown to the user as is; every reason completes "was not updated for this version because ...". */
class UserStoreUpgradePostponed extends Error {}
class ConcurrentUserStoreUpgradeError extends Error {
  constructor(cause: unknown) {
    super("Another start is still updating your saved data. Wait for it to finish, then open the app again.", { cause });
  }
}
const fileSize = (path: string) =>
  lstat(path).then(
    (info) => info.size,
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
const samePath = (left: string, right: string) => resolve(left).toLowerCase() === resolve(right).toLowerCase();

interface PinnedCheckpoint {
  path: string;
  sha256: string;
}
/** The selected store of this installation, or nothing when the launch did not come from a selection. */
async function readInstalledSelection(repoRoot: string, environment: NodeJS.ProcessEnv) {
  const module = (await import(new URL("../../../scripts/application-selection.mjs", import.meta.url).href)) as {
    selectionPath(repoRoot: string, environment: NodeJS.ProcessEnv): string;
    readApplicationSelection(
      repoRoot: string,
      environment: NodeJS.ProcessEnv,
    ): Promise<{ checkpoint: PinnedCheckpoint } | undefined>;
  };
  try {
    const path = module.selectionPath(repoRoot, environment);
    const bytes = await readFile(path);
    const selection = await module.readApplicationSelection(repoRoot, environment);
    return selection && { path, bytes, selection };
  } catch {
    return undefined;
  }
}
/** The checkpoint and every still present one it was upgraded from, newest first; each link is hash checked. */
async function upgradeLineage(checkpoint: PinnedCheckpoint): Promise<PinnedCheckpoint[]> {
  const lineage: PinnedCheckpoint[] = [];
  for (let next: PinnedCheckpoint | undefined = checkpoint; next; ) {
    const { path, sha256 }: PinnedCheckpoint = next;
    if (lineage.some((entry) => samePath(entry.path, path))) break;
    const bytes: Buffer | undefined = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    if (!bytes || createHash("sha256").update(bytes).digest("hex") !== sha256) break;
    lineage.push({ path, sha256 });
    const from: { file: string; sha256: string } | undefined = z
      .object({ upgradedFrom: z.strictObject({ file: z.string(), sha256: sha }).optional() })
      .parse(JSON.parse(bytes.toString("utf8"))).upgradedFrom;
    if (from) assert(basename(from.file) === from.file, "Upgraded checkpoint names a file outside its store");
    next = from && { path: join(dirname(path), from.file), sha256: from.sha256 };
  }
  return lineage;
}
/** Whether an upgraded user file changed after it was written: then it holds work and is never scratch. */
async function upgradedUserFileInUse(store: string, id: string): Promise<boolean> {
  const user = join(store, upgradedUserFileName(id));
  if ((await fileSize(user)) === undefined) return false;
  if (await fileSize(`${user}-wal`)) return true;
  const checkpoint = await readFile(join(store, `restoration-upgrade-${id}.json`), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    },
  );
  // Without its checkpoint the copy was never finished, so it was never selected.
  return checkpoint !== undefined && (JSON.parse(checkpoint) as { userSha256?: unknown }).userSha256 !== (await sha256File(user));
}
/** Removes what an interrupted try left behind; a file outside this naming, in the selection's line or in use stays. */
async function sweepUpgradeScratch(store: string, selectionFile: string, lineage: PinnedCheckpoint[]): Promise<void> {
  const kept = new Set(lineage.map((entry) => upgradedCheckpointName.exec(basename(entry.path))?.[1]));
  const ids = new Set<string>();
  for (const name of await readdir(store)) {
    const match = upgradeEntryName.exec(name);
    const id = match?.[1] ?? match?.[2];
    if (id && !kept.has(id)) ids.add(id);
  }
  for (const id of ids) {
    if (await upgradedUserFileInUse(store, id)) {
      console.warn(`[catalog] keeping saved-data file ${upgradedUserFileName(id)}: it changed after it was written`);
      continue;
    }
    // User file first: a checkpoint without one is recognised as leftover on the next try.
    for (const suffix of sqliteSuffixes) await rm(join(store, `${upgradedUserFileName(id)}${suffix}`), { force: true });
    for (const suffix of [".pending", ""]) await rm(join(store, `restoration-upgrade-${id}.json${suffix}`), { force: true });
    await rm(pendingSelectionPath(selectionFile, id), { force: true });
  }
}
const pendingSelectionPath = (selectionFile: string, id: string) =>
  join(dirname(selectionFile), `.${basename(selectionFile)}.${id}.pending`);
/** The most recent upgraded checkpoint the user actually worked in; the originals otherwise. */
async function newestUpgradedCheckpoint(store: string): Promise<string | undefined> {
  const upgraded: { path: string; id: string; at: string }[] = [];
  for (const name of await readdir(store)) {
    const id = upgradedCheckpointName.exec(name)?.[1];
    if (!id || (await fileSize(join(store, upgradedUserFileName(id)))) === undefined) continue;
    const path = join(store, name);
    const { upgradedAt } = z.object({ upgradedAt: z.iso.datetime() }).parse(JSON.parse(await readFile(path, "utf8")));
    upgraded.push({ path, id, at: upgradedAt });
  }
  upgraded.sort((left, right) => right.at.localeCompare(left.at));
  for (const entry of upgraded) if (await upgradedUserFileInUse(store, entry.id)) return entry.path;
  return (await fileSize(join(store, "user.sqlite"))) === undefined ? upgraded[0]?.path : undefined;
}
/** An unfinished managed backup is pinned to the current selection and would be refused after a switch. */
async function assertManagedBackupIdle(selectionFile: string): Promise<void> {
  const directory = join(dirname(selectionFile), `.${basename(selectionFile)}.managed-backups`);
  const state = await readFile(join(directory, managedBackupFileNames.state), "utf8").catch(
    (error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return "null";
      throw error;
    },
  );
  if (
    (await fileSize(join(directory, managedBackupFileNames.journal))) !== undefined ||
    (JSON.parse(state) as { pendingRetirement?: unknown } | null)?.pendingRetirement
  )
    throw new UserStoreUpgradePostponed("a backup has to finish first");
}
/** Every table's rows over the columns it has now; added columns and tables cannot hide a changed row later. */
function captureUserRows(db: Database.Database) {
  return {
    sequences: catalogSequencesSha256(db),
    tables: (
      db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
        .pluck()
        .all() as string[]
    ).map((table) => {
      const columns = db.prepare("SELECT name FROM pragma_table_info(?) ORDER BY cid").pluck().all(table) as string[];
      return { columns, digest: catalogTableDigest(db, table, columns) };
    }),
  };
}

export interface InstalledUserStoreOptions {
  checkpoint: string;
  checkpointSha256: string;
  repoRoot: string;
  environment?: NodeJS.ProcessEnv;
}
export interface UserStoreUpgradeOptions extends InstalledUserStoreOptions {
  /** Test seams; production passes none of these. */
  capacity?: (destination: string, sourceBytes: number) => Promise<unknown>;
  lockTimeoutMs?: number;
  fault?: (point: string, userPath: string) => void | Promise<void>;
}
export interface UserStoreUpgradeResult {
  checkpoint: string;
  checkpointSha256: string;
  /** One plain sentence for the user when the saved data stays on its older version. */
  notice?: string;
}

/**
 * Returns the checkpoint to open. A current store returns at once after one schema
 * read. A store this app cannot upgrade is returned unchanged, so the normal open
 * refuses it with its own message. Any failure before the switch keeps the old set.
 */
export async function upgradeInstalledUserStore(options: UserStoreUpgradeOptions): Promise<UserStoreUpgradeResult> {
  const { checkpoint, checkpointSha256, repoRoot, environment = process.env, fault } = options;
  const launched: UserStoreUpgradeResult = { checkpoint, checkpointSha256 };
  let handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>;
  try {
    await assertCurrentStoreCheckpoint(checkpoint);
    handle = await readProductionApplicationHandle(checkpoint, checkpointSha256);
    const db = new Database(handle.userPath, { readonly: true, fileMustExist: true });
    try {
      if (importBatchHashIndexKind(db) === "legacy" || !userStoreUpgrades.some((upgrade) => upgrade.needed(db)))
        return launched;
    } finally {
      db.close();
    }
  } catch {
    return launched;
  }
  const store = dirname(handle.userPath);
  let current = launched;
  let lock: Database.Database | undefined;
  let guard: ReturnType<typeof openCatalogFileGuard> | undefined;
  try {
    // The OS drops this lock with its process, so a crash never leaves it behind.
    lock = new Database(join(store, "user-upgrade.lock"), { timeout: options.lockTimeoutMs ?? 120_000 });
    try {
      lock.exec("BEGIN EXCLUSIVE");
    } catch (error) {
      // Opening the old set now could write changes the running update has already copied past.
      if ((error as { code?: string }).code?.startsWith("SQLITE_BUSY"))
        throw new ConcurrentUserStoreUpgradeError(error);
      throw error;
    }
    const installed = await readInstalledSelection(repoRoot, environment);
    if (!installed || !samePath(dirname(installed.selection.checkpoint.path), store)) return launched;
    const lineage = await upgradeLineage(installed.selection.checkpoint);
    const position = lineage.findIndex(
      (entry) => samePath(entry.path, checkpoint) && entry.sha256 === checkpointSha256,
    );
    if (position === -1) return launched;
    // Another start finished this update after our caller read the selection.
    if (position > 0)
      return {
        checkpoint: installed.selection.checkpoint.path,
        checkpointSha256: installed.selection.checkpoint.sha256,
      };
    await sweepUpgradeScratch(store, installed.path, lineage);
    await assertManagedBackupIdle(installed.path);
    // On Windows this refuses while anything can write the file, and keeps writers out until the switch.
    guard = openCatalogFileGuard(handle.userPath);
    const source = new Database(handle.userPath, { readonly: true, fileMustExist: true });
    let before: ReturnType<typeof captureUserRows>;
    let pending: typeof userStoreUpgrades;
    try {
      try {
        validateCatalogReferenceControl(source, handle.controls, productionCompositionExtensionFor(source));
      } catch (error) {
        console.warn("[catalog] saved data is not a store this version can update", error);
        return launched;
      }
      const snapshot = readProductionActivationSnapshot(source);
      if (snapshot.head.state !== "healthy" || snapshot.reference.gateState !== "healthy")
        throw new UserStoreUpgradePostponed("a card update has to finish first");
      pending = userStoreUpgrades.filter((upgrade) => upgrade.needed(source));
      before = captureUserRows(source);
    } finally {
      source.close();
    }

    const id = randomUUID();
    const userPath = join(store, upgradedUserFileName(id));
    const sources: { suffix: string; size: number }[] = [];
    // The shared-memory file is rebuilt from the write-ahead log, never copied.
    for (const suffix of ["", "-wal", "-journal"]) {
      const size = await fileSize(`${handle.userPath}${suffix}`);
      if (size !== undefined) sources.push({ suffix, size });
    }
    await (options.capacity ?? capacityForConversion)(
      userPath,
      sources.reduce((total, file) => total + file.size, 0),
    );
    const copied: { path: string; sha256: string }[] = [];
    for (const { suffix } of sources) {
      const path = `${handle.userPath}${suffix}`;
      copied.push({ path, sha256: await sha256File(path) });
      await copyFile(path, `${userPath}${suffix}`, constants.COPYFILE_EXCL);
    }
    await fault?.("copied", userPath);
    for (const [index, { suffix }] of sources.entries())
      assert.equal(await sha256File(`${userPath}${suffix}`), copied[index]?.sha256, "Saved-data copy differs from its source");

    let controls = handle.controls as CatalogReferenceControlIdentity;
    const db = new Database(userPath, { fileMustExist: true });
    try {
      // Also turns on the foreign key and trigger settings the upgrades require.
      validateCatalogReferenceControl(db, controls, productionCompositionExtensionFor(db));
      for (const upgrade of pending) {
        controls = upgrade.run(db, controls).controls;
        await fault?.(`upgraded:${upgrade.name}`, userPath);
      }
      db.pragma("wal_checkpoint(TRUNCATE)");
    } finally {
      db.close();
    }
    await fault?.("upgraded", userPath);
    // The real open, before anything points at the new file.
    (await openProductionApplicationStores({ ...handle, userPath, controls })).close();
    for (const suffix of ["-wal", "-journal"])
      assert(!(await fileSize(`${userPath}${suffix}`)), "Upgraded saved data still has unwritten changes");
    await flush(userPath);

    let snapshot: ProductionActivationSnapshot;
    let userSha256: string;
    const upgradedGuard = openCatalogFileGuard(userPath);
    try {
      const closed = openClosedUser(userPath, upgradedGuard);
      try {
        // Includes SQLite's integrity and foreign key checks.
        validateCatalogReferenceControl(closed, controls, productionCompositionExtensionFor(closed));
        assert(!userStoreUpgrades.some((upgrade) => upgrade.needed(closed)), "Upgraded saved data is still older");
        snapshot = readProductionActivationSnapshot(closed);
        assert.equal(catalogSequencesSha256(closed), before.sequences, "An upgrade changed a saved-data sequence");
        const rebuilt = new Set(pending.flatMap((upgrade) => upgrade.rebuilds ?? []));
        for (const { columns, digest } of before.tables.filter((table) => !rebuilt.has(table.digest.table)))
          assert.deepEqual(
            catalogTableDigest(closed, digest.table, columns),
            digest,
            `An upgrade changed saved rows in ${digest.table}`,
          );
      } finally {
        closed.close();
      }
      userSha256 = await sha256File(userPath);
      upgradedGuard.assertHeld();
    } finally {
      upgradedGuard.close();
    }

    const previous = JSON.parse(await readFile(checkpoint, "utf8")) as Record<string, unknown>;
    const nextCheckpoint = join(store, `restoration-upgrade-${id}.json`);
    const checkpointBytes = `${JSON.stringify(
      {
        format: previous.format,
        controlFormat: previous.controlFormat,
        stage: "restored-awaiting-application-selection",
        selectable: false,
        controls,
        userFile: upgradedUserFileName(id),
        legacy: previous.legacy,
        snapshot,
        upgradedAt: new Date().toISOString(),
        upgradedFrom: { file: basename(checkpoint), sha256: checkpointSha256 },
        userSha256,
      },
      null,
      2,
    )}\n`;
    await publishFile(`${nextCheckpoint}.pending`, nextCheckpoint, checkpointBytes);
    const nextSha256 = createHash("sha256").update(checkpointBytes).digest("hex");
    assert.deepEqual(await readProductionApplicationHandle(nextCheckpoint, nextSha256), { ...handle, userPath, controls });
    await fault?.("checkpoint-written", userPath);

    // Without a Windows guard this is what notices a write to the old file during the update.
    guard.assertHeld();
    for (const file of copied) assert.equal(await sha256File(file.path), file.sha256, "Saved data changed during its update");
    assert.deepEqual(await readFile(installed.path), installed.bytes, "Application selection changed during the update");
    await fault?.("before-switch", userPath);
    const pendingSelection = pendingSelectionPath(installed.path, id);
    await publishFile(
      pendingSelection,
      installed.path,
      `${JSON.stringify(
        { ...installed.selection, checkpoint: { path: nextCheckpoint, sha256: nextSha256 } },
        null,
        2,
      )}\n`,
    );
    current = { checkpoint: nextCheckpoint, checkpointSha256: nextSha256 };
    await fault?.("after-switch", userPath);
    console.log(`[catalog] saved data updated: ${pending.map((upgrade) => upgrade.name).join(", ")}`);
    return current;
  } catch (error) {
    if (error instanceof ConcurrentUserStoreUpgradeError) throw error;
    console.error("[catalog] saved data was not updated", error);
    if (current !== launched) return current;
    const reason =
      error instanceof UserStoreUpgradePostponed
        ? error.message
        : error instanceof InsufficientConversionCapacityError || (error as { code?: string }).code === "ENOSPC"
          ? "there is not enough free disk space"
          : "the update could not be completed";
    return {
      ...launched,
      notice: `Your saved data was not updated for this version because ${reason}, but it is safe and everything else still works.`,
    };
  } finally {
    guard?.close();
    lock?.close();
  }
}
/** Complete bytes on disk first, then one rename over the target. */
async function publishFile(pending: string, target: string, bytes: string): Promise<void> {
  await writeFile(pending, bytes, { flag: "wx" });
  await flush(pending);
  await rename(pending, target);
}

/**
 * Keeps exactly one fallback. Call it only after the selected set has opened: the
 * set it was upgraded from stays, and anything that one replaced is removed.
 */
export async function retireSupersededUserStores(options: InstalledUserStoreOptions): Promise<void> {
  const { checkpoint, checkpointSha256, repoRoot, environment = process.env } = options;
  if (!upgradedCheckpointName.test(basename(checkpoint))) return;
  try {
    const pinned = (await readInstalledSelection(repoRoot, environment))?.selection.checkpoint;
    if (!pinned || !samePath(pinned.path, checkpoint) || pinned.sha256 !== checkpointSha256) return;
    // Oldest first, so an interruption never leaves a file the line no longer reaches.
    for (const { path } of (await upgradeLineage(pinned)).slice(2).reverse()) {
      const user = join(dirname(path), checkpointUserFileName(path));
      for (const file of [...sqliteSuffixes.map((suffix) => `${user}${suffix}`), path]) await removeOwnedFile(file);
    }
  } catch (error) {
    console.warn("[catalog] an older saved-data fallback could not be removed", error);
  }
}
async function removeOwnedFile(path: string): Promise<void> {
  try {
    await rm(path, { force: true });
  } catch (error) {
    if (!["EPERM", "EACCES"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    unsealOwnedWindowsFile(path);
    await rm(path, { force: true });
  }
}

// A matching catalog supplies the verified first-run input. Requests without
// one use the frozen schema-15 staging and destination-only conversion chain.
// Each attempt owns a unique root chosen by its caller; nothing here ever deletes
// a path it did not create, and an activated store is never removed.
const firstRunCompleteMarker = ".first-run-complete";
const firstRunActivatingMarker = ".first-run-activating";
const firstRunOwnerMarker = ".first-run-owner";
// An ownerless attempt may still be between mkdir and publishing its owner.
const firstRunStaleMs = 6 * 60 * 60 * 1000;
/** The one data folder; a source checkout's `.local` unless MTG_TOOL_DATA_ROOT is set. */
async function dataFolder(repoRoot: string): Promise<string> {
  const module = (await import(new URL("../../../scripts/application-selection.mjs", import.meta.url).href)) as {
    dataDirectory(repoRoot: string, environment?: NodeJS.ProcessEnv): string;
  };
  return module.dataDirectory(repoRoot, process.env);
}
const firstRunRequestSchema = z.strictObject({
  repoRoot: z.string().min(1),
  root: z.string().min(1),
  archivePath: z.string().min(1),
  archiveSha256: sha,
  legacyCatalogPath: z.string().min(1).optional(),
  bulkItem: scryfallBulkItemSchema,
  retrievedAt: z.iso.datetime({ offset: true }),
});
// A bundled catalog (#901) replaces the downloaded archive: exactly one source.
const firstRunInputSchema = firstRunRequestSchema
  .partial({ archivePath: true, archiveSha256: true, bulkItem: true })
  .extend({ bundleDirectory: z.string().min(1).optional() })
  .refine(
    (input) =>
      input.bundleDirectory
        ? !input.archivePath && !input.archiveSha256 && !input.bulkItem
        : !!(input.archivePath && input.archiveSha256 && input.bulkItem),
    "A first-run request names either a bundled catalog or a downloaded archive",
  );
export interface FirstRunApplicationStoreOptions extends z.infer<typeof firstRunInputSchema> {
  signal?: AbortSignal;
  /** Test seam: returns the opened store's availability; production verifies it. */
  verifyActivatedStore?: (handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>) => Promise<string>;
  /** Test seam: runs after the switch and before smoke; production passes nothing. */
  afterActivationSwitch?: (db: Database.Database, expected: ProductionActivationSnapshot) => void;
  /** Offline interruption evidence only. */
  fault?: (
    point: "after-staging" | "after-backup" | "after-conversion" | "after-initialize" | "after-activating" | "after-activation",
  ) => void;
}
export interface FirstRunApplicationStoreResult {
  checkpoint: string;
  checkpointSha256: string;
  root: string;
  timings: Record<string, number>;
  /** A rejected activating store removed before the fresh build, when one was found. */
  discardedUnhealthyStore?: string;
}
/** Carries the discarded-store cause through a failed build to the CLI result file. */
class FirstRunCreationError extends Error {
  constructor(
    message: string,
    readonly discardedUnhealthyStore: string,
    options?: ErrorOptions,
  ) {
    super(message, options);
  }
}
/** The CLI failure result; the API reads the forwarded discard cause from it. */
export function firstRunFailureResult(error: unknown): { error: string; discardedUnhealthyStore?: string } {
  return {
    error: error instanceof Error ? error.message : String(error),
    ...(error instanceof FirstRunCreationError
      ? { discardedUnhealthyStore: error.discardedUnhealthyStore }
      : {}),
  };
}
/** A root that reached activation (or is activating) must never be removed. */
async function hasFirstRunActivationMarker(root: string): Promise<boolean> {
  for (const marker of [firstRunCompleteMarker, firstRunActivatingMarker])
    try {
      await lstat(join(root, marker));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  return false;
}
/** The first attempt that reached activation, preferring a fully completed one. */
async function findFirstRunStoreToAdopt(repoRoot: string): Promise<string | undefined> {
  const local = await dataFolder(absoluteLocalConversionPath(repoRoot));
  let activating: string | undefined;
  for (const name of (await readdir(local).catch(() => [] as string[])).sort()) {
    if (!name.startsWith("first-run-")) continue;
    const root = join(local, name);
    try {
      await lstat(join(root, firstRunCompleteMarker));
      return root;
    } catch {
      // Maybe activating.
    }
    try {
      await lstat(join(root, firstRunActivatingMarker));
      activating ??= root;
    } catch {
      // A pre-activation or unrelated entry.
    }
  }
  return activating;
}
/** The refresh template belongs to the store; an adopted store reuses or recreates it. */
async function firstRunRefreshConfiguration(
  root: string,
  request: z.infer<typeof firstRunRequestSchema>,
): Promise<{ path: string; sha256: string }> {
  const path = join(root, "refresh-configuration.json");
  const existing = await sha256File(path).catch(() => undefined);
  if (existing) return { path, sha256: existing };
  await writeFile(
    path,
    `${JSON.stringify(
      {
        format: "mtg-tool-catalog-refresh-configuration-v1",
        source: "latest-scryfall",
        candidate: {
          kind: "permitted-scryfall-archive",
          generationId: `first-run-${request.archiveSha256.slice(0, 12)}`,
          compressedFilePath: absoluteLocalConversionPath(request.archivePath),
          compressedSha256: request.archiveSha256,
          retrievedAt: request.retrievedAt,
          bulkItem: request.bulkItem,
        },
      },
      null,
      2,
    )}\n`,
    { flag: "wx" },
  );
  await flush(path);
  return { path, sha256: await sha256File(path) };
}
/** The Oracle rules-data template belongs to the store, like the refresh template; without it Commander facts can never refresh. */
async function firstRunRulesDataConfiguration(root: string): Promise<{ path: string; sha256: string }> {
  const path = join(root, "rules-data-configuration.json");
  const existing = await sha256File(path).catch(() => undefined);
  if (existing) return { path, sha256: existing };
  await writeFile(path, `${JSON.stringify({ format: "mtg-tool-rules-data-configuration-v1", source: "latest-scryfall", minimumRecords: 30_000, maximumDownloadBytes: 1024 * 1024 * 1024, maximumLineBytes: 4 * 1024 * 1024, maximumUncompressedBytes: 2 * 1024 * 1024 * 1024 }, null, 2)}\n`, { flag: "wx" });
  await flush(path);
  return { path, sha256: await sha256File(path) };
}
async function selectFirstRunStore(
  repoRoot: string,
  root: string,
  checkpoint: string,
  checkpointSha256: string,
  refreshConfiguration: { path: string; sha256: string },
  rulesConfiguration: { path: string; sha256: string },
): Promise<void> {
  const backupDirectory = join(root, "backups");
  const mediaDirectory = join(root, "media");
  await mkdir(backupDirectory, { recursive: true });
  await mkdir(mediaDirectory, { recursive: true });
  const selection = (await import(
    new URL("../../../scripts/application-selection.mjs", import.meta.url).href
  )) as {
    createApplicationSelection(repoRoot: string, selection: unknown): Promise<unknown>;
  };
  await selection.createApplicationSelection(repoRoot, {
    format: "mtg-tool-application-selection-v1",
    checkpoint: { path: checkpoint, sha256: checkpointSha256 },
    backupDirectory,
    mediaDirectory,
    refreshConfiguration,
    rulesConfiguration,
  });
}
/**
 * Opens the store and reports availability. Exceptions propagate: a transient I/O
 * or lock failure must keep the activating store, not be mistaken for corruption.
 */
async function verifyActivatedStoreAvailability(
  handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>,
): Promise<string> {
  const stores = await openProductionApplicationStores(handle);
  try {
    return (await stores.maintenance.status()).availability;
  } finally {
    stores.close();
  }
}
/** Only these SQLite failures prove the store itself is unusable. */
export function isCorruptStoreError(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === "SQLITE_NOTADB" || code?.startsWith("SQLITE_CORRUPT") === true;
}
/**
 * An activated store whose selection was never published is adopted: the
 * selection is published for it, with no rebuild and no mutation of the store.
 * A completed marker wins even if a stale activating marker survived a crash, so
 * the completion marker is never rewritten. Otherwise an interrupted activation
 * is completed and verified; a store that cannot be verified has no selection and
 * is removed (junctions never followed) so the caller can continue a fresh build.
 */
async function adoptFirstRunStore(
  completedRoot: string,
  request: z.infer<typeof firstRunRequestSchema>,
  repoRoot: string,
  verify: (handle: Awaited<ReturnType<typeof readProductionApplicationHandle>>) => Promise<string>,
): Promise<{ result?: Omit<FirstRunApplicationStoreResult, "timings">; discarded?: string }> {
  const complete = await lstat(join(completedRoot, firstRunCompleteMarker)).then(
    () => true,
    () => false,
  );
  // Only a completed store was ever selected, so only it can hold a newer user file from an app update.
  const checkpoint =
    (complete ? await newestUpgradedCheckpoint(join(completedRoot, "store")) : undefined) ??
    join(completedRoot, "store", "initialization.json");
  const checkpointSha256 = await sha256File(checkpoint);
  if (complete) {
    await readProductionApplicationHandle(checkpoint, checkpointSha256);
    // A crash after completion can leave this stale; it is safe to drop now.
    await rm(join(completedRoot, firstRunActivatingMarker), { force: true });
  } else {
    const handle = await readProductionApplicationHandle(checkpoint, checkpointSha256);
    try {
      // Activation is transactional; a completed store simply refuses the repeat.
      await activateInitialProductionComposition(handle);
    } catch {
      // Verified below.
    }
    let availability: string | undefined;
    let unhealthy = false;
    try {
      availability = await verify(handle);
    } catch (error) {
      // Only a proven-unhealthy store (its own head assertion or corrupt SQLite)
      // may be discarded; locks, permissions, I/O and close errors keep it.
      if (error instanceof ProductionStoreUnhealthyError || isCorruptStoreError(error)) unhealthy = true;
      else throw error;
    }
    if (unhealthy || (availability !== undefined && availability !== "healthy")) {
      // Defence in depth: check the selection file directly. A database-path
      // override must not hide a selection that could reference this root.
      const selectionModule = (await import(
        new URL("../../../scripts/application-selection.mjs", import.meta.url).href
      )) as {
        selectionPath(repoRoot: string, environment: NodeJS.ProcessEnv): string;
      };
      const path = selectionModule.selectionPath(repoRoot, process.env);
      let selectionBytes: Buffer | undefined;
      try {
        selectionBytes = await readFile(path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT")
          throw new Error(
            `Refusing to discard the activating first-run store at ${completedRoot}: the application selection is unreadable`,
            { cause: error },
          );
      }
      if (selectionBytes) {
        let selection: unknown;
        try {
          selection = JSON.parse(selectionBytes.toString("utf8"));
        } catch (error) {
          throw new Error(
            `Refusing to discard the activating first-run store at ${completedRoot}: the application selection cannot be parsed`,
            { cause: error },
          );
        }
        const checkpointPath = (selection as { checkpoint?: { path?: unknown } })?.checkpoint?.path;
        const pointsIn =
          typeof checkpointPath === "string" &&
          (() => {
            const inside = relative(completedRoot, checkpointPath);
            return inside === "" || (!inside.startsWith("..") && !isAbsolute(inside));
          })();
        throw new Error(
          `Refusing to discard the activating first-run store at ${completedRoot}: ${pointsIn ? "the application selection points into it" : "an application selection exists"}`,
        );
      }
      const cause = `The first-run store at ${completedRoot} was not fully activated and was discarded; a fresh store will be built`;
      try {
        await removeFirstRunRoot(completedRoot, { allowActivating: true });
      } catch (error) {
        throw new Error(`${cause}: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
      }
      return { discarded: cause };
    }
    await writeFile(join(completedRoot, firstRunCompleteMarker), `mtg-tool-first-run-complete-v1\n${checkpointSha256}\n`, {
      flag: "wx",
    });
    await flush(join(completedRoot, firstRunCompleteMarker));
    await rm(join(completedRoot, firstRunActivatingMarker), { force: true });
  }
  await removeFirstRunIntermediates(completedRoot);
  const refreshConfiguration = await firstRunRefreshConfiguration(completedRoot, request);
  const rulesConfiguration = await firstRunRulesDataConfiguration(completedRoot);
  await selectFirstRunStore(repoRoot, completedRoot, checkpoint, checkpointSha256, refreshConfiguration, rulesConfiguration);
  return { result: { checkpoint, checkpointSha256, root: completedRoot } };
}
/** Reclaim dead owners promptly and allow time for an owner file to appear after mkdir. */
async function removeStrandedFirstRunAttempts(repoRoot: string, ownRoot: string): Promise<void> {
  const local = await dataFolder(repoRoot);
  const selection = (await import(
    new URL("../../../scripts/application-selection.mjs", import.meta.url).href
  )) as { selectionPath(repoRoot: string, environment: NodeJS.ProcessEnv): string };
  const selectionFile = selection.selectionPath(repoRoot, process.env);
  const now = Date.now();
  for (const name of await readdir(local).catch(() => [] as string[])) {
    if (!/^first-run-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(name) || name === basename(ownRoot)) continue;
    const root = join(local, name);
    const info = await lstat(root).catch(() => undefined);
    if (!info?.isDirectory() || info.isSymbolicLink()) continue;
    if (await hasFirstRunActivationMarker(root).catch(() => true)) continue;
    const owner = join(root, firstRunOwnerMarker);
    const ownerInfo = await lstat(owner).catch(error =>
      (error as NodeJS.ErrnoException).code === "ENOENT" ? undefined : null);
    if (ownerInfo === null) continue;
    if (ownerInfo) {
      if (!ownerInfo.isFile() || ownerInfo.nlink !== 1 || ownerInfo.size > 12) continue;
      const text = await readFile(owner, "utf8").catch(() => "");
      if (!/^[1-9][0-9]*\n$/u.test(text)) continue;
      try {
        process.kill(Number(text), 0);
        continue;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") continue;
      }
    } else if (now - info.mtimeMs < firstRunStaleMs) continue;
    if (await lstat(selectionFile).then(() => true, error => (error as NodeJS.ErrnoException).code !== "ENOENT")) return;
    await removeFirstRunRoot(root).catch(() => undefined);
  }
}
/** Release the conversion's own seals before removing it. */
async function removeConversionDirectory(root: string): Promise<void> {
  const conversion = join(root, "conversion");
  const info = await lstat(conversion).catch(() => undefined);
  if (!info) return;
  assert(
    info.isDirectory() && !info.isSymbolicLink(),
    "Refusing to unseal or remove a conversion path that is not a real directory",
  );
  for (const name of ["legacy-catalog.sqlite", "user.sqlite", "conversion.json"]) {
    const fileInfo = await lstat(join(conversion, name)).catch(() => undefined);
    if (!fileInfo?.isFile() || fileInfo.isSymbolicLink()) continue;
    try {
      unsealOwnedWindowsFile(join(conversion, name));
    } catch {
      // Already released.
    }
  }
  try {
    unsealOwnedWindowsDirectory(conversion);
  } catch {
    // Never created.
  }
  await rm(conversion, { recursive: true, force: true });
}
/** Removes only the intermediates that are redundant once the store is complete. */
async function removeFirstRunIntermediates(root: string): Promise<void> {
  await removeConversionDirectory(root);
  await rm(join(root, "source-backup.sqlite"), { force: true });
  await rm(join(root, "source-backup.sqlite.manifest.json"), { force: true });
  await rm(backupPriceHistoryPath(join(root, "source-backup.sqlite")), { force: true });
  for (const base of ["staging.sqlite", "price-history.sqlite"])
    for (const suffix of ["", "-wal", "-shm", "-journal"]) await rm(join(root, `${base}${suffix}`), { force: true });
}
/** Release the conversion's own seals before removing this attempt's directory. */
async function removeFirstRunRoot(root: string, options: { allowActivating?: boolean } = {}): Promise<void> {
  const info = await lstat(root).catch(() => undefined);
  if (!info) return;
  assert(
    info.isDirectory() && !info.isSymbolicLink(),
    "Refusing to remove a first-run path that is not a real directory",
  );
  if (options.allowActivating)
    assert(
      !(await lstat(join(root, firstRunCompleteMarker)).then(
        () => true,
        () => false,
      )),
      "Refusing to remove a completed first-run store",
    );
  else assert(!(await hasFirstRunActivationMarker(root)), "Refusing to remove an activated first-run store");
  await removeConversionDirectory(root);
  // The published store seals its legacy component too; a failed attempt must
  // still be removable without elevation, but only through real directories.
  const store = join(root, "store");
  const storeInfo = await lstat(store).catch(() => undefined);
  if (storeInfo)
    assert(storeInfo.isDirectory() && !storeInfo.isSymbolicLink(), "Refusing to unseal a store path that is not a real directory");
  const components = join(store, "components");
  const componentsInfo = storeInfo ? await lstat(components).catch(() => undefined) : undefined;
  if (componentsInfo)
    assert(
      componentsInfo.isDirectory() && !componentsInfo.isSymbolicLink(),
      "Refusing to unseal a components path that is not a real directory",
    );
  for (const path of [join(components, "legacy-catalog.sqlite"), join(store, "user.sqlite"), join(store, "initialization.json")]) {
    const fileInfo = await lstat(path).catch(() => undefined);
    if (!fileInfo?.isFile() || fileInfo.isSymbolicLink()) continue;
    try {
      unsealOwnedWindowsFile(path);
    } catch {
      // Already released.
    }
  }
  for (const directory of [components, store])
    if (await lstat(directory).then((value) => value.isDirectory() && !value.isSymbolicLink(), () => false))
      try {
        unsealOwnedWindowsDirectory(directory);
      } catch {
        // Never created.
      }
  await rm(root, { recursive: true, force: true });
}
/** Keep a read snapshot open through backup so a concurrent refresh cannot change the chosen catalog. */
async function openMatchingFirstRunCatalog(
  request: z.infer<typeof firstRunRequestSchema>,
): Promise<DatabaseConnection | undefined> {
  if (!request.legacyCatalogPath || request.bulkItem.type !== SCRYFALL_ALL_CARDS_FEED) return;
  const path = absoluteLocalConversionPath(request.legacyCatalogPath);
  try {
    await plainPath(path, "file");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  const source = openDatabase(path, { readonly: true, fileMustExist: true });
  let matched = false;
  try {
    source.sqlite.exec("BEGIN");
    const version = getSchemaVersion(source);
    if (version !== 15 && version !== CURRENT_SCHEMA_VERSION) return;
    const count = source.sqlite.prepare("SELECT count(*) FROM source_snapshots").pluck().get();
    if (count !== 1) return;
    const snapshot = source.sqlite.prepare(`SELECT 1 FROM source_snapshots s
      JOIN commander_catalog_fact_snapshots facts ON facts.source_snapshot_id=s.id
      WHERE s.status='active' AND s.provider=? AND s.feed=? AND s.source_schema=?
      AND s.provider_updated_state='known' AND s.provider_updated_at=? AND s.content_sha256=?
      AND facts.fact_count > 0 AND EXISTS (SELECT 1 FROM printings WHERE source_snapshot_id=s.id)`).get(
      SCRYFALL_CATALOG_PROVIDER, SCRYFALL_ALL_CARDS_FEED, SCRYFALL_CATALOG_SOURCE_SCHEMA,
      request.bulkItem.updated_at, request.archiveSha256,
    );
    if (!snapshot) return;
    const archive = absoluteLocalConversionPath(request.archivePath);
    assert.equal((await lstat(archive)).size, request.bulkItem.compressed_size, "First-run archive size changed");
    assert.equal(await sha256File(archive), request.archiveSha256, "First-run archive hash changed");
    matched = true;
    return source;
  } finally {
    if (!matched) source.close();
  }
}

/**
 * Builds and activates the empty current store from an already verified archive,
 * then atomically selects it. A failure publishes no checkpoint or selection and
 * removes every file this attempt created.
 */
export async function createFirstRunApplicationStore(
  options: FirstRunApplicationStoreOptions,
): Promise<FirstRunApplicationStoreResult> {
  const started = performance.now();
  let stageStarted = started;
  const timings: Record<string, number> = {};
  const recordStage = (stage: string) => {
    const now = performance.now();
    timings[stage] = now - stageStarted;
    stageStarted = now;
  };
  const input = firstRunInputSchema.parse({
    repoRoot: options.repoRoot,
    root: options.root,
    archivePath: options.archivePath,
    archiveSha256: options.archiveSha256,
    legacyCatalogPath: options.legacyCatalogPath,
    bulkItem: options.bulkItem,
    retrievedAt: options.retrievedAt,
    bundleDirectory: options.bundleDirectory,
  });
  const bundleDirectory = input.bundleDirectory ? absoluteLocalConversionPath(input.bundleDirectory) : undefined;
  const bundle = bundleDirectory ? await readBundledCatalog(bundleDirectory) : undefined;
  const { bundleDirectory: _unused, ...resolved } = input;
  const request = firstRunRequestSchema.parse(
    bundle
      ? {
          ...resolved,
          // shortcut: placeholder path; a latest-scryfall refresh never reads the template's archive file, only its hash and bulk item.
          archivePath: join(input.root, "bundled-catalog-source.jsonl.gz"),
          archiveSha256: bundle.archiveSha256,
          bulkItem: bundle.bulkItem,
        }
      : resolved,
  );
  const repoRoot = absoluteLocalConversionPath(request.repoRoot);
  const root = absoluteLocalConversionPath(request.root);
  const archivePath = absoluteLocalConversionPath(request.archivePath);
  options.signal?.throwIfAborted();
  await removeStrandedFirstRunAttempts(repoRoot, root);
  const adoptable = await findFirstRunStoreToAdopt(repoRoot);
  let discardedUnhealthyStore: string | undefined;
  if (adoptable) {
    const adoption = await adoptFirstRunStore(
      adoptable,
      request,
      repoRoot,
      options.verifyActivatedStore ?? verifyActivatedStoreAvailability,
    );
    if (adoption.result) {
      recordStage("adoption");
      return { ...adoption.result, timings: { ...timings, total: performance.now() - started } };
    }
    discardedUnhealthyStore = adoption.discarded;
  }
  const stagingPath = join(root, "staging.sqlite");
  const backupPath = join(root, "source-backup.sqlite");
  const conversionDirectory = join(root, "conversion");
  const storeDirectory = join(root, "store");
  const backupDirectory = join(root, "backups");
  const mediaDirectory = join(root, "media");
  // This attempt's caller-chosen unique root is its exclusive claim. Creating it
  // is atomic; an existing path is never replaced or removed.
  let createdRoot = false;
  try {
    await mkdir(dirname(root), { recursive: true });
    await mkdir(root);
    createdRoot = true;
    await writeFile(join(root, firstRunOwnerMarker), `${process.pid}\n`, { flag: "wx" });
    recordStage("prepare");
    let firstRunConversion: FirstRunConversion | undefined;
    if (bundleDirectory) {
      firstRunConversion = await unpackBundledCatalog(bundleDirectory, conversionDirectory, options.signal);
      recordStage("unpack");
    } else {
      const legacySource = await openMatchingFirstRunCatalog(request);
      if (!legacySource) {
        const staged = await stageScryfallCatalog({
          historicalSchema15Fixture: true,
          compressedFilePath: archivePath,
          compressedSha256: request.archiveSha256,
          stagingDatabasePath: stagingPath,
          bulkItem: request.bulkItem,
          retrievedAt: request.retrievedAt,
          minimumRecords: 1,
          signal: options.signal,
        });
        const staging = openDatabase(stagingPath);
        try {
          staging.sqlite.prepare("UPDATE source_snapshots SET status='active' WHERE id=?").run(staged.snapshotId);
        } finally {
          staging.close();
        }
      }
      recordStage(legacySource ? "reuse" : "staging");
      const source = legacySource ?? openDatabase(stagingPath);
      let backup: Awaited<ReturnType<typeof createVerifiedBackup>>;
      try {
        options.fault?.("after-staging");
        backup = await createVerifiedBackup(source, backupPath);
      } finally {
        source.close();
      }
      recordStage("backup");
      options.fault?.("after-backup");
      firstRunConversion = legacySource
        ? await prepareFirstRunConversion(backup, conversionDirectory, options.signal)
        : undefined;
      if (firstRunConversion) {
        await rm(backup.backupPath);
        await rm(backup.manifestPath);
        if (backup.manifest.priceHistory) await rm(backupPriceHistoryPath(backup.backupPath));
      } else
        await convertVerifiedCatalogBackup({
          verifiedBackupPath: backupPath,
          destinationDirectory: conversionDirectory,
          signal: options.signal,
        });
      recordStage("conversion");
    }
    options.fault?.("after-conversion");
    const checkpoint = join(storeDirectory, "initialization.json");
    let checkpointSha256 = "";
    const activate = async (lease?: VerifiedCatalogFileLease<object>) => {
      recordStage("initialize");
      options.fault?.("after-initialize");
      checkpointSha256 = await sha256File(checkpoint);
      const handle = await readProductionApplicationHandle(checkpoint, checkpointSha256);
      recordStage("verify");
      // A retry can complete or adopt activation once the activating marker is durable.
      await writeFile(join(root, firstRunActivatingMarker), `mtg-tool-first-run-activating-v1\n${checkpointSha256}\n`, {
        flag: "wx",
      });
      await flush(join(root, firstRunActivatingMarker));
      options.fault?.("after-activating");
      await activateInitialProductionComposition(handle, options.afterActivationSwitch, lease);
      await writeFile(join(root, firstRunCompleteMarker), `mtg-tool-first-run-complete-v1\n${checkpointSha256}\n`, {
        flag: "wx",
      });
      await flush(join(root, firstRunCompleteMarker));
      await rm(join(root, firstRunActivatingMarker), { force: true });
      recordStage("activation");
      options.fault?.("after-activation");
    };
    await initializeProductionCatalogStore({
      conversionDirectory,
      firstRun: firstRunConversion ? { conversion: firstRunConversion, activate } : undefined,
      destinationDirectory: storeDirectory,
      composition: true,
      commanderFacts: true,
      empty: true,
      signal: options.signal,
    });
    if (!firstRunConversion) await activate();
    assert(checkpointSha256, "First-run store did not activate");
    await mkdir(backupDirectory, { recursive: true });
    await mkdir(mediaDirectory, { recursive: true });
    // Each intermediate is redundant once the store is published.
    await removeFirstRunIntermediates(root);
    // The first-run store must be refreshable later; the existing latest-provider
    // source uses this template, so the downloaded archive stays the only input.
    const refreshConfiguration = await firstRunRefreshConfiguration(root, request);
    // Publication last: the selection is the application's only switch.
    const rulesConfiguration = await firstRunRulesDataConfiguration(root);
    recordStage("cleanupAndConfigure");
    await selectFirstRunStore(repoRoot, root, checkpoint, checkpointSha256, refreshConfiguration, rulesConfiguration);
    recordStage("selection");
    return {
      checkpoint,
      checkpointSha256,
      root,
      timings: { ...timings, total: performance.now() - started },
      ...(discardedUnhealthyStore ? { discardedUnhealthyStore } : {}),
    };
  } catch (error) {
    const withDiscarded = (message: string) =>
      discardedUnhealthyStore ? `${message}. ${discardedUnhealthyStore}` : message;
    const fail = (message: string) =>
      discardedUnhealthyStore
        ? new FirstRunCreationError(withDiscarded(message), discardedUnhealthyStore, { cause: error })
        : new Error(message, { cause: error });
    // A selection that appeared concurrently belongs to another attempt. A store
    // that reached activation (or is activating) is never removed; only a
    // pre-activation attempt is cleaned.
    const protectedRoot = createdRoot && (await hasFirstRunActivationMarker(root));
    if (createdRoot && !protectedRoot)
      try {
        await removeFirstRunRoot(root);
      } catch (cleanupError) {
        throw fail(
          `First-run store creation failed and its partial files remain at ${root}: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
        );
      }
    else if (createdRoot) {
      // The store is complete; only its redundant intermediates are removed.
      await removeFirstRunIntermediates(root).catch(() => undefined);
      throw fail(
        `${error instanceof Error ? error.message : String(error)}. The completed store was kept at ${root}; the next first run will adopt it`,
      );
    }
    if (discardedUnhealthyStore) throw fail(error instanceof Error ? error.message : String(error));
    throw error;
  }
}

const firstRunAttemptName = /^first-run-[a-z0-9-]+$/u;
/** Removes one abandoned pre-activation attempt; refuses an activated/activating store. */
export async function cleanupFirstRunApplicationStore(repoRoot: string, root: string): Promise<void> {
  const repository = absoluteLocalConversionPath(repoRoot);
  const attempt = absoluteLocalConversionPath(root);
  assert.equal(
    dirname(attempt).toLowerCase(),
    (await dataFolder(repository)).toLowerCase(),
    "First-run attempt is outside the data folder",
  );
  assert(firstRunAttemptName.test(basename(attempt)), "First-run attempt name is not owned");
  await removeFirstRunRoot(attempt);
}

if (process.argv[1] && resolve(process.argv[1]).toLowerCase() === fileURLToPath(import.meta.url).toLowerCase()) {
  const [command, first, second, ...extra] = process.argv.slice(2);
  if (command === "cleanup") {
    try {
      await cleanupFirstRunApplicationStore(first ?? "", second ?? "");
    } catch (error) {
      console.error(error);
      process.exitCode = 1;
    }
  } else {
    assert(
      command === "first-run" && first && second && extra.length === 0,
      "Expected: first-run <request.json> <result.json> | cleanup <repo-root> <attempt-root>",
    );
    try {
      const request = firstRunInputSchema.parse(JSON.parse(await readFile(absoluteLocalConversionPath(first), "utf8")));
      const result = await createFirstRunApplicationStore(request);
      await writeFile(absoluteLocalConversionPath(second), `${JSON.stringify(result)}\n`, { flag: "wx" });
    } catch (error) {
      const result = firstRunFailureResult(error);
      await writeFile(absoluteLocalConversionPath(second), `${JSON.stringify(result)}\n`, {
        flag: "wx",
      }).catch(() => undefined);
      console.error(error);
      process.exitCode = 1;
    }
  }
}
