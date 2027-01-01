// packages/data/scripts/named-collections-populated-facts-rehearsal.ts
//
// Synthesises a valid-profile catalog, converts/bootstrap it with the commander
// facts extension installed, populates independent Commander facts from two
// distinct authored Oracle archives, upgrades the populated-facts composition to
// named collections, and finally restores the resulting upgraded composition from
// its own destination-only backup while the original source and named trees are
// made unavailable under the synthetic root. Only authored bytes are touched.
//
// Offline invariants:
//   - no application selector, provider fetch, network call, or user file path
//   - no read of the immutable backup user.sqlite (WAL sidecars avoided)
//   - cleanup restricted to the authored mkdtemp parent
import Database from "better-sqlite3";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, rename, copyFile, writeFile, realpath } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { openDatabase } from "../src/database.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import {
  catalogSchemaSha256,
  readCatalogReferenceToken,
} from "../src/catalog-reference-control.js";
import {
  catalogTableDigest,
  catalogSequencesSha256,
} from "../src/catalog-legacy-component.js";
import { readProductionActivationSnapshot } from "../src/catalog-production-activation.js";
import {
  COMMANDER_FACTS_SOURCE_SCHEMA,
  commanderFactsStatus,
  readIndependentCommanderFacts,
  type CommanderFactsSnapshotRow,
} from "../src/commander-facts-store.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  readProductionApplicationHandle,
  activateInitialProductionComposition,
  openProductionApplicationStores,
  readProductionRulesDataConfiguration,
} from "./catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "./catalog-production-composition-backup.js";
import {
  unsealOwnedWindowsDirectory,
  unsealOwnedWindowsFile,
} from "./catalog-conversion-safety.js";
import {
  listNamedCollectionIdentities,
  validateNamedCollectionRows,
} from "../src/named-collection-schema.js";
import {
  getCollectionHeadStatus,
  getCurrentCollectionLots,
} from "../src/collection-store.js";

assert.equal(process.argv.length, 2, "Offline authored fixtures only");
const parent = fileURLToPath(new URL("../../../.local/named-collections-populated-facts/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
const migratedAt = "2026-10-10T12:00:00.000Z";
try {
  // 1. Valid-profile fixture -> verified backup -> destination conversion -> bootstrap.
  const original = openDatabase(await createMigrationFixture(root, true));
  // Capture fixture rows strictly before the verified backup is produced.
  const originalSourceRows = original.sqlite
    .prepare("SELECT * FROM collection_sources ORDER BY namespace")
    .all();
  const originalProfileHeadRows = original.sqlite
    .prepare("SELECT * FROM commander_rules_profile_heads ORDER BY format")
    .all();
  const originalProfileRows = original.sqlite.prepare("SELECT * FROM commander_rules_profiles ORDER BY profile_id").all();
  const originalLotRows = original.sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all();
  assert(originalProfileHeadRows.length > 0, "Valid-profile fixture must pin a profile head");
  const originalBackup = join(root, "original.sqlite");
  try {
    await createVerifiedBackup(original, originalBackup);
  } finally {
    original.close();
  }
  const converted = join(root, "converted");
  const destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: originalBackup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({
    conversionDirectory: converted,
    destinationDirectory: destination,
    composition: true,
    commanderFacts: true,
    evidenceLayout: "legacy",
  });
  assert.equal(initial.controlFormat, "composition-facts-v1");
  const checkpoint = join(destination, "initialization.json");
  const checkpointPin = await sha256File(checkpoint);
  const handle = await readProductionApplicationHandle(checkpoint, checkpointPin);
  await activateInitialProductionComposition(handle);

  // 2. Two distinct authored Oracle refreshes populate independent Commander facts.
  const fixtureRows = (await readFile(
    new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url),
    "utf8",
  ))
    .trim()
    .split("\n")
    .map(line => JSON.parse(line));
  const eligible = fixtureRows.filter(
    row => row.oracle_id && !["token", "double_faced_token", "emblem", "art_series"].includes(row.layout),
  );
  const dedupedRows = [...new Map(eligible.map(row => [row.oracle_id, row])).values()];
  assert(dedupedRows.length > 0, "Fixture lacks eligible commander facts");
  // An authored independent identity absent from the printing catalog proves
  // historical facts need not be rebound to full-catalog identities or holdings.
  dedupedRows.push({
    ...dedupedRows[0],
    id: "20000000-0000-4000-8000-000000000099",
    oracle_id: "10000000-0000-4000-8000-000000000099",
  });

  async function writeArchive(path: string, rows: unknown[]): Promise<{ bytes: number; sha256: string }> {
    const payload = gzipSync(rows.map(row => JSON.stringify(row)).join("\n") + "\n");
    await writeFile(path, payload);
    return { bytes: payload.length, sha256: await sha256File(path) };
  }
  const archiveA = join(root, "oracle-a.gz");
  const archiveB = join(root, "oracle-b.gz");
  const statsA = await writeArchive(archiveA, dedupedRows);
  // Preserve at least one overlapping Oracle and retain another only in history.
  assert(dedupedRows.length >= 2, "Authored fixture must exercise active and historical-only facts");
  const subsetB = dedupedRows.slice(0, dedupedRows.length - 1);
  const statsB = await writeArchive(archiveB, subsetB);
  assert.notEqual(statsA.sha256, statsB.sha256, "Authored Oracle snapshots must differ");

  const configPathA = join(root, "rules-a.json");
  const configPathB = join(root, "rules-b.json");
  await writeFile(configPathA, JSON.stringify({
    format: "mtg-tool-rules-data-configuration-v1",
    minimumRecords: 1,
    archive: {
      path: archiveA,
      sha256: statsA.sha256,
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000011",
        type: "oracle_cards",
        name: "Offline Oracle facts A",
        updated_at: "2026-10-03T00:00:00Z",
        jsonl_download_uri: "https://data.scryfall.io/never-requested-oracle-a.gz",
        compressed_size: statsA.bytes,
      },
    },
  }));
  await writeFile(configPathB, JSON.stringify({
    format: "mtg-tool-rules-data-configuration-v1",
    minimumRecords: 1,
    archive: {
      path: archiveB,
      sha256: statsB.sha256,
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000012",
        type: "oracle_cards",
        name: "Offline Oracle facts B",
        updated_at: "2026-10-04T00:00:00Z",
        jsonl_download_uri: "https://data.scryfall.io/never-requested-oracle-b.gz",
        compressed_size: statsB.bytes,
      },
    },
  }));

  await assert.rejects(
    readProductionRulesDataConfiguration(configPathA, "0".repeat(64), handle),
    /hash changed/u,
  );

  const configurationA = await readProductionRulesDataConfiguration(configPathA, await sha256File(configPathA), handle);
  let catalogSnapshotId: string;
  let factSnapshotIdA: string;
  {
    const stores = await openProductionApplicationStores(handle, undefined, configurationA);
    try {
      const before = await stores.maintenance.status();
      catalogSnapshotId = before.active!.snapshotId;
      assert.equal((await stores.maintenance.rulesStatus!()).supported, true);
      const refreshed = await stores.maintenance.refreshRulesData!({});
      assert.equal(refreshed.reusedActiveSnapshot, false, "First refresh must build a snapshot");
      factSnapshotIdA = refreshed.snapshotId;
      const lease = await stores.reader.acquire();
      try {
        const status = commanderFactsStatus(lease.connection);
        assert.equal(status.supported, true);
        assert.equal(status.active!.snapshotId, factSnapshotIdA);
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
  }

  const configurationB = await readProductionRulesDataConfiguration(configPathB, await sha256File(configPathB), handle);
  let factSnapshotIdB: string;
  let sourceActiveProjection: ReturnType<typeof readIndependentCommanderFacts>;
  let sourceHistoricalProjection: ReturnType<typeof readIndependentCommanderFacts>;
  const currentOracleIds = subsetB.map(row => row.oracle_id as string);
  const historicalOracleIds = dedupedRows.map(row => row.oracle_id as string);
  {
    const stores = await openProductionApplicationStores(handle, undefined, configurationB);
    try {
      const refreshed = await stores.maintenance.refreshRulesData!({});
      assert.equal(refreshed.reusedActiveSnapshot, false, "Distinct second refresh must build a snapshot");
      factSnapshotIdB = refreshed.snapshotId;
      assert.notEqual(factSnapshotIdB, factSnapshotIdA, "Second refresh must be a distinct snapshot");
      const reused = await stores.maintenance.refreshRulesData!({});
      assert.equal(reused.reusedActiveSnapshot, true);
      assert.equal(reused.snapshotId, factSnapshotIdB);
      // The catalog composition head is not advanced by facts refresh.
      assert.equal((await stores.maintenance.status()).active!.snapshotId, catalogSnapshotId);
      assert.equal((await stores.maintenance.rulesStatus!()).active!.snapshotId, factSnapshotIdB);
      const lease = await stores.reader.acquire();
      try {
        sourceActiveProjection = readIndependentCommanderFacts(lease.connection, currentOracleIds);
        sourceHistoricalProjection = readIndependentCommanderFacts(lease.connection, historicalOracleIds, factSnapshotIdA);
        assert.equal(sourceActiveProjection.state, "available");
        assert.equal(sourceHistoricalProjection.state, "available");
        assert("projections" in sourceActiveProjection && "projections" in sourceHistoricalProjection);
        assert.equal(sourceActiveProjection.projections.length, subsetB.length);
        assert.equal(sourceHistoricalProjection.projections.length, dedupedRows.length);
        assert.deepEqual(sourceActiveProjection.unavailableOracleIds, []);
        assert.deepEqual(sourceHistoricalProjection.unavailableOracleIds, []);
        const historicalOnly = readIndependentCommanderFacts(lease.connection, [dedupedRows.at(-1)!.oracle_id]);
        assert("unavailableOracleIds" in historicalOnly);
        assert.deepEqual(historicalOnly.unavailableOracleIds, [dedupedRows.at(-1)!.oracle_id]);
      } finally { lease.release(); }
    } finally {
      stores.close();
    }
  }

  // Capture source-store digests after both refreshes and before the named upgrade.
  const inspectSource = new Database(handle.userPath, { fileMustExist: true });
  let factsDigest: ReturnType<typeof catalogTableDigest>;
  let factSnapshotsDigest: ReturnType<typeof catalogTableDigest>;
  let profilesDigest: ReturnType<typeof catalogTableDigest>;
  let profileHeadsDigest: ReturnType<typeof catalogTableDigest>;
  let sourceSnapshotsDigest: ReturnType<typeof catalogTableDigest>;
  let lotsDigest: ReturnType<typeof catalogTableDigest>;
  let decksDigest: ReturnType<typeof catalogTableDigest>;
  let deckEntriesDigest: ReturnType<typeof catalogTableDigest>;
  let deckHeadsDigest: ReturnType<typeof catalogTableDigest>;
  let sourceSequencesSha256: string;
  let sourceReferenceToken: ReturnType<typeof readCatalogReferenceToken>;
  try {
    factsDigest = catalogTableDigest(inspectSource, "commander_facts");
    factSnapshotsDigest = catalogTableDigest(inspectSource, "commander_fact_snapshots");
    profilesDigest = catalogTableDigest(inspectSource, "commander_rules_profiles");
    profileHeadsDigest = catalogTableDigest(inspectSource, "commander_rules_profile_heads");
    sourceSnapshotsDigest = catalogTableDigest(inspectSource, "catalog_sources");
    lotsDigest = catalogTableDigest(inspectSource, "inventory_lots");
    decksDigest = catalogTableDigest(inspectSource, "decks");
    deckEntriesDigest = catalogTableDigest(inspectSource, "deck_entries");
    deckHeadsDigest = catalogTableDigest(inspectSource, "deck_heads");
    sourceSequencesSha256 = catalogSequencesSha256(inspectSource);
    sourceReferenceToken = readCatalogReferenceToken(inspectSource);
    assert.deepEqual(inspectSource.prepare("SELECT * FROM commander_rules_profiles ORDER BY profile_id").all(), originalProfileRows);
    assert.deepEqual(inspectSource.prepare("SELECT * FROM commander_rules_profile_heads ORDER BY format").all(), originalProfileHeadRows);
    assert.deepEqual(inspectSource.prepare("SELECT * FROM inventory_lots ORDER BY id").all(), originalLotRows);

    assert.equal(factsDigest.rows, dedupedRows.length + subsetB.length);
    assert.equal(factSnapshotsDigest.rows, 2, "Two distinct refreshes must leave a two-entry history");
    assert(profilesDigest.rows > 0, "Profile pins must be present");
    assert(profileHeadsDigest.rows > 0, "Profile head pins must be present");
    assert(sourceSnapshotsDigest.rows > 0, "Catalog source head must be present");
    assert(lotsDigest.rows > 0, "Physical lots must be present");
    assert(decksDigest.rows > 0, "Deck history must be present");
    assert(deckEntriesDigest.rows > 0, "Deck entries must be present");

    // Nonempty facts history/head/source provenance on the populated store.
    const factSnapshotRows = inspectSource
      .prepare("SELECT * FROM commander_fact_snapshots ORDER BY retrieved_at, id")
      .all() as CommanderFactsSnapshotRow[];
    assert(factSnapshotRows.some(row => row.status === "active" && row.id === factSnapshotIdB));
    assert(factSnapshotRows.some(row => row.status === "superseded" && row.id === factSnapshotIdA));
    for (const expected of [
      { id: factSnapshotIdA, content_sha256: statsA.sha256, provider_updated_at: "2026-10-03T00:00:00Z", fact_count: dedupedRows.length },
      { id: factSnapshotIdB, content_sha256: statsB.sha256, provider_updated_at: "2026-10-04T00:00:00Z", fact_count: subsetB.length },
    ]) {
      const row = factSnapshotRows.find(row => row.id === expected.id)!;
      assert.deepEqual({ id: row.id, content_sha256: row.content_sha256, provider_updated_at: row.provider_updated_at, fact_count: row.fact_count }, expected);
      assert.equal(row.provider, "scryfall");
      assert.equal(row.feed, "oracle_cards");
      assert.equal(row.source_schema, COMMANDER_FACTS_SOURCE_SCHEMA);
      assert.equal(row.schema_version, 1);
      assert(!Number.isNaN(Date.parse(row.retrieved_at)));
    }
    const activeCount = inspectSource
      .prepare("SELECT count(*) FROM commander_facts WHERE source_snapshot_id=?")
      .pluck()
      .get(factSnapshotIdB) as number;
    assert.equal(activeCount, subsetB.length, "Active fact snapshot must carry every authored row");
  } finally {
    inspectSource.close();
  }

  const sourceUserHash = await sha256File(handle.userPath);
  const sourceLegacyHash = await sha256File(handle.legacy.identity.path);
  const originalBackupHash = await sha256File(originalBackup);

  // 3. Destination-only backup of the populated-facts store.
  const factsBackup = join(root, "facts-backup");
  const factsManifest = await createProductionCompositionBackup({ ...handle, destinationDirectory: factsBackup });
  const factsBackupPin = await sha256File(join(factsBackup, "backup.json"));
  const factsBackupUserHash = await sha256File(join(factsBackup, "user.sqlite"));
  // Sanity: the manifest itself must carry the populated facts rows without
  // reopening the immutable backup user.sqlite for diagnostics.
  assert(factsManifest.user.rows.some(row => row.table === "commander_facts"));
  assert(!factsManifest.user.rows.some(row => row.table === "named_collections"));
  for (const digest of [factsDigest, factSnapshotsDigest, profilesDigest, profileHeadsDigest, sourceSnapshotsDigest, lotsDigest]) {
    assert.deepEqual(factsManifest.user.rows.find(row => row.table === digest.table), digest);
  }
  assert.equal(factsManifest.user.sequencesSha256, sourceSequencesSha256);

  // 4. Refusals: hash pins, overlap, and existing destination.
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: factsBackup,
      destinationDirectory: join(root, "invalid-pin"),
      namedCollectionsUpgrade: { backupManifestSha256: "bad" },
    }),
    /hash required/u,
  );
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: factsBackup,
      destinationDirectory: join(root, "wrong-pin"),
      namedCollectionsUpgrade: { backupManifestSha256: "0".repeat(64) },
    }),
    /hash changed/u,
  );
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...handle,
      backupDirectory: factsBackup,
      destinationDirectory: destination,
      namedCollectionsUpgrade: { backupManifestSha256: factsBackupPin },
    }),
    /overwrite refused/u,
  );

  // 5. Fault-injected named upgrades of the populated-facts backup roll back.
  for (const point of [
    "after-user-copy",
    "after-component-copy",
    "after-named-collections-ddl",
    "after-named-collections-backfill",
    "before-publication",
  ] as const) {
    const failed = join(root, `fault-${point}`);
    await assert.rejects(
      restoreProductionCompositionBackup({
        ...handle,
        backupDirectory: factsBackup,
        destinationDirectory: failed,
        namedCollectionsUpgrade: { backupManifestSha256: factsBackupPin },
        fault(actual) {
          if (actual === point) throw new Error("authored interruption");
        },
      }),
      /authored interruption/u,
    );
    await assert.rejects(readFile(join(failed, "restoration.json")), /ENOENT/u);
    if (point === "after-named-collections-ddl" || point === "after-named-collections-backfill") {
      const rolled = new Database(join(failed, "user.sqlite"), { fileMustExist: true });
      try {
        assert.equal(catalogSchemaSha256(rolled), handle.controls.schemaSha256);
        for (const row of factsManifest.user.rows) assert.deepEqual(catalogTableDigest(rolled, row.table), row);
        assert.equal(catalogSequencesSha256(rolled), sourceSequencesSha256);
        assert.equal(
          readProductionActivationSnapshot(rolled).reference.referenceEpoch,
          factsManifest.user.snapshot.reference.referenceEpoch,
        );
      } finally {
        rolled.close();
      }
    }
    // Partial destinations cannot be silently overwritten.
    await assert.rejects(
      restoreProductionCompositionBackup({
        ...handle,
        backupDirectory: factsBackup,
        destinationDirectory: failed,
        namedCollectionsUpgrade: { backupManifestSha256: factsBackupPin },
      }),
      /overwrite refused/u,
    );
  }

  // 6. Successful population-preserving named upgrade.
  const namedUpgrade = join(root, "named-upgrade");
  await restoreProductionCompositionBackup({
    ...handle,
    backupDirectory: factsBackup,
    destinationDirectory: namedUpgrade,
    namedCollectionsUpgrade: { backupManifestSha256: factsBackupPin, migratedAt },
  });
  const namedCheckpointPath = join(namedUpgrade, "restoration.json");
  const namedCheckpointPin = await sha256File(namedCheckpointPath);
  const namedPublished = JSON.parse(await readFile(namedCheckpointPath, "utf8")) as {
    controlFormat: string;
    selectable: boolean;
    controls: typeof handle.controls;
    snapshot: { head: unknown; reference: { referenceEpoch: string } };
    upgrade: {
      format: string;
      backupManifestSha256: string;
      previousControls: unknown;
      previousSnapshot: { head: unknown; reference: { referenceEpoch: string } };
      backfill: {
        identities: { id: string; sourceNamespace: string }[];
        mainSourceInserted: boolean;
        expectedEpochAdvance: string;
      };
    };
  };
  assert.equal(namedPublished.controlFormat, "composition-facts-named-collections-v1");
  assert.equal(namedPublished.selectable, false);
  assert.equal(namedPublished.upgrade.format, "mtg-tool-named-collections-upgrade-v1");
  assert.equal(namedPublished.upgrade.backupManifestSha256, factsBackupPin);
  assert.deepEqual(namedPublished.upgrade.previousControls, handle.controls);
  assert.deepEqual(namedPublished.controls, { ...handle.controls, schemaSha256: namedPublished.controls.schemaSha256 });
  assert.deepEqual(namedPublished.upgrade.previousSnapshot, factsManifest.user.snapshot);
  assert.deepEqual(namedPublished.snapshot.head, factsManifest.user.snapshot.head);
  assert.notEqual(
    namedPublished.snapshot.reference.referenceEpoch,
    factsManifest.user.snapshot.reference.referenceEpoch,
  );
  assert.equal(
    namedPublished.snapshot.reference.referenceEpoch,
    String(
      BigInt(factsManifest.user.snapshot.reference.referenceEpoch) +
        BigInt(namedPublished.upgrade.backfill.expectedEpochAdvance),
    ),
  );
  assert.equal(namedPublished.upgrade.backfill.mainSourceInserted, true);
  assert.equal(
    namedPublished.upgrade.backfill.expectedEpochAdvance,
    String(namedPublished.upgrade.backfill.identities.length + 1),
  );

  // 6b. Direct user-file inspection (the live destination - not an immutable backup).
  const namedHandle = await readProductionApplicationHandle(namedCheckpointPath, namedCheckpointPin);
  const inspect = new Database(namedHandle.userPath, { fileMustExist: true });
  let upgradedFactsDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedFactSnapshotsDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedProfilesDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedProfileHeadsDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedSourceSnapshotsDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedLotsDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedDecksDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedDeckEntriesDigest: ReturnType<typeof catalogTableDigest>;
  let upgradedDeckHeadsDigest: ReturnType<typeof catalogTableDigest>;
  try {
    assert.notEqual(catalogSchemaSha256(inspect), handle.controls.schemaSha256);
    for (const row of factsManifest.user.rows) {
      if (row.table === "catalog_reference_control") continue;
      if (row.table === "collection_sources") continue;
      assert.deepEqual(catalogTableDigest(inspect, row.table), row, `Named upgrade changed ${row.table}`);
    }

    // collection_sources must be exactly the old rows plus an empty primary.
    assert.deepEqual(
      inspect
        .prepare("SELECT * FROM collection_sources WHERE namespace!='primary-collection' ORDER BY namespace")
        .all(),
      originalSourceRows,
    );
    assert.deepEqual(inspect.prepare("SELECT * FROM collection_sources WHERE namespace='primary-collection'").get(), {
      namespace: "primary-collection", source_kind: "import", created_at: migratedAt, updated_at: migratedAt,
    });
    assert.equal(
      inspect.prepare("SELECT count(*) FROM collection_source_heads WHERE source_namespace='primary-collection'").pluck().get(),
      0,
      "Added primary-collection must have no head",
    );

    // catalog_reference_control advanced by exactly the reported epoch and kept the healthy gate.
    const referenceAfter = readCatalogReferenceToken(inspect);
    assert.equal(referenceAfter.gateState, "healthy");
    assert.equal(referenceAfter.referenceEpoch, namedPublished.snapshot.reference.referenceEpoch);
    assert.deepEqual(referenceAfter, { ...sourceReferenceToken, referenceEpoch: namedPublished.snapshot.reference.referenceEpoch });

    // Activation head and sequences unchanged.
    assert.deepEqual(readProductionActivationSnapshot(inspect).head, factsManifest.user.snapshot.head);
    assert.equal(catalogSequencesSha256(inspect), sourceSequencesSha256);

    validateNamedCollectionRows(inspect);

    // Nonzero, exact digests for the preserved tables.
    upgradedFactsDigest = catalogTableDigest(inspect, "commander_facts");
    upgradedFactSnapshotsDigest = catalogTableDigest(inspect, "commander_fact_snapshots");
    upgradedProfilesDigest = catalogTableDigest(inspect, "commander_rules_profiles");
    upgradedProfileHeadsDigest = catalogTableDigest(inspect, "commander_rules_profile_heads");
    upgradedSourceSnapshotsDigest = catalogTableDigest(inspect, "catalog_sources");
    upgradedLotsDigest = catalogTableDigest(inspect, "inventory_lots");
    upgradedDecksDigest = catalogTableDigest(inspect, "decks");
    upgradedDeckEntriesDigest = catalogTableDigest(inspect, "deck_entries");
    upgradedDeckHeadsDigest = catalogTableDigest(inspect, "deck_heads");
    assert(upgradedFactsDigest.rows > 0);
    assert(upgradedFactSnapshotsDigest.rows >= 2);
    assert(upgradedProfilesDigest.rows > 0);
    assert(upgradedProfileHeadsDigest.rows > 0);
    assert.deepEqual(upgradedFactsDigest, factsDigest);
    assert.deepEqual(upgradedFactSnapshotsDigest, factSnapshotsDigest);
    assert.deepEqual(upgradedProfilesDigest, profilesDigest);
    assert.deepEqual(upgradedProfileHeadsDigest, profileHeadsDigest);
    assert.deepEqual(upgradedSourceSnapshotsDigest, sourceSnapshotsDigest);
    assert.deepEqual(upgradedLotsDigest, lotsDigest);
    assert.deepEqual(upgradedDecksDigest, decksDigest);
    assert.deepEqual(upgradedDeckEntriesDigest, deckEntriesDigest);
    assert.deepEqual(upgradedDeckHeadsDigest, deckHeadsDigest);
  } finally {
    inspect.close();
  }

  // 6c. Reader + guarded stores view.
  let identitiesBeforeRecovery: ReturnType<typeof listNamedCollectionIdentities>;
  let lotsBeforeRecovery: unknown[];
  let deckHeadsBeforeRecovery: unknown[];
  let deckVersionsBeforeRecovery: unknown[];
  let factsProjectionBeforeRecovery: ReturnType<typeof readIndependentCommanderFacts>;
  {
    const stores = await openProductionApplicationStores(namedHandle);
    try {
      const lease = await stores.reader.acquire();
      try {
        const sqlite = lease.connection.sqlite;
        identitiesBeforeRecovery = listNamedCollectionIdentities(sqlite);
        assert(identitiesBeforeRecovery.length >= 2);
        assert.deepEqual(
          identitiesBeforeRecovery.map(value => value.sourceNamespace).sort(),
          ["fixture", "primary-collection"],
        );
        lotsBeforeRecovery = sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all();
        deckHeadsBeforeRecovery = sqlite.prepare("SELECT * FROM deck_heads ORDER BY deck_id").all();
        deckVersionsBeforeRecovery = sqlite.prepare("SELECT * FROM deck_versions ORDER BY id").all();

        // Guarded facts projection matches the pinned second snapshot.
        const status = commanderFactsStatus(lease.connection);
        assert.equal(status.supported, true);
        assert.equal(status.active!.snapshotId, factSnapshotIdB);
        factsProjectionBeforeRecovery = readIndependentCommanderFacts(lease.connection, currentOracleIds);
        assert.equal(factsProjectionBeforeRecovery.state, "available");
        assert.deepEqual(factsProjectionBeforeRecovery, sourceActiveProjection);
        assert.deepEqual(readIndependentCommanderFacts(lease.connection, historicalOracleIds, factSnapshotIdA), sourceHistoricalProjection);

        // Source statuses: prior snapshot superseded, current active.
        const sourceStatuses = sqlite
          .prepare("SELECT id, status FROM commander_fact_snapshots WHERE id IN (?,?) ORDER BY id")
          .all(factSnapshotIdA, factSnapshotIdB) as { id: string; status: string }[];
        assert.deepEqual(
          sourceStatuses.map(row => row.status).sort(),
          ["active", "superseded"],
        );

        // Fixture holdings untouched.
        assert.equal(getCurrentCollectionLots(lease.connection, "fixture")[0]!.quantity, 3);
        assert.equal(getCollectionHeadStatus(lease.connection, "piece-of-missing").activeSnapshotId, null);
      } finally {
        lease.release();
      }
    } finally {
      stores.close();
    }
  }

  // 7. Compose the upgraded store's own destination-only backup for recovery.
  const upgradedBackup = join(root, "upgraded-backup");
  const upgradedManifest = await createProductionCompositionBackup({ ...namedHandle, destinationDirectory: upgradedBackup });
  const upgradedBackupPin = await sha256File(join(upgradedBackup, "backup.json"));
  assert(upgradedManifest.user.rows.some(row => row.table === "named_collections"));
  assert(upgradedManifest.user.rows.some(row => row.table === "commander_facts"));

  // Repeat named upgrade is refused even against the already-upgraded backup.
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...namedHandle,
      backupDirectory: upgradedBackup,
      destinationDirectory: join(root, "repeat-upgrade"),
      namedCollectionsUpgrade: { backupManifestSha256: upgradedBackupPin },
    }),
    /already installed/u,
  );

  // 8. Archive the checkpoint, then make both the original source tree and the
  //    named destination tree unavailable under the synthetic root.
  const records = join(root, "records");
  await mkdir(records);
  const archivedNamedCheckpoint = join(records, "restoration.json");
  await copyFile(namedCheckpointPath, archivedNamedCheckpoint);
  const recoveryAuthority = await readProductionApplicationHandle(archivedNamedCheckpoint, namedCheckpointPin, {
    requireUserFile: false,
  });
  const resolvedFixtureRoot = await realpath(root);
  for (const [source, target] of [
    [destination, join(root, "unavailable-original-store")],
    [namedUpgrade, join(root, "unavailable-named-store")],
  ] as const) {
    const resolvedSource = await realpath(source), resolvedTarget = resolve(target);
    assert.equal(dirname(resolvedSource).toLowerCase(), resolvedFixtureRoot.toLowerCase());
    assert.equal(dirname(resolvedTarget).toLowerCase(), resolvedFixtureRoot.toLowerCase());
    assert.equal((await realpath(dirname(resolvedTarget))).toLowerCase(), resolvedFixtureRoot.toLowerCase());
    await assert.rejects(realpath(resolvedTarget), /ENOENT/u);
    await rename(resolvedSource, resolvedTarget);
  }

  // 9. Independent recovery through guarded production stores.
  const recovery = join(root, "recovery");
  const restoration = await restoreProductionCompositionBackup({
    ...recoveryAuthority,
    backupDirectory: upgradedBackup,
    destinationDirectory: recovery,
  });
  assert.equal(restoration.controlFormat, "composition-facts-named-collections-v1");
  assert.deepEqual(restoration.snapshot, upgradedManifest.user.snapshot);
  const recoveredCheckpointPath = join(recovery, "restoration.json");
  const recoveredHandle = await readProductionApplicationHandle(
    recoveredCheckpointPath,
    await sha256File(recoveredCheckpointPath),
  );
  assert.equal(await sha256File(recoveredHandle.legacy.identity.path), sourceLegacyHash);

  // Every upgraded manifest row, sequence digest, activation snapshot, and
  // component registration hash must be reproduced exactly.
  const recoveredDb = new Database(recoveredHandle.userPath, { fileMustExist: true });
  try {
    for (const row of upgradedManifest.user.rows) {
      assert.deepEqual(catalogTableDigest(recoveredDb, row.table), row, `Recovered ${row.table} changed`);
    }
    assert.equal(catalogSequencesSha256(recoveredDb), upgradedManifest.user.sequencesSha256);
    assert.deepEqual(readProductionActivationSnapshot(recoveredDb), upgradedManifest.user.snapshot);
    const recoveredRegs = recoveredDb
      .prepare("SELECT * FROM catalog_store_components ORDER BY generation_id")
      .all();
    assert.deepEqual(recoveredRegs, upgradedManifest.user.registrations);
    validateNamedCollectionRows(recoveredDb);
  } finally {
    recoveredDb.close();
  }

  const recoveredStores = await openProductionApplicationStores(recoveredHandle);
  try {
    const lease = await recoveredStores.reader.acquire();
    try {
      const sqlite = lease.connection.sqlite;
      // Named identities, physical fields, and history exact under independent recovery.
      const recoveredIdentities = listNamedCollectionIdentities(sqlite);
      assert.deepEqual(recoveredIdentities, identitiesBeforeRecovery);
      assert.deepEqual(sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(), lotsBeforeRecovery);
      assert.deepEqual(sqlite.prepare("SELECT * FROM deck_heads ORDER BY deck_id").all(), deckHeadsBeforeRecovery);
      assert.deepEqual(sqlite.prepare("SELECT * FROM deck_versions ORDER BY id").all(), deckVersionsBeforeRecovery);

      // Guarded facts projection reproduced exactly.
      const status = commanderFactsStatus(lease.connection);
      assert.equal(status.supported, true);
      assert.equal(status.active!.snapshotId, factSnapshotIdB);
      const recoveredProjection = readIndependentCommanderFacts(lease.connection, currentOracleIds);
      assert.deepEqual(recoveredProjection, factsProjectionBeforeRecovery);
      assert.deepEqual(readIndependentCommanderFacts(lease.connection, historicalOracleIds, factSnapshotIdA), sourceHistoricalProjection);

      assert.equal(getCurrentCollectionLots(lease.connection, "fixture")[0]!.quantity, 3);
      // A recovered store does not silently configure provider writes.
      assert.equal((await recoveredStores.maintenance.rulesStatus!()).supported, false);
    } finally {
      lease.release();
    }
  } finally {
    recoveredStores.close();
  }

  // 10. Original inputs unchanged: live source, registered legacy component,
  //     verified original backup, and the populated-facts backup manifest/user.
  assert.equal(await sha256File(join(root, "unavailable-original-store", "user.sqlite")), sourceUserHash);
  assert.equal(await sha256File(join(root, "unavailable-original-store", relative(destination, handle.legacy.identity.path))), sourceLegacyHash);
  assert.equal(await sha256File(originalBackup), originalBackupHash);
  assert.equal(await sha256File(join(factsBackup, "backup.json")), factsBackupPin);
  assert.equal(await sha256File(join(factsBackup, "user.sqlite")), factsBackupUserHash);

  console.log(JSON.stringify({
    privateInputUsed: false,
    selectable: false,
    workerRefresh: true,
    populatedFactsPreserved: true,
    distinctRefreshSnapshots: true,
    secondRefreshReused: true,
    namedUpgradeOnPopulatedFacts: true,
    allOldTablesAccounted: true,
    factsDigestsNonzero: true,
    profilePinsPreserved: true,
    physicalLotsAndDeckHistoryPreserved: true,
    namedIdentitiesPreserved: true,
    activeAndHistoricalFactsProjectionPreserved: true,
    independentUpgradedRecovery: true,
    rollbackAndRefusals: true,
    originalFilesUnchanged: true,
  }));
} catch (error) {
  await writeFile(join(parent, `${root.split(/[\\/]/u).at(-1)}-failure.json`), JSON.stringify({
    privateInputUsed: false, error: error instanceof Error ? error.stack : String(error), fixtureCleanupPending: true,
  }), { flag: "wx" });
  throw error;
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
  assert.equal(dirname(await realpath(root)).toLowerCase(), (await realpath(parent)).toLowerCase());
  async function unseal(path: string): Promise<void> {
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
