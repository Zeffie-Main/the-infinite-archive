import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, rename, copyFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { canonicalNamedCollectionNameKey } from "@mtg-tool/shared";
import { openDatabase } from "../src/database.js";
import { prepareCollectionUserWrite } from "../src/catalog-user-writes.js";
import { createVerifiedBackup, sha256File } from "../src/backup.js";
import { catalogSchemaSha256, validateCatalogReferenceControl, changeCatalogWriterGate, readCatalogReferenceToken } from "../src/catalog-reference-control.js";
import { catalogTableDigest } from "../src/catalog-legacy-component.js";
import { readProductionActivationSnapshot, productionCompositionExtensionFor } from "../src/catalog-production-activation.js";
import { createMigrationFixture } from "./catalog-migration-fixture.js";
import { convertVerifiedCatalogBackup } from "./catalog-production-conversion.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  readProductionApplicationHandle,
  activateInitialProductionComposition,
  openProductionApplicationStores,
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
  createNamedImportedCollection,
  listNamedCollectionIdentities,
  validateNamedCollectionRows,
} from "../src/named-collection-schema.js";
import {
  getCollectionHeadStatus,
  getCurrentCollectionLots,
} from "../src/collection-store.js";

// Authored child for process-exit rollback: never selects inputs the parent did not hand it.
if (process.argv[2] === "--exit-upgrade") {
  const [checkpoint, pin, backup, backupPin, destination] = process.argv.slice(3);
  assert(checkpoint && pin && backup && backupPin && destination && process.argv.length === 8);
  const fixtureParent = fileURLToPath(new URL("../../../.local/named-collections-upgrade/", import.meta.url));
  assert(
    /^fixture-[^\\/]+[\\/]process-exit$/u.test(relative(fixtureParent, destination)),
    "Child exit restricted to authored fixture destination",
  );
  const handle = await readProductionApplicationHandle(checkpoint, pin, { requireUserFile: false });
  await restoreProductionCompositionBackup({
    ...handle,
    backupDirectory: backup,
    destinationDirectory: destination,
    namedCollectionsUpgrade: { backupManifestSha256: backupPin },
    fault(point) {
      if (point === "after-named-collections-ddl") process.exit(91);
    },
  });
  throw new Error("Expected authored child exit");
}

assert.equal(process.argv.length, 2, "Offline authored fixtures only");
const parent = fileURLToPath(new URL("../../../.local/named-collections-upgrade/", import.meta.url));
await mkdir(parent, { recursive: true });
const root = await mkdtemp(join(parent, "fixture-"));
try {
  // 1. Fixture -> verified backup -> destination conversion -> production bootstrap.
  const original = openDatabase(await createMigrationFixture(root, true));
  const originalSourceRows = original.sqlite.prepare("SELECT * FROM collection_sources ORDER BY namespace").all();
  const originalBackup = join(root, "original.sqlite");
  try { await createVerifiedBackup(original, originalBackup); } finally { original.close(); }
  const converted = join(root, "converted");
  const destination = join(root, "store");
  await convertVerifiedCatalogBackup({ verifiedBackupPath: originalBackup, destinationDirectory: converted });
  const initial = await initializeProductionCatalogStore({
    conversionDirectory: converted,
    destinationDirectory: destination,
    composition: true,
    evidenceLayout: "legacy",
  });
  assert.equal(initial.controlFormat, "composition-v1");
  const checkpoint = join(destination, "initialization.json");
  const checkpointPin = await sha256File(checkpoint);
  const oldHandle = await readProductionApplicationHandle(checkpoint, checkpointPin);
  await activateInitialProductionComposition(oldHandle);
  const oldBackup = join(root, "old-backup");
  const oldManifest = await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: oldBackup });
  const oldBackupPin = await sha256File(join(oldBackup, "backup.json"));
  const sourceHash = await sha256File(oldHandle.userPath);
  const legacyHash = await sha256File(oldHandle.legacy.identity.path);
  const backupUserHash = await sha256File(join(oldBackup, "user.sqlite"));
  const upgradeOptions = {
    ...oldHandle,
    backupDirectory: oldBackup,
    namedCollectionsUpgrade: { backupManifestSha256: oldBackupPin },
  };

  // 2. Refusals: malformed pin, wrong pin, overlap, overwrite, abort.
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...upgradeOptions,
      destinationDirectory: join(root, "invalid-pin"),
      namedCollectionsUpgrade: { backupManifestSha256: "bad" },
    }),
    /hash required/u,
  );
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...upgradeOptions,
      destinationDirectory: join(root, "wrong-pin"),
      namedCollectionsUpgrade: { backupManifestSha256: "0".repeat(64) },
    }),
    /hash changed/u,
  );
  await assert.rejects(
    restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: oldBackup }),
    /overlap|separate/u,
  );
  await assert.rejects(
    restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: destination }),
    /overwrite refused/u,
  );
  const cancelled = new AbortController();
  cancelled.abort();
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...upgradeOptions,
      destinationDirectory: join(root, "cancel-before-copy"),
      signal: cancelled.signal,
    }),
    /abort/u,
  );

  // 3. Faulted restores: no restoration.json, original schema/hashes/epoch rolled back.
  for (const point of [
    "after-user-copy",
    "after-component-copy",
    "after-named-collections-ddl",
    "after-named-collections-backfill",
    "before-publication",
  ] as const) {
    const failed = join(root, point);
    await assert.rejects(
      restoreProductionCompositionBackup({
        ...upgradeOptions,
        destinationDirectory: failed,
        fault(actual) {
          if (actual === point) throw new Error("authored interruption");
        },
      }),
      /authored interruption/u,
    );
    await assert.rejects(readFile(join(failed, "restoration.json")), /ENOENT/u);
    if (point === "after-named-collections-ddl" || point === "after-named-collections-backfill") {
      const rolled = new Database(join(failed, "user.sqlite"));
      try {
        assert.equal(catalogSchemaSha256(rolled), oldHandle.controls.schemaSha256);
        for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(rolled, row.table), row);
        assert.equal(
          readProductionActivationSnapshot(rolled).reference.referenceEpoch,
          oldManifest.user.snapshot.reference.referenceEpoch,
        );
      } finally { rolled.close(); }
    }
    await assert.rejects(
      restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: failed }),
      /overwrite refused/u,
    );
  }

  // 3b. Abort between DDL and backfill rolls back too.
  const abortController = new AbortController();
  const abortDestination = join(root, "cancel-ddl");
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...upgradeOptions,
      destinationDirectory: abortDestination,
      signal: abortController.signal,
      fault(point) {
        if (point === "after-named-collections-ddl") abortController.abort();
      },
    }),
    /abort/u,
  );
  const abortRolled = new Database(join(abortDestination, "user.sqlite"));
  try {
    assert.equal(catalogSchemaSha256(abortRolled), oldHandle.controls.schemaSha256);
    for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(abortRolled, row.table), row);
  } finally { abortRolled.close(); }

  // 4. Process-exit rollback at named DDL.
  const exitDestination = join(root, "process-exit");
  const exited = spawnSync(
    process.execPath,
    [
      "--import", "tsx", fileURLToPath(import.meta.url),
      "--exit-upgrade", checkpoint, checkpointPin, oldBackup, oldBackupPin, exitDestination,
    ],
    { env: { ...process.env, SQLITE_USE_URI: "1" }, encoding: "utf8", windowsHide: true, timeout: 30_000 },
  );
  assert.equal(exited.status, 91, exited.stderr || exited.stdout);
  await assert.rejects(readFile(join(exitDestination, "restoration.json")), /ENOENT/u);
  const exitRolled = new Database(join(exitDestination, "user.sqlite"));
  try {
    assert.equal(catalogSchemaSha256(exitRolled), oldHandle.controls.schemaSha256);
    for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(exitRolled, row.table), row);
    assert.equal(exitRolled.pragma("integrity_check", { simple: true }), "ok");
  } finally { exitRolled.close(); }

  // 5. Successful base composition -> named collections.
  const namedUpgrade = join(root, "named-upgrade");
  await restoreProductionCompositionBackup({ ...upgradeOptions, destinationDirectory: namedUpgrade });
  const namedCheckpointPath = join(namedUpgrade, "restoration.json");
  const namedCheckpointPin = await sha256File(namedCheckpointPath);
  const namedPublished = JSON.parse(await readFile(namedCheckpointPath, "utf8")) as {
    controlFormat: string;
    selectable: boolean;
    controls: unknown;
    snapshot: { head: unknown; reference: { referenceEpoch: string } };
    upgrade: {
      format: string;
      backupManifestSha256: string;
      previousControls: unknown;
      previousSnapshot: { head: unknown; reference: { referenceEpoch: string } };
      backfill: { identities: { id: string; sourceNamespace: string }[]; mainSourceInserted: boolean; expectedEpochAdvance: string };
    };
  };
  assert.equal(namedPublished.controlFormat, "composition-named-collections-v1");
  assert.equal(namedPublished.selectable, false);
  assert.equal(namedPublished.upgrade.format, "mtg-tool-named-collections-upgrade-v1");
  assert.equal(namedPublished.upgrade.backupManifestSha256, oldBackupPin);
  assert.deepEqual(namedPublished.upgrade.previousControls, oldHandle.controls);
  assert.deepEqual(namedPublished.upgrade.previousSnapshot, oldManifest.user.snapshot);
  assert.deepEqual(namedPublished.snapshot.head, oldManifest.user.snapshot.head);
  assert.notEqual(
    namedPublished.snapshot.reference.referenceEpoch,
    oldManifest.user.snapshot.reference.referenceEpoch,
  );
  assert.equal(
    namedPublished.snapshot.reference.referenceEpoch,
    String(BigInt(oldManifest.user.snapshot.reference.referenceEpoch) + BigInt(namedPublished.upgrade.backfill.expectedEpochAdvance)),
  );
  assert.equal(namedPublished.upgrade.backfill.mainSourceInserted, true);
  assert.equal(
    namedPublished.upgrade.backfill.expectedEpochAdvance,
    String(namedPublished.upgrade.backfill.identities.length + 1),
  );

  const namedHandle = await readProductionApplicationHandle(namedCheckpointPath, namedCheckpointPin);

  // 5b. Old rows preserved (catalog_reference_control and collection_sources excepted).
  const inspect = new Database(namedHandle.userPath, { fileMustExist: true });
  try {
    assert.notEqual(catalogSchemaSha256(inspect), oldHandle.controls.schemaSha256);
    for (const row of oldManifest.user.rows) {
      if (row.table === "catalog_reference_control") continue;
      if (row.table === "collection_sources") continue;
      assert.deepEqual(catalogTableDigest(inspect, row.table), row, `Named upgrade changed ${row.table}`);
    }
    assert(inspect.prepare("SELECT 1 FROM collection_sources WHERE namespace='primary-collection'").get());
    // The absent main is the sole permitted source-table addition, not a blanket exception.
    assert.deepEqual(
      inspect.prepare("SELECT * FROM collection_sources WHERE namespace!='primary-collection' ORDER BY namespace").all(),
      originalSourceRows,
    );
    assert.equal(inspect.prepare("SELECT source_kind FROM collection_sources WHERE namespace='primary-collection'").pluck().get(), "import");
    assert.equal(inspect.prepare("SELECT 1 FROM collection_source_heads WHERE source_namespace='primary-collection'").get(), undefined);
    assert.deepEqual(
      inspect.prepare("SELECT namespace, source_kind FROM collection_sources WHERE namespace='fixture'").get(),
      { namespace: "fixture", source_kind: "import" },
    );
    validateNamedCollectionRows(inspect);
  } finally { inspect.close(); }

  // 6. Reader + writer open; read named/source facts under lease; create a named collection via the guarded writer plan.
  const stores = await openProductionApplicationStores(namedHandle);
  try {
    let lotDigestBefore: ReturnType<typeof catalogTableDigest>;
    let epochBefore: string;
    {
      const lease = await stores.reader.acquire();
      try {
        const sqlite = lease.connection.sqlite;
        const snap = readProductionActivationSnapshot(sqlite);
        epochBefore = snap.reference.referenceEpoch;
        lotDigestBefore = catalogTableDigest(sqlite, "inventory_lots");
        const identities = listNamedCollectionIdentities(sqlite);
        assert.equal(identities.length, 2);
        assert.deepEqual(
          identities.map((value) => value.sourceNamespace).sort(),
          ["fixture", "primary-collection"],
        );
        const fixtureHead = getCollectionHeadStatus(lease.connection, "fixture");
        assert.equal(fixtureHead.activeSnapshotId, "new-collection");
        assert.equal(getCollectionHeadStatus(lease.connection, "primary-collection").activeSnapshotId, null);
        const lots = getCurrentCollectionLots(lease.connection, "fixture");
        assert.equal(lots.length, 1);
        assert.equal(lots[0]!.lotId, "new-lot");
        assert.equal(lots[0]!.quantity, 3);
      } finally { lease.release(); }
    }

    const newId = randomUUID();
    const newNamespace = `collection-${randomUUID()}`;
    const newDisplayName = "Rehearsal collection";
    const newNameKey = canonicalNamedCollectionNameKey(newDisplayName);
    const timestamp = "2026-10-10T00:00:00.000Z";
    let created: { id: string; sourceNamespace: string; displayName: string; nameKey: string; createdAt: string; updatedAt: string };
    {
      const writeLease = await stores.reader.acquire();
      try {
        created = (await stores.writer.apply(writeLease, {
          registry: { oracles: [], printings: [], finishes: [], images: [] },
          apply(user) {
            return createNamedImportedCollection(user.sqlite, {
              id: newId,
              sourceNamespace: newNamespace,
              displayName: newDisplayName,
              nameKey: newNameKey,
              createdAt: timestamp,
              updatedAt: timestamp,
            });
          },
        })) as typeof created;
      } finally { writeLease.release(); }
    }
    assert.equal(created.id, newId);
    assert.equal(created.sourceNamespace, newNamespace);

    // Reader renewal: source INSERT and metadata INSERT each advance the epoch once,
    // and no inventory_lots mutation.
    const renewed = await stores.reader.acquire();
    try {
      const sqlite = renewed.connection.sqlite;
      const snap = readProductionActivationSnapshot(sqlite);
      assert.equal(snap.reference.referenceEpoch, String(BigInt(epochBefore) + 2n));
      assert.deepEqual(catalogTableDigest(sqlite, "inventory_lots"), lotDigestBefore);
      const identities = listNamedCollectionIdentities(sqlite);
      const row = identities.find((value) => value.id === newId);
      assert(row, "Renewed reader cannot observe the newly created named collection");
      assert.equal(row.displayName, newDisplayName);
      assert.equal(row.nameKey, newNameKey);
      assert.equal(row.sourceNamespace, newNamespace);
      assert.equal(row.createdAt, timestamp);
      assert.equal(row.updatedAt, timestamp);
    } finally { renewed.release(); }

    // An issued healthy lease cannot authorize a writer after a gate change.
    const gatedLease = await stores.reader.acquire();
    const gateOwner = new Database(namedHandle.userPath, { fileMustExist: true });
    const rejectedId = randomUUID(), rejectedNamespace = `collection-${randomUUID()}`;
    try {
      validateCatalogReferenceControl(gateOwner, namedHandle.controls, productionCompositionExtensionFor(gateOwner));
      // Stored metadata is validated exactly, rather than silently normalized on read.
      const malformedRows = [
        { id: newId.toUpperCase(), source: `collection-${randomUUID()}`, name: "Uppercase ID", key: "uppercase id", time: timestamp },
        { id: "123e4567-e89b-f2d3-a456-426655440000", source: `collection-${randomUUID()}`, name: "Invalid UUID", key: "invalid uuid", time: timestamp },
        { id: randomUUID(), source: `collection-${randomUUID()}`, name: "Cafe\u0301", key: "café", time: timestamp },
        { id: randomUUID(), source: ` collection-${randomUUID()}`, name: "Bad source", key: "bad source", time: timestamp },
        { id: randomUUID(), source: `collection-${randomUUID()}`, name: "Bad key", key: "different", time: timestamp },
        { id: randomUUID(), source: `collection-${randomUUID()}`, name: "Bad timestamp", key: "bad timestamp", time: "not-a-date" },
      ];
      const metadataBefore = catalogTableDigest(gateOwner, "named_collections");
      const sourceBefore = catalogTableDigest(gateOwner, "collection_sources");
      const tokenBefore = readCatalogReferenceToken(gateOwner);
      for (const row of malformedRows) {
        assert.throws(() => gateOwner.transaction(() => {
          gateOwner.prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,'import',?,?)").run(row.source, timestamp, timestamp);
          gateOwner.prepare("INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,?)").run(row.id, row.source, row.name, row.key, row.time, row.time);
          validateNamedCollectionRows(gateOwner);
        }).immediate());
        assert.deepEqual(catalogTableDigest(gateOwner, "named_collections"), metadataBefore);
        assert.deepEqual(catalogTableDigest(gateOwner, "collection_sources"), sourceBefore);
        assert.deepEqual(readCatalogReferenceToken(gateOwner), tokenBefore);
      }
      gateOwner.transaction(() => changeCatalogWriterGate(gateOwner, readCatalogReferenceToken(gateOwner), "blocked")).immediate();
      assert.throws(() => gateOwner.prepare("UPDATE named_collections SET display_name='Rejected',name_key='rejected' WHERE id=?").run(newId), /gated/u);
      await assert.rejects(stores.writer.apply(gatedLease, {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply(user) {
          return createNamedImportedCollection(user.sqlite, {
            id: rejectedId, sourceNamespace: rejectedNamespace, displayName: "Rejected collection",
            nameKey: canonicalNamedCollectionNameKey("Rejected collection"), createdAt: timestamp, updatedAt: timestamp,
          });
        },
      }));
      assert.equal(gateOwner.prepare("SELECT 1 FROM named_collections WHERE id=?").get(rejectedId), undefined);
      assert.equal(gateOwner.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(rejectedNamespace), undefined);
      assert.deepEqual(catalogTableDigest(gateOwner, "inventory_lots"), lotDigestBefore);
    } finally {
      gatedLease.release();
      gateOwner.transaction(() => changeCatalogWriterGate(gateOwner, readCatalogReferenceToken(gateOwner), "healthy")).immediate();
      gateOwner.close();
    }

    // The current core writer supports distinct physical imports into two named destinations.
    const secondId = randomUUID(), secondNamespace = `collection-${randomUUID()}`;
    const secondLease = await stores.reader.acquire();
    try {
      await stores.writer.apply(secondLease, {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply(user) {
          return createNamedImportedCollection(user.sqlite, {
            id: secondId, sourceNamespace: secondNamespace, displayName: "Rehearsal B",
            nameKey: canonicalNamedCollectionNameKey("Rehearsal B"), createdAt: timestamp, updatedAt: timestamp,
          });
        },
      });
    } finally { secondLease.release(); }
    const initialLease = await stores.reader.acquire();
    let printingId: string;
    try {
      const fixturePrinting = getCurrentCollectionLots(initialLease.connection, "fixture")[0]!.printingId;
      assert(fixturePrinting);
      printingId = fixturePrinting;
    }
    finally { initialLease.release(); }
    async function importDestination(namespace: string, quantity: number): Promise<void> {
      const lease = await stores.reader.acquire();
      try {
        const head = getCollectionHeadStatus(lease.connection, namespace).activeSnapshotId;
        const plan = prepareCollectionUserWrite(lease.connection, `scryfall_id,quantity,finish\n${printingId},${quantity},foil\n`, {
          sourceNamespace: namespace, expectedActiveSnapshotId: head, format: "generic-collection-csv",
        });
        await stores.writer.apply(lease, plan);
      } finally { lease.release(); }
    }
    await importDestination(newNamespace, 2);
    await importDestination(secondNamespace, 2);
    const bothLease = await stores.reader.acquire();
    let secondHead: ReturnType<typeof getCollectionHeadStatus>;
    let secondLots: ReturnType<typeof getCurrentCollectionLots>;
    try {
      const firstLots = getCurrentCollectionLots(bothLease.connection, newNamespace);
      secondLots = getCurrentCollectionLots(bothLease.connection, secondNamespace);
      secondHead = getCollectionHeadStatus(bothLease.connection, secondNamespace);
      assert.equal(firstLots.length, 1); assert.equal(secondLots.length, 1);
      assert.equal(firstLots[0]!.quantity, 2); assert.equal(secondLots[0]!.quantity, 2);
      assert.notEqual(firstLots[0]!.lotId, secondLots[0]!.lotId);
    } finally { bothLease.release(); }
    await importDestination(newNamespace, 5);
    const afterAdd = await stores.reader.acquire();
    let firstHeadAfterAdd: ReturnType<typeof getCollectionHeadStatus>;
    let epochAfterAdd: string;
    try {
      assert.deepEqual(getCollectionHeadStatus(afterAdd.connection, secondNamespace), secondHead);
      assert.deepEqual(getCurrentCollectionLots(afterAdd.connection, secondNamespace), secondLots);
      assert.deepEqual(
        getCurrentCollectionLots(afterAdd.connection, newNamespace).map((lot) => lot.quantity).sort(),
        [2, 5],
      );
      assert.equal(getCurrentCollectionLots(afterAdd.connection, "fixture")[0]!.quantity, 3);
      firstHeadAfterAdd = getCollectionHeadStatus(afterAdd.connection, newNamespace);
      epochAfterAdd = readCatalogReferenceToken(afterAdd.connection.sqlite).referenceEpoch;
    } finally { afterAdd.release(); }
    await importDestination(newNamespace, 5);
    const afterReapply = await stores.reader.acquire();
    try {
      assert.notDeepEqual(getCollectionHeadStatus(afterReapply.connection, newNamespace), firstHeadAfterAdd);
      assert.notEqual(readCatalogReferenceToken(afterReapply.connection.sqlite).referenceEpoch, epochAfterAdd);
      assert.deepEqual(
        getCurrentCollectionLots(afterReapply.connection, newNamespace).map((lot) => lot.quantity).sort(),
        [2, 5, 5],
      );
      assert.deepEqual(getCollectionHeadStatus(afterReapply.connection, secondNamespace), secondHead);
      assert.deepEqual(getCurrentCollectionLots(afterReapply.connection, secondNamespace), secondLots);
    } finally { afterReapply.release(); }
  } finally { stores.close(); }

  // 7. Facts-bearing composition -> named collections (applied in separate restores).
  const factsUpgrade = join(root, "facts-upgrade");
  await restoreProductionCompositionBackup({
    ...oldHandle,
    backupDirectory: oldBackup,
    destinationDirectory: factsUpgrade,
    commanderFactsUpgrade: { backupManifestSha256: oldBackupPin },
  });
  const factsCheckpointPath = join(factsUpgrade, "restoration.json");
  const factsCheckpointPin = await sha256File(factsCheckpointPath);
  const factsHandle = await readProductionApplicationHandle(factsCheckpointPath, factsCheckpointPin);
  const factsBackup = join(root, "facts-backup");
  const factsManifest = await createProductionCompositionBackup({ ...factsHandle, destinationDirectory: factsBackup });
  const factsBackupPin = await sha256File(join(factsBackup, "backup.json"));
  const factsNamedUpgrade = join(root, "facts-named-upgrade");
  await restoreProductionCompositionBackup({
    ...factsHandle,
    backupDirectory: factsBackup,
    destinationDirectory: factsNamedUpgrade,
    namedCollectionsUpgrade: { backupManifestSha256: factsBackupPin },
  });
  const factsNamedCheckpointPath = join(factsNamedUpgrade, "restoration.json");
  const factsNamedCheckpointPin = await sha256File(factsNamedCheckpointPath);
  const factsNamedPublished = JSON.parse(await readFile(factsNamedCheckpointPath, "utf8")) as {
    controlFormat: string;
    selectable: boolean;
    snapshot: { reference: { referenceEpoch: string }; head: unknown };
    upgrade: { previousControls: unknown; backfill: { expectedEpochAdvance: string } };
  };
  assert.equal(factsNamedPublished.controlFormat, "composition-facts-named-collections-v1");
  assert.equal(factsNamedPublished.selectable, false);
  assert.deepEqual(factsNamedPublished.upgrade.previousControls, factsHandle.controls);
  assert.deepEqual(factsNamedPublished.snapshot.head, factsManifest.user.snapshot.head);
  assert.equal(factsNamedPublished.snapshot.reference.referenceEpoch,
    String(BigInt(factsManifest.user.snapshot.reference.referenceEpoch) + BigInt(factsNamedPublished.upgrade.backfill.expectedEpochAdvance)));
  const factsNamedHandle = await readProductionApplicationHandle(factsNamedCheckpointPath, factsNamedCheckpointPin);
  const factsInspect = new Database(factsNamedHandle.userPath, { fileMustExist: true });
  try {
    assert.equal(factsInspect.prepare("SELECT count(*) FROM commander_facts").pluck().get(), 0);
    assert(factsInspect.prepare("SELECT 1 FROM named_collections LIMIT 1").get());
    for (const row of factsManifest.user.rows) {
      if (row.table === "catalog_reference_control") continue;
      if (row.table === "collection_sources") continue;
      assert.deepEqual(catalogTableDigest(factsInspect, row.table), row, `Facts+named upgrade changed ${row.table}`);
    }
  } finally { factsInspect.close(); }
  const factsStores = await openProductionApplicationStores(factsNamedHandle);
  try {
    const lease = await factsStores.reader.acquire();
    try {
      validateNamedCollectionRows(lease.connection.sqlite);
      assert.equal(getCurrentCollectionLots(lease.connection, "fixture")[0]!.quantity, 3);
    } finally { lease.release(); }
  } finally { factsStores.close(); }

  // 8. Repeat named upgrade refused.
  const upgradedBackup = join(root, "upgraded-backup");
  const upgradedManifest = await createProductionCompositionBackup({ ...namedHandle, destinationDirectory: upgradedBackup });
  assert(upgradedManifest.user.rows.some(row => row.table === "named_collections"), "Upgraded backup omitted named user metadata");
  const upgradedBackupPin = await sha256File(join(upgradedBackup, "backup.json"));
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...namedHandle,
      backupDirectory: upgradedBackup,
      destinationDirectory: join(root, "repeat-upgrade"),
      namedCollectionsUpgrade: { backupManifestSha256: upgradedBackupPin },
    }),
    /already installed/u,
  );

  // Independent recovery of upgraded stores, with their original user/catalog tree unavailable.
  const namedRecords = join(root, "named-recovery-records");
  await mkdir(namedRecords);
  const archivedNamedCheckpoint = join(namedRecords, "restoration.json");
  await copyFile(namedCheckpointPath, archivedNamedCheckpoint);
  const namedRecoveryAuthority = await readProductionApplicationHandle(archivedNamedCheckpoint, namedCheckpointPin, { requireUserFile: false });
  assert(!relative(root, namedUpgrade).startsWith(".."));
  await rename(namedUpgrade, join(root, "unavailable-named-store"));
  const namedRecovery = join(root, "named-recovery");
  const namedRestoration = await restoreProductionCompositionBackup({ ...namedRecoveryAuthority, backupDirectory: upgradedBackup, destinationDirectory: namedRecovery });
  assert.equal(namedRestoration.controlFormat, "composition-named-collections-v1");
  assert.deepEqual(namedRestoration.snapshot, upgradedManifest.user.snapshot);
  const recoveredNamedHandle = await readProductionApplicationHandle(join(namedRecovery, "restoration.json"), await sha256File(join(namedRecovery, "restoration.json")));
  const recoveredNamedDb = new Database(recoveredNamedHandle.userPath, { fileMustExist: true });
  try { for (const row of upgradedManifest.user.rows) assert.deepEqual(catalogTableDigest(recoveredNamedDb, row.table), row); }
  finally { recoveredNamedDb.close(); }
  const recoveredNamedStores = await openProductionApplicationStores(recoveredNamedHandle);
  try {
    const lease = await recoveredNamedStores.reader.acquire();
    try { assert.equal(listNamedCollectionIdentities(lease.connection.sqlite).length, 4); }
    finally { lease.release(); }
  } finally { recoveredNamedStores.close(); }

  const factsNamedBackup = join(root, "facts-named-backup");
  const factsNamedManifest = await createProductionCompositionBackup({ ...factsNamedHandle, destinationDirectory: factsNamedBackup });
  assert(factsNamedManifest.user.rows.some(row => row.table === "named_collections"));
  const factsNamedRecords = join(root, "facts-named-recovery-records");
  await mkdir(factsNamedRecords);
  const archivedFactsNamedCheckpoint = join(factsNamedRecords, "restoration.json");
  await copyFile(factsNamedCheckpointPath, archivedFactsNamedCheckpoint);
  const factsNamedRecoveryAuthority = await readProductionApplicationHandle(archivedFactsNamedCheckpoint, factsNamedCheckpointPin, { requireUserFile: false });
  assert(!relative(root, factsNamedUpgrade).startsWith(".."));
  await rename(factsNamedUpgrade, join(root, "unavailable-facts-named-store"));
  const factsNamedRecovery = join(root, "facts-named-recovery");
  const factsNamedRestoration = await restoreProductionCompositionBackup({ ...factsNamedRecoveryAuthority, backupDirectory: factsNamedBackup, destinationDirectory: factsNamedRecovery });
  assert.equal(factsNamedRestoration.controlFormat, "composition-facts-named-collections-v1");
  assert.deepEqual(factsNamedRestoration.snapshot, factsNamedManifest.user.snapshot);
  const recoveredFactsNamedHandle = await readProductionApplicationHandle(join(factsNamedRecovery, "restoration.json"), await sha256File(join(factsNamedRecovery, "restoration.json")));
  const recoveredFactsNamedDb = new Database(recoveredFactsNamedHandle.userPath, { fileMustExist: true });
  try { for (const row of factsNamedManifest.user.rows) assert.deepEqual(catalogTableDigest(recoveredFactsNamedDb, row.table), row); }
  finally { recoveredFactsNamedDb.close(); }
  const recoveredFactsNamedStores = await openProductionApplicationStores(recoveredFactsNamedHandle);
  try {
    const lease = await recoveredFactsNamedStores.reader.acquire();
    try { assert.equal(listNamedCollectionIdentities(lease.connection.sqlite).length, 2); }
    finally { lease.release(); }
  } finally { recoveredFactsNamedStores.close(); }

  // 9. Original inputs (user file, legacy component, old backup manifest and user copy) unchanged.
  assert.equal(await sha256File(oldHandle.userPath), sourceHash);
  assert.equal(await sha256File(oldHandle.legacy.identity.path), legacyHash);
  assert.equal(await sha256File(join(oldBackup, "user.sqlite")), backupUserHash);
  assert.equal(await sha256File(join(oldBackup, "backup.json")), oldBackupPin);

  // 10. Old backup restores under old authority even when the original store is unavailable.
  const records = join(root, "recovery-records");
  await mkdir(records, { recursive: true });
  const archivedCheckpoint = join(records, "initialization.json");
  await copyFile(checkpoint, archivedCheckpoint);
  const recoveryAuthority = await readProductionApplicationHandle(archivedCheckpoint, checkpointPin, { requireUserFile: false });
  assert(!relative(root, destination).startsWith(".."));
  await rename(destination, join(root, "unavailable-original-store"));
  const oldRecovery = join(root, "old-recovery");
  await restoreProductionCompositionBackup({ ...recoveryAuthority, backupDirectory: oldBackup, destinationDirectory: oldRecovery });
  const oldRecoveryCheckpointPath = join(oldRecovery, "restoration.json");
  const oldRecoveryCheckpointPin = await sha256File(oldRecoveryCheckpointPath);
  const recoveredOld = await readProductionApplicationHandle(oldRecoveryCheckpointPath, oldRecoveryCheckpointPin);
  assert.deepEqual(recoveredOld.controls, oldHandle.controls);
  assert.equal(JSON.parse(await readFile(oldRecoveryCheckpointPath, "utf8")).controlFormat, "composition-v1");
  const recoveredDb = new Database(recoveredOld.userPath, { fileMustExist: true });
  try {
    for (const row of oldManifest.user.rows) assert.deepEqual(catalogTableDigest(recoveredDb, row.table), row);
  } finally { recoveredDb.close(); }

  const oldFactsRecovery = join(root, "old-facts-recovery");
  const oldFactsRestoration = await restoreProductionCompositionBackup({ ...factsHandle, backupDirectory: factsBackup, destinationDirectory: oldFactsRecovery });
  assert.equal(oldFactsRestoration.controlFormat, "composition-facts-v1");
  assert.deepEqual(oldFactsRestoration.snapshot, factsManifest.user.snapshot);
  const recoveredOldFacts = await readProductionApplicationHandle(join(oldFactsRecovery, "restoration.json"), await sha256File(join(oldFactsRecovery, "restoration.json")));
  const oldFactsStores = await openProductionApplicationStores(recoveredOldFacts);
  try {
    const lease = await oldFactsStores.reader.acquire();
    try {
      assert.equal(lease.connection.sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='named_collections'").get(), undefined);
      assert.equal(getCurrentCollectionLots(lease.connection, "fixture")[0]!.quantity, 3);
    } finally { lease.release(); }
  } finally { oldFactsStores.close(); }

  console.log(JSON.stringify({
    privateInputUsed: false,
    selectable: false,
    namedUpgradeBase: true,
    namedUpgradeFacts: true,
    recoveryOldAuthority: true,
    readerWriterOpen: true,
    createNamedThroughWriter: true,
    malformedMetadataRefused: true,
    separateDestinationHoldings: true,
    destinationAddIsolated: true,
    gatedWriteRefused: true,
    independentUpgradedRecovery: true,
    allControlFormatsPreserved: true,
    epochAccounted: true,
    noPhysicalLotMutation: true,
    rollbackAndRefusals: true,
    originalFilesUnchanged: true,
    processExitRollback: true,
  }));
} finally {
  assert(/^fixture-[^\\/]+$/u.test(relative(parent, root)), "Cleanup restricted to authored fixture root");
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
