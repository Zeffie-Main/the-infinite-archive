// Authored empty-user composition restore rehearsal: no private store, selection or provider input.
import assert from "node:assert/strict";
import { appendFile, cp, lstat, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import Database from "better-sqlite3";
import { oracleIdSchema } from "@mtg-tool/shared";
import { prepareWishlistUserWrite } from "../src/catalog-user-writes.js";
import { sha256File } from "../src/backup.js";
import {
  completeProductionCompositionSmoke,
  prepareProductionCompositionActivation,
  productionCompositionExtensionFor,
  productionRegisteredDecksFactsWishlistExtension,
  readProductionActivationSnapshot,
  readProductionComposition,
  switchProductionActivation,
} from "../src/catalog-production-activation.js";
import { immutableCatalogUri } from "../src/catalog-verified-files.js";
import { createLegacyCatalogCache } from "../src/catalog-legacy-component.js";
import { independentCommanderFactsSnapshot, readIndependentCommanderFacts } from "../src/commander-facts-store.js";
import {
  prepareCommanderProfileSetupUserWrite,
  reviewCommanderProfileSetup,
} from "../src/commander-profile-setup.js";
import { getActiveCommanderRulesProfile } from "../src/commander-rules-profile-store.js";
import {
  catalogRegistryTables,
  catalogUserTables,
  convertedUserMetadataTables,
  validateCatalogReferenceControl,
} from "../src/catalog-reference-control.js";
import type { DatabaseConnection } from "../src/database.js";
import { openProductionApplicationStores, readProductionApplicationHandle, readProductionRulesDataConfiguration } from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupAsEmptyUser,
  restoreProductionCompositionBackupFromBundle,
} from "./catalog-production-composition-backup.js";
import {
  buildProductionCandidate,
  createProductionCandidateCache,
  type ProductionCandidateOptions,
} from "./catalog-production-candidate.js";
import type { ProductionMappingComponent } from "./catalog-production-mapping.js";
import {
  unsealOwnedWindowsDirectory,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";
import {
  createCommanderProfileSetupFixture,
  removeCommanderProfileSetupFixture,
} from "./commander-profile-setup-fixture.js";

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
  "deck_presentations",
  "wishlist_items",
] as const;

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

function readonlyDatabase(path: string) {
  return new Database(immutableCatalogUri(path), { readonly: true, fileMustExist: true });
}

async function tables(path: string): Promise<string[]> {
  const db = readonlyDatabase(path);
  try {
    return db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];
  } finally {
    db.close();
  }
}

async function counts(path: string, table: string): Promise<number> {
  const db = readonlyDatabase(path);
  try {
    return db.prepare(`SELECT count(*) FROM "${table}"`).pluck().get() as number;
  } finally {
    db.close();
  }
}

function rows(path: string, sql: string) {  const db = readonlyDatabase(path);
  try {
    return db.prepare(sql).all();
  } finally {
    db.close();
  }
}

function compositionAt(path: string) {
  const db = readonlyDatabase(path);
  try {
    const snapshot = readProductionActivationSnapshot(db);
    assert(snapshot.head.activeSetId, "Store has no active composition");
    return { snapshot, composition: readProductionComposition(db, snapshot.head.activeSetId) };
  } finally {
    db.close();
  }
}

async function unseal(path: string): Promise<void> {
  unsealOwnedWindowsDirectory(path);
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    if (entry.isDirectory()) await unseal(child);
    else unsealOwnedWindowsFile(child);
  }
}

async function treeBytes(path: string): Promise<number> {
  let total = 0;
  for (const entry of await readdir(path, { withFileTypes: true })) {
    const child = join(path, entry.name);
    total += entry.isDirectory() ? await treeBytes(child) : (await lstat(child)).size;
  }
  return total;
}

async function noPublishedCheckpoint(destination: string): Promise<void> {
  assert.equal(await missing(join(destination, "restoration.json")), true, "Failure published a checkpoint");
  assert.equal(await missing(join(destination, "restoration.json.pending")), true, "Failure left a pending checkpoint");
}

const parent = fileURLToPath(new URL("../../../.local/composition-empty-restore/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
  const setup = await createCommanderProfileSetupFixture(root);
  const profileInput = {
    artifact: setup.artifact,
    catalogSourceSnapshotId: setup.catalogSourceSnapshotId,
    factsSourceSnapshotId: setup.factsSourceSnapshotId,
  };
  {
    const stores = await openProductionApplicationStores(setup.handle);
    try {
      const lease = await stores.reader.acquire();
      try {
        const review = reviewCommanderProfileSetup(lease.connection, profileInput);
        const prepared = prepareCommanderProfileSetupUserWrite(lease.connection, {
          ...profileInput,
          artifactSha256: review.artifactSha256,
          fingerprint: review.fingerprint,
          expectedProfileHead: review.expectedProfileHead,
        });
        await stores.writer.apply(lease, prepared);
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
  }

  // Source of record: facts + installed profile, then the named and legacy allocation facets.
  const factsBackup = join(root, "facts-backup");
  await createProductionCompositionBackup({ ...setup.handle, destinationDirectory: factsBackup });
  const factsPin = await sha256File(join(factsBackup, "backup.json"));
  const named = join(root, "named-store");
  await restoreProductionCompositionBackup({
    ...setup.handle,
    backupDirectory: factsBackup,
    destinationDirectory: named,
    namedCollectionsUpgrade: { backupManifestSha256: factsPin },
  });
  const namedCheckpoint = join(named, "restoration.json");
  const namedHandle = await readProductionApplicationHandle(namedCheckpoint, await sha256File(namedCheckpoint));
  const namedBackup = join(root, "named-backup");
  await createProductionCompositionBackup({ ...namedHandle, destinationDirectory: namedBackup });
  const ledger = named;
  const ledgerCheckpoint = namedCheckpoint;
  const ledgerHandle = namedHandle;

  const records = (await readFile(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url), "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

  // F2: a real multi-member composition (candidate current, legacy fallback) on the
  // source store. Existing production rehearsal helpers build and activate it.
  {
    const archive = join(root, "candidate-current.gz");
    const bytes = gzipSync(records.map((row) => JSON.stringify(row)).join("\n") + "\n");
    await writeFile(archive, bytes, { flag: "wx" });
    const options: ProductionCandidateOptions = {
      kind: "authored-offline-archive",
      directory: join(ledger, "components", "current"),
      generationId: "current",
      compressedFilePath: archive,
      compressedSha256: await sha256File(archive),
      batchSize: 2,
      minimumRecords: 1,
      retrievedAt: "2026-10-01T00:00:00.000Z",
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000001",
        type: "all_cards",
        name: "Authored empty-restore composition",
        updated_at: "2026-10-01T00:00:00.000Z",
        compressed_size: bytes.length,
        jsonl_download_uri: "https://data.scryfall.io/never-requested-empty-restore.gz",
      },
    };
    const built = await buildProductionCandidate(options);
    const candidateCache = createProductionCandidateCache(built.manifest);
    const candidateLease = await candidateCache.acquire(built.identity);
    const legacyCache = createLegacyCatalogCache(ledgerHandle.legacy);
    const legacyLease = await legacyCache.acquire(ledgerHandle.legacy.identity);
    const ledgerDb = new Database(join(ledger, "user.sqlite"));
    try {
      validateCatalogReferenceControl(ledgerDb, ledgerHandle.controls, productionCompositionExtensionFor(ledgerDb));
      const components: ProductionMappingComponent[] = [
        { kind: "candidate", generationId: "current", manifest: built.manifest, lease: candidateLease },
        { kind: "legacy", generationId: "legacy-baseline", receipt: ledgerHandle.legacy, lease: legacyLease },
      ];
      const activationInput = {
        components,
        currentGenerationId: "current",
        historicalFallbackOrder: ["legacy-baseline"],
      };
      const prepared = prepareProductionCompositionActivation(ledgerDb, activationInput);
      const switched = switchProductionActivation(ledgerDb, prepared);
      assert.equal(
        completeProductionCompositionSmoke(ledgerDb, switched, activationInput).head.state,
        "healthy",
        "Candidate composition smoke did not complete",
      );
    } finally {
      ledgerDb.close();
      candidateLease.release();
      candidateCache.close();
      legacyLease.release();
      legacyCache.close();
    }
  }

  // F6: a distinct active facts snapshot B while the installed profile keeps
  // pinning the original facts snapshot A. Existing rules-data refresh builds B.
  const factsRows = [
    ...new Map(
      records
        .filter(
          (row) =>
            row.oracle_id && !["token", "double_faced_token", "emblem", "art_series"].includes(String(row.layout)),
        )
        .map((row) => [row.oracle_id, row]),
    ).values(),
  ];
  assert(factsRows.length >= 1, "Authored fixture must carry at least one non-token Oracle fact");
  // The authored source has one non-token Oracle. A distinct printing-metadata
  // value changes the snapshot content without changing the projected legality
  // facts, so B is a real second snapshot for the same Oracle identity.
  const factsBRows = factsRows.map((row) => ({ ...row, collector_number: "001B" }));
  const archiveB = join(root, "oracle-b.gz");
  const bytesB = gzipSync(factsBRows.map((row) => JSON.stringify(row)).join("\n") + "\n");
  await writeFile(archiveB, bytesB, { flag: "wx" });
  const configurationBPath = join(root, "rules-b.json");
  await writeFile(
    configurationBPath,
    JSON.stringify({
      format: "mtg-tool-rules-data-configuration-v1",
      minimumRecords: 1,
      archive: {
        path: archiveB,
        sha256: await sha256File(archiveB),
        bulkItem: {
          id: "40000000-0000-4000-8000-000000000012",
          type: "oracle_cards",
          name: "Authored Oracle facts B",
          updated_at: "2026-10-04T00:00:00Z",
          jsonl_download_uri: "https://data.scryfall.io/never-requested-oracle-b.gz",
          compressed_size: bytesB.length,
        },
      },
    }),
    { flag: "wx" },
  );
  const configurationB = await readProductionRulesDataConfiguration(
    configurationBPath,
    await sha256File(configurationBPath),
    ledgerHandle,
  );
  let activeFactsId: string;
  {
    const stores = await openProductionApplicationStores(ledgerHandle, undefined, configurationB);
    try {
      const refreshed = await stores.maintenance.refreshRulesData!({});
      assert.equal(refreshed.reusedActiveSnapshot, false, "Distinct second facts refresh must build a snapshot");
      activeFactsId = refreshed.snapshotId;
    } finally {
      stores.close();
    }
  }

  const sourceBackup = join(root, "ledger-backup");
  await createProductionCompositionBackup({ ...ledgerHandle, destinationDirectory: sourceBackup });
  const sourcePin = await sha256File(join(sourceBackup, "backup.json"));

  const sourceUserPath = join(sourceBackup, "user.sqlite");
  const sourceTables = await tables(sourceUserPath);
  assert(sourceTables.includes("commander_fact_snapshots"), "Source backup lost Commander facts");
  assert(sourceTables.includes("commander_rules_profiles"), "Source backup lost the rules profile");
  assert(
    (await counts(sourceUserPath, "inventory_lots")) > 0,
    "Source backup must carry authored personal rows",
  );
  const sourceConnection = (() => {
    const connection = {
      sqlite: readonlyDatabase(sourceUserPath),
    } as unknown as DatabaseConnection;
    return connection;
  })();
  let sourceProfileId: string;
  let sourceFactsId: string;
  let sourceProfileRow: Record<string, unknown> | undefined;
  let sourceProfileHead: Record<string, unknown> | undefined;
  let activeFactsIds: string[];
  let profileFactsIds: string[];
  try {
    const installed = getActiveCommanderRulesProfile(sourceConnection);
    assert(installed, "Source backup must carry the installed rules profile");
    sourceProfileId = installed.profile.profileId;
    assert(installed.factsSourceSnapshotId, "Installed profile must pin Commander facts");
    sourceFactsId = installed.factsSourceSnapshotId;
    assert.notEqual(sourceFactsId, activeFactsId, "Active and profile facts must be distinct");
    assert.equal(independentCommanderFactsSnapshot(sourceConnection).state, "available");
    assert.equal(independentCommanderFactsSnapshot(sourceConnection).snapshotId, activeFactsId);
    sourceProfileRow = sourceConnection.sqlite
      .prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?")
      .get(sourceProfileId) as Record<string, unknown>;
    sourceProfileHead = sourceConnection.sqlite
      .prepare("SELECT * FROM commander_rules_profile_heads WHERE format='commander-paper-multiplayer'")
      .get() as Record<string, unknown>;
    const oracleIds = (snapshotId: string) =>
      sourceConnection.sqlite
        .prepare("SELECT oracle_id FROM commander_facts WHERE source_snapshot_id=? ORDER BY oracle_id")
        .pluck()
        .all(snapshotId) as string[];
    activeFactsIds = oracleIds(activeFactsId);
    profileFactsIds = oracleIds(sourceFactsId);
    assert(activeFactsIds.length > 0 && profileFactsIds.length > 0);
    assert.equal(await counts(sourceUserPath, "commander_fact_snapshots"), 2, "Source must retain both facts heads");
  } finally {
    sourceConnection.sqlite.close();
  }
  const sourceFactsRows = rows(sourceUserPath, "SELECT * FROM commander_facts ORDER BY source_snapshot_id, oracle_id");
  const sourceFactSnapshotRows = rows(sourceUserPath, "SELECT * FROM commander_fact_snapshots ORDER BY id");
  const sourceComposition = compositionAt(sourceUserPath);
  assert.equal(sourceComposition.composition.currentGenerationId, "current");
  assert.deepEqual(sourceComposition.composition.historicalFallbackOrder, ["legacy-baseline"]);
  assert.deepEqual(
    sourceComposition.composition.members.map((member) => member.generationId).sort(),
    ["current", "legacy-baseline"],
  );
  const sourceManifestPin = await sha256File(join(sourceBackup, "backup.json"));
  const sourceUserPin = await sha256File(sourceUserPath);
  const sourceLegacyPin = await sha256File(join(sourceBackup, "components", "legacy-catalog.sqlite"));
  const sourceCandidatePin = await sha256File(join(sourceBackup, "components", "current", "catalog.sqlite"));
  assert.equal(sourceManifestPin, sourcePin);

  // Empty destination-only restore.
  const target = join(root, "empty-target");
  const restored = await restoreProductionCompositionBackupAsEmptyUser({
    backupDirectory: sourceBackup,
    backupManifestSha256: sourcePin,
    destinationDirectory: target,
  });
  assert.equal(restored.controlFormat, "composition-facts-named-collections-registered-decks-v1");
  assert.notEqual(restored.controls.storeId, ledgerHandle.controls.storeId, "Restore reused the source store identity");
  assert.equal(restored.provenance.sourceBackupManifestSha256, sourcePin);
  const targetCheckpointPath = join(target, "restoration.json");
  const targetCheckpointPin = await sha256File(targetCheckpointPath);
  const targetCheckpoint = JSON.parse(await readFile(targetCheckpointPath, "utf8")) as {
    stage: string;
    selectable: boolean;
    originConversionManifestSha256?: string;
    controls: { originUserSha256: string };
  };
  assert.equal(targetCheckpoint.stage, "restored-awaiting-application-selection");
  assert.equal(targetCheckpoint.selectable, false);
  assert.equal(targetCheckpoint.originConversionManifestSha256, undefined, "Restore claimed a conversion package");
  assert.match(targetCheckpoint.controls.originUserSha256, /^[a-f0-9]{64}$/u);

  const targetUserPath = join(target, "user.sqlite");
  const targetTables = await tables(targetUserPath);
  for (const name of ["wishlist_schema", "wishlists", "wishlist_items"])
    assert(targetTables.includes(name), `Empty restore lacks ${name}`);
  assert(targetTables.includes("registered_decks"), "Empty restore lacks registered_decks");
  const expectedTables = [
    ...catalogUserTables,
    ...catalogRegistryTables,
    ...convertedUserMetadataTables,
    "catalog_store_metadata",
    "catalog_reference_control",
    "commander_profile_activations",
    ...productionRegisteredDecksFactsWishlistExtension.tables,
  ].sort();
  assert.deepEqual(targetTables, expectedTables, "Empty restore table inventory changed");
  for (const table of [...emptyRestorePersonalTables, "named_collections", "registered_decks", "commander_profile_activations"]) {
    assert.equal(await counts(targetUserPath, table), 0, `Empty restore copied ${table}`);
  }
  const targetPersonalRows = Object.fromEntries(
    await Promise.all(emptyRestorePersonalTables.map(async (table) => [table, await counts(targetUserPath, table)] as const)),
  );
  assert.equal(await counts(targetUserPath, "commander_rules_profiles"), 1, "Active rules profile was not preserved");
  assert.equal(await counts(targetUserPath, "commander_rules_profile_heads"), 1, "Rules profile head was not preserved");
  assert.equal(await counts(targetUserPath, "commander_fact_snapshots"), 2, "Both facts heads were not preserved");
  assert((await counts(targetUserPath, "commander_facts")) > 0, "Facts rows were not preserved");
  assert.deepEqual(
    rows(targetUserPath, "SELECT * FROM commander_facts ORDER BY source_snapshot_id, oracle_id"),
    sourceFactsRows,
    "Facts rows changed",
  );
  assert.deepEqual(
    rows(targetUserPath, "SELECT * FROM commander_fact_snapshots ORDER BY id"),
    sourceFactSnapshotRows,
    "Facts snapshot rows changed",
  );

  // F2: the copied composition keeps the source current, fallback order and
  // member receipts. Source reference pins are covered after candidate profile setup below.
  const targetComposition = compositionAt(targetUserPath);
  assert.deepEqual(
    {
      currentGenerationId: targetComposition.composition.currentGenerationId,
      historicalFallbackOrder: targetComposition.composition.historicalFallbackOrder,
      members: [...targetComposition.composition.members].sort((a, b) => a.generationId.localeCompare(b.generationId)),
    },
    {
      currentGenerationId: sourceComposition.composition.currentGenerationId,
      historicalFallbackOrder: sourceComposition.composition.historicalFallbackOrder,
      members: [...sourceComposition.composition.members].sort((a, b) => a.generationId.localeCompare(b.generationId)),
    },
    "Empty restore changed the active composition identity",
  );

  const targetHandle = await readProductionApplicationHandle(targetCheckpointPath, targetCheckpointPin);
  {
    const stores = await openProductionApplicationStores(targetHandle);
    try {
      assert(stores.reader.verifyNow, "Production reader must support deep verification");
      await stores.reader.verifyNow();
    } finally {
      stores.close();
    }
  }
  {
    const stores = await openProductionApplicationStores(targetHandle);
    try {
      assert(stores.reader.startVerification && stores.reader.verifyNow && stores.reader.verificationStatus,
        "Production reader must expose verification lifecycle and status");
      stores.reader.startVerification();
      await stores.reader.verifyNow();
      const verified = stores.reader.verificationStatus();
      assert.equal(verified.state, "verified");
      assert(verified.completedAt, "Deep verification did not complete");
      for (let i = 0; i < 3; i++) {
        const read = await stores.reader.acquire();
        try {
          assert.equal(read.connection.sqlite.prepare("SELECT count(*) FROM registered_decks").pluck().get(), 0);
        } finally {
          read.release();
        }
        assert.deepEqual(stores.reader.verificationStatus(), verified, "Read restarted completed deep verification");
      }
      assert.equal((await stores.maintenance.status()).availability, "healthy");
      // A newly created empty store already has the wishlist facet, so the first writes are
      // ordinary reviewed plans rather than one-time upgrades. Create the first list first.
      const listLease = await stores.reader.acquire();
      try {
        await stores.writer.apply(
          listLease,
          prepareWishlistUserWrite(
            listLease.connection,
            {
              type: "create",
              wishlistId: "00000000-0000-4000-8000-000000000001",
              name: "Wishlist",
              accentColor: null,
              coverImage: null,
            },
            "2026-11-05T11:59:00.000Z",
          ),
        );
      } finally {
        listLease.release();
      }
      const wishlistLease = await stores.reader.acquire();
      try {
        const card = wishlistLease.connection.sqlite
          .prepare("SELECT oracle_id,name FROM oracle_cards WHERE oracle_id IS NOT NULL ORDER BY oracle_id LIMIT 1")
          .get() as { oracle_id: string; name: string };
        assert(card, "Restored catalog has no Oracle card for the wishlist write");
        const added = await stores.writer.apply(
          wishlistLease,
          prepareWishlistUserWrite(
            wishlistLease.connection,
            {
              type: "add-item",
              wishlistId: "00000000-0000-4000-8000-000000000001",
              expectedRevision: 0,
              itemId: "00000000-0000-4000-8000-0000000000aa",
              oracleId: oracleIdSchema.parse(card.oracle_id),
              name: card.name,
              quantity: 1,
              printingId: null,
              finish: null,
            },
            "2026-11-05T12:00:00.000Z",
          ),
        );
        assert.equal(added?.revision, 1, "New empty store could not add a wishlist card");
        assert.equal(added.items[0]?.name, card.name);
      } finally {
        wishlistLease.release();
      }
      const lease = await stores.reader.acquire();
      try {
        const installed = getActiveCommanderRulesProfile(lease.connection);
        assert(installed, "Restored store lost the active rules profile");
        assert.equal(installed.profile.profileId, sourceProfileId);
        assert.equal(installed.catalogSourceSnapshotId, setup.catalogSourceSnapshotId);
        assert.equal(installed.factsSourceSnapshotId, sourceFactsId, "Profile facts pin changed");
        assert.deepEqual(
          lease.connection.sqlite
            .prepare("SELECT * FROM commander_rules_profiles WHERE profile_id=?")
            .get(sourceProfileId),
          sourceProfileRow,
          "Restored rules profile payload changed",
        );
        assert.deepEqual(
          lease.connection.sqlite
            .prepare("SELECT * FROM commander_rules_profile_heads WHERE format='commander-paper-multiplayer'")
            .get(),
          sourceProfileHead,
          "Restored rules profile head changed",
        );
        const activeFacts = independentCommanderFactsSnapshot(lease.connection);
        assert.equal(activeFacts.state, "available");
        assert.equal(activeFacts.snapshotId, activeFactsId, "Active facts head changed");
        const banned = installed.bannedCards[0];
        assert(banned, "Authored profile must have a banned card");
        // F6: offline profile-pinned facts read A and active facts read B both work.
        const profileRead = readIndependentCommanderFacts(lease.connection, [banned.oracleId], sourceFactsId);
        assert.equal(profileRead.state, "available", "Profile-pinned facts read is unavailable");
        assert.deepEqual(profileRead.unavailableOracleIds, [], "Offline profile fact read is incomplete");
        assert(
          "projections" in profileRead && profileRead.projections[0]?.sourceSnapshotId === sourceFactsId,
          "Profile fact read resolved another snapshot",
        );
        const activeRead = readIndependentCommanderFacts(lease.connection, activeFactsIds);
        assert.equal(activeRead.state, "available", "Active facts read is unavailable");
        assert.deepEqual(activeRead.unavailableOracleIds, [], "Offline active fact read is incomplete");
        assert(
          "projections" in activeRead && activeRead.projections[0]?.sourceSnapshotId === activeFactsId,
          "Active fact read resolved another snapshot",
        );
        assert.equal(
          lease.connection.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get(),
          0,
        );
        assert.equal(
          lease.connection.sqlite.prepare("SELECT count(*) FROM registered_decks").pluck().get(),
          0,
        );
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
  }

  // Prove the new store is independently recoverable after the original target is gone.
  const targetBackup = join(root, "target-backup");
  await createProductionCompositionBackup({ ...targetHandle, destinationDirectory: targetBackup });
  const targetBackupPin = await sha256File(join(targetBackup, "backup.json"));
  await unseal(target);
  await rm(target, { recursive: true, force: true });
  assert.equal(await missing(target), true, "Original target survived independent recovery setup");
  const recovered = join(root, "recovered");
  await restoreProductionCompositionBackupFromBundle({
    backupDirectory: targetBackup,
    backupManifestSha256: targetBackupPin,
    destinationDirectory: recovered,
  });
  const recoveredCheckpoint = join(recovered, "restoration.json");
  const recoveredHandle = await readProductionApplicationHandle(
    recoveredCheckpoint,
    await sha256File(recoveredCheckpoint),
  );
  const recoveredStores = await openProductionApplicationStores(recoveredHandle);
  try {
    assert.equal((await recoveredStores.maintenance.status()).availability, "healthy");
    const lease = await recoveredStores.reader.acquire();
    try {
      const installed = getActiveCommanderRulesProfile(lease.connection);
      assert.equal(installed?.profile.profileId, sourceProfileId);
      assert.equal(installed?.factsSourceSnapshotId, sourceFactsId);
      assert.equal(independentCommanderFactsSnapshot(lease.connection).snapshotId, activeFactsId);
      const banned = installed!.bannedCards[0]!;
      assert.equal(
        readIndependentCommanderFacts(lease.connection, [banned.oracleId], sourceFactsId).state,
        "available",
      );
      assert.equal(readIndependentCommanderFacts(lease.connection, activeFactsIds).state, "available");
      for (const table of emptyRestorePersonalTables)
        assert.equal(
          lease.connection.sqlite.prepare(`SELECT count(*) FROM "${table}"`).pluck().get(),
          // The authored wishlist write happened before this recovery backup.
          table === "wishlist_items" ? 1 : 0,
          table === "wishlist_items" ? "Independent recovery lost the wishlist item" : `Independent recovery copied ${table}`,
        );
    } finally {
      lease.release();
    }
  } finally {
    recoveredStores.close();
  }

  // Failure paths: no published checkpoint.
  const wrongHashDestination = join(root, "wrong-hash");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: sourceBackup,
      backupManifestSha256: "0".repeat(64),
      destinationDirectory: wrongHashDestination,
    }),
    /Reviewed backup hash changed/u,
  );
  assert.equal(await missing(wrongHashDestination), true);
  await noPublishedCheckpoint(wrongHashDestination);

  const existingDestination = join(root, "existing-destination");
  await mkdir(existingDestination);
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: sourceBackup,
      backupManifestSha256: sourcePin,
      destinationDirectory: existingDestination,
    }),
    /Destination overwrite refused/u,
  );
  await noPublishedCheckpoint(existingDestination);

  const overlappingDestination = join(sourceBackup, "nested-restore");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: sourceBackup,
      backupManifestSha256: sourcePin,
      destinationDirectory: overlappingDestination,
    }),
    /cannot overlap/u,
  );
  assert.equal(await missing(overlappingDestination), true);
  await noPublishedCheckpoint(overlappingDestination);

  // F4: every declared fault point leaves no accepted checkpoint. The existing
  // shared copy helper exposes no per-file mid-copy hook, so cancellation is
  // exercised at the copy boundary rather than inventing new architecture.
  for (const point of [
    "after-empty-user",
    "after-catalog-rows",
    "after-component-copy",
    "after-activation",
    "after-user-close",
    "before-publication",
  ] as const) {
    const destination = join(root, `fault-${point}`);
    await assert.rejects(
      restoreProductionCompositionBackupAsEmptyUser({
        backupDirectory: sourceBackup,
        backupManifestSha256: sourcePin,
        destinationDirectory: destination,
        fault: (current) => {
          if (current === point) throw new Error(`authored restore interruption ${point}`);
        },
      }),
      /authored restore interruption/u,
    );
    assert.equal(await missing(destination), false, `Fault ${point} was removed before diagnosis`);
    await noPublishedCheckpoint(destination);
  }

  const changedClosedDestination = join(root, "changed-closed-user");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: sourceBackup,
      backupManifestSha256: sourcePin,
      destinationDirectory: changedClosedDestination,
      fault: (point) => {
        if (point !== "after-user-close") return;
        const changed = new Database(join(changedClosedDestination, "user.sqlite"));
        try {
          changed.pragma("foreign_keys=ON");
          changed.pragma("recursive_triggers=ON");
          changed.pragma("synchronous=FULL");
          changed.function("catalog_gate_authorized", () => 1);
          changed.prepare("DELETE FROM commander_rules_profile_heads").run();
        } finally {
          changed.close();
        }
      },
    }),
    /Closed empty restore changed before publication/u,
  );
  await noPublishedCheckpoint(changedClosedDestination);

  const cancelledDestination = join(root, "cancelled");
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: sourceBackup,
      backupManifestSha256: sourcePin,
      destinationDirectory: cancelledDestination,
      signal: controller.signal,
    }),
  );
  assert.equal(await missing(cancelledDestination), true);
  await noPublishedCheckpoint(cancelledDestination);

  const copyCancelledDestination = join(root, "cancelled-after-copy");
  const copyController = new AbortController();
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: sourceBackup,
      backupManifestSha256: sourcePin,
      destinationDirectory: copyCancelledDestination,
      signal: copyController.signal,
      fault: (current) => {
        if (current === "after-component-copy") copyController.abort();
      },
    }),
    (error: Error) => error.name === "AbortError",
  );
  assert.equal(await missing(copyCancelledDestination), false);
  await noPublishedCheckpoint(copyCancelledDestination);

  const tamperedSource = join(root, "tampered-backup");
  await cp(sourceBackup, tamperedSource, { recursive: true });
  const tamperedUser = join(tamperedSource, "user.sqlite");
  unsealOwnedWindowsFile(tamperedUser);
  await appendFile(tamperedUser, Buffer.from("tampered"));
  const tamperedDestination = join(root, "tampered-destination");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: tamperedSource,
      backupManifestSha256: sourcePin,
      destinationDirectory: tamperedDestination,
    }),
    /Expected values|hash|integrity|changed|unsupported/iu,
  );
  assert.equal(await missing(tamperedDestination), true, "Tampered source created a destination");
  await noPublishedCheckpoint(tamperedDestination);

  // F5: a catalog component byte change and a changed manifest under the original
  // review pin both refuse before any target is created.
  const tamperedComponent = join(root, "tampered-component");
  await cp(sourceBackup, tamperedComponent, { recursive: true });
  const tamperedComponentFile = join(tamperedComponent, "components", "legacy-catalog.sqlite");
  unsealOwnedWindowsFile(tamperedComponentFile);
  await appendFile(tamperedComponentFile, Buffer.from("tampered-component"));
  const tamperedComponentDestination = join(root, "tampered-component-destination");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: tamperedComponent,
      backupManifestSha256: sourcePin,
      destinationDirectory: tamperedComponentDestination,
    }),
    /hash|changed|Expected values|integrity|component|size|mismatch/iu,
  );
  assert.equal(await missing(tamperedComponentDestination), true, "Tampered component created a destination");
  await noPublishedCheckpoint(tamperedComponentDestination);

  const changedManifest = join(root, "changed-manifest");
  await cp(sourceBackup, changedManifest, { recursive: true });
  const changedManifestFile = join(changedManifest, "backup.json");
  unsealOwnedWindowsFile(changedManifestFile);
  await appendFile(changedManifestFile, Buffer.from("\n"));
  const changedManifestDestination = join(root, "changed-manifest-destination");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: changedManifest,
      backupManifestSha256: sourcePin,
      destinationDirectory: changedManifestDestination,
    }),
    /Reviewed backup hash changed/u,
  );
  assert.equal(await missing(changedManifestDestination), true, "Changed manifest created a destination");
  await noPublishedCheckpoint(changedManifestDestination);

  // A real verified backup of a store with an incomplete or dangling facts
  // closure must refuse rather than retain a silently broken profile.
  const tamperFacts = async (
    name: string,
    factsId: string,
    mutate: (db: Database.Database, factsId: string) => void,
  ): Promise<{ backup: string; pin: string }> => {
    const store = join(root, `${name}-store`);
    await cp(ledger, store, { recursive: true });
    const checkpoint = join(store, "restoration.json");
    const handle = await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint));
    const db = new Database(handle.userPath);
    try {
      db.pragma("foreign_keys=ON");
      db.pragma("recursive_triggers=ON");
      const triggers = db
        .prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger' AND name IN ('commander_facts_delete_immutable','commander_fact_snapshot_delete_immutable')")
        .all() as { name: string; sql: string }[];
      assert.equal(triggers.length, 2, "Facts immutability triggers changed");
      for (const trigger of triggers) db.exec(`DROP TRIGGER "${trigger.name}"`);
      mutate(db, factsId);
      for (const trigger of triggers) db.exec(trigger.sql);
    } finally {
      db.close();
    }
    const backup = join(root, `${name}-backup`);
    await createProductionCompositionBackup({ ...handle, destinationDirectory: backup });
    return { backup, pin: await sha256File(join(backup, "backup.json")) };
  };
  const incomplete = await tamperFacts("incomplete-facts", activeFactsId, (db, factsId) => {
    db.prepare("DELETE FROM commander_facts WHERE source_snapshot_id=? AND oracle_id=(SELECT oracle_id FROM commander_facts WHERE source_snapshot_id=? ORDER BY oracle_id LIMIT 1)").run(factsId, factsId);
  });
  const incompleteDestination = join(root, "incomplete-destination");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: incomplete.backup,
      backupManifestSha256: incomplete.pin,
      destinationDirectory: incompleteDestination,
    }),
    /facts snapshot .* incomplete/iu,
  );
  assert.equal(await missing(incompleteDestination), true);
  await noPublishedCheckpoint(incompleteDestination);
  // The installed profile still pins A, so removing A (not the active B) leaves
  // the dangling profile closure this case protects.
  const dangling = await tamperFacts("dangling-facts", sourceFactsId, (db, factsId) => {
    db.prepare("DELETE FROM commander_facts WHERE source_snapshot_id=?").run(factsId);
    db.prepare("DELETE FROM commander_fact_snapshots WHERE id=?").run(factsId);
  });
  const danglingDestination = join(root, "dangling-destination");
  await assert.rejects(
    restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: dangling.backup,
      backupManifestSha256: dangling.pin,
      destinationDirectory: danglingDestination,
    }),
    /facts snapshot .* incomplete/iu,
  );
  assert.equal(await missing(danglingDestination), true);
  await noPublishedCheckpoint(danglingDestination);
  // Opting out of the stale-pinned profile restores the same backup with only the active facts and no profile.
  const withoutProfileDestination = join(root, "without-profile-destination");
  await restoreProductionCompositionBackupAsEmptyUser({
    backupDirectory: dangling.backup,
    backupManifestSha256: dangling.pin,
    destinationDirectory: withoutProfileDestination,
    withoutRulesProfile: true,
  });
  const withoutProfileUser = join(withoutProfileDestination, "user.sqlite");
  assert.equal(await counts(withoutProfileUser, "commander_rules_profiles"), 0, "Opt-out restore kept the profile");
  assert.equal(await counts(withoutProfileUser, "commander_rules_profile_heads"), 0, "Opt-out restore kept the profile head");
  assert.deepEqual(
    rows(withoutProfileUser, "SELECT id FROM commander_fact_snapshots").map((row) => (row as { id: string }).id),
    [activeFactsId],
    "Opt-out restore did not keep exactly the active facts",
  );
  // The documented follow-up: the guarded setup installs the profile again, pinned to the active facts.
  let candidateSourceSnapshotId: string;
  {
    const checkpoint = join(withoutProfileDestination, "restoration.json");
    const recorded = JSON.parse(await readFile(checkpoint, "utf8")) as { provenance: { withoutRulesProfile?: boolean } };
    assert.equal(recorded.provenance.withoutRulesProfile, true, "Checkpoint did not record the opt-out");
    const stores = await openProductionApplicationStores(
      await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint)),
    );
    try {
      const lease = await stores.reader.acquire();
      try {
        // Same bindings as the app's setup route: the lease's active catalog source and the active facts.
        candidateSourceSnapshotId = lease.sourceSnapshotId;
        const input = {
          artifact: profileInput.artifact,
          catalogSourceSnapshotId: lease.sourceSnapshotId,
          factsSourceSnapshotId: activeFactsId,
        };
        const review = reviewCommanderProfileSetup(lease.connection, input);
        await stores.writer.apply(
          lease,
          prepareCommanderProfileSetupUserWrite(lease.connection, {
            ...input,
            artifactSha256: review.artifactSha256,
            fingerprint: review.fingerprint,
            expectedProfileHead: review.expectedProfileHead,
          }),
        );
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
    const reopened = readonlyDatabase(withoutProfileUser);
    try {
      assert.equal(
        getActiveCommanderRulesProfile({ sqlite: reopened } as unknown as DatabaseConnection)?.factsSourceSnapshotId,
        activeFactsId,
        "Reinstalled profile is not pinned to the active facts",
      );
    } finally {
      reopened.close();
    }
  }

  // Profile setup registers the candidate's source row and immutable origin through the production writer.
  assert.notEqual(candidateSourceSnapshotId, setup.catalogSourceSnapshotId);
  const candidateSourcePin = [{
    family: "source",
    key_json: JSON.stringify([candidateSourceSnapshotId]),
    generation_id: "current",
  }];
  assert.deepEqual(
    rows(withoutProfileUser, "SELECT * FROM catalog_reference_origins WHERE family='source'"),
    candidateSourcePin,
    "Production setup did not persist the candidate source pin",
  );
  assert(
    rows(withoutProfileUser, "SELECT source_snapshot_id FROM catalog_sources")
      .some((row) => (row as { source_snapshot_id: string }).source_snapshot_id === candidateSourceSnapshotId),
    "Production setup did not register the candidate source row",
  );
  const candidateProfileBackup = join(root, "candidate-profile-backup");
  await createProductionCompositionBackup({
    ...await readProductionApplicationHandle(
      join(withoutProfileDestination, "restoration.json"),
      await sha256File(join(withoutProfileDestination, "restoration.json")),
    ),
    destinationDirectory: candidateProfileBackup,
  });
  const candidateProfileBackupPin = await sha256File(join(candidateProfileBackup, "backup.json"));
  const restoredSourcePins = [];
  for (const withoutRulesProfile of [false, true]) {
    const destinationDirectory = join(root, `candidate-source-pin-${withoutRulesProfile}`);
    await restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: candidateProfileBackup,
      backupManifestSha256: candidateProfileBackupPin,
      destinationDirectory,
      ...(withoutRulesProfile ? { withoutRulesProfile } : {}),
    });
    const userPath = join(destinationDirectory, "user.sqlite");
    restoredSourcePins.push(rows(userPath, "SELECT * FROM catalog_reference_origins ORDER BY family,key_json"));
    assert.equal(await counts(userPath, "commander_rules_profiles"), withoutRulesProfile ? 0 : 1);
  }
  assert.deepEqual(
    restoredSourcePins,
    [candidateSourcePin, candidateSourcePin],
    `Both empty restore modes must retain exactly the copied candidate source pin, with no non-copied origins: ${JSON.stringify(restoredSourcePins)}`,
  );
  // The pinned store opens through the app's production readers, and the next empty restore
  // (which reads pins only from the persisted origins) of its backup keeps the same pin.
  {
    const pinnedCheckpoint = join(root, "candidate-source-pin-true", "restoration.json");
    const pinnedHandle = await readProductionApplicationHandle(pinnedCheckpoint, await sha256File(pinnedCheckpoint));
    const stores = await openProductionApplicationStores(pinnedHandle);
    try {
      const lease = await stores.reader.acquire();
      try {
        assert.equal(lease.sourceSnapshotId, candidateSourceSnapshotId, "Pinned restore lost its active catalog source");
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
    const chainBackup = join(root, "candidate-source-pin-chain-backup");
    await createProductionCompositionBackup({ ...pinnedHandle, destinationDirectory: chainBackup });
    const chainDestination = join(root, "candidate-source-pin-chain");
    await restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory: chainBackup,
      backupManifestSha256: await sha256File(join(chainBackup, "backup.json")),
      destinationDirectory: chainDestination,
      withoutRulesProfile: true,
    });
    assert.deepEqual(
      rows(join(chainDestination, "user.sqlite"), "SELECT * FROM catalog_reference_origins ORDER BY family,key_json"),
      candidateSourcePin,
      "A restore of a restored store lost the carried source pin",
    );
  }

  assert.equal(await sha256File(join(sourceBackup, "backup.json")), sourcePin, "Source manifest changed");
  assert.equal(await sha256File(sourceUserPath), sourceUserPin, "Source user changed");
  assert.equal(await sha256File(join(sourceBackup, "components", "legacy-catalog.sqlite")), sourceLegacyPin, "Source catalog changed");
  assert.equal(
    await sha256File(join(sourceBackup, "components", "current", "catalog.sqlite")),
    sourceCandidatePin,
    "Source candidate component changed",
  );

  const fixtureBytes = await treeBytes(root);
  assert(fixtureBytes <= 256 * 1024 * 1024, "Authored fixture exceeded its 256 MiB budget");
  console.log(
    JSON.stringify({
      controlFormat: restored.controlFormat,
      wishlistFacet: true,
      personalRows: targetPersonalRows,
      activeProfile: sourceProfileId,
      activeFactsId,
      profileFactsId: sourceFactsId,
      distinctFacts: activeFactsId !== sourceFactsId,
      changedClosedUserRefused: true,
      composition: {
        current: sourceComposition.composition.currentGenerationId,
        fallback: sourceComposition.composition.historicalFallbackOrder,
        members: sourceComposition.composition.members.map((member) => member.generationId).sort(),
      },
      independentBundleRestore: true,
      candidateSourcePinRestored: true,
      candidateSourcePinWithoutProfile: true,
      candidateSourcePinChained: true,
      verificationSettledAcrossReads: true,
      failuresWithoutCheckpoint: true,
      fixtureBytes,
    }),
  );
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
  await removeCommanderProfileSetupFixture(root);
}
