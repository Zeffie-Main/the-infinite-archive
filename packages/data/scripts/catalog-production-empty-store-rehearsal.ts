// Authored empty-store rehearsal: no private store, selection or home-directory data.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from "node:fs";
import { lstat, mkdir, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { type DeckPreferenceSnapshot, deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import Database from "better-sqlite3";
import {
  prepareDeckDeleteUserWrite,
  prepareDeckUserWrite,
  prepareEmptyNamedCollectionUserWrite,
  prepareNamedCollectionDeletionUserWrite,
  prepareRegisteredDeckDisassembleUserWrite,
} from "#catalog-user-writes";
import { buildApp } from "../../../apps/api/src/app.js";
import { sha256File } from "../src/backup.js";
import { catalogSequencesSha256, catalogTableDigest } from "../src/catalog-legacy-component.js";
import { catalogSchemaSha256 } from "../src/catalog-reference-control.js";
import { immutableCatalogUri } from "../src/catalog-verified-files.js";
import { getCollectionOverviewTotals } from "../src/collection-store.js";
import { getActiveDeck, listDecks } from "../src/deck-store.js";
import { hasInventoryLotFlags, hasMergedProxyState } from "../src/lot-proxy-status.js";
import { getNamedCollectionIdentity } from "../src/named-collection-schema.js";
import { registerDeck } from "../src/registered-deck-store.js";
import { hasWishlistFacet, wishlistTables } from "../src/wishlist-schema.js";
import {
  activateInitialProductionComposition,
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "./catalog-production-application.js";
import { initializeProductionCatalogStore } from "./catalog-production-bootstrap.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupAsEmptyUser,
} from "./catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "./named-collection-api-fixture.js";

const unknown = { state: "unknown", reason: "not-provided" } as const;
const preferences: DeckPreferenceSnapshot = {
  schemaVersion: 1,
  budget: unknown,
  collectionMode: { state: "known", value: "owned-only" },
  availability: { state: "known", value: "preserve-assembled" },
  strategy: unknown,
  normalizedStrategyTags: unknown,
  powerIntent: unknown,
  complexity: unknown,
  proxies: { state: "known", value: "disallow" },
  infiniteCombos: unknown,
  tutors: unknown,
  reservedList: unknown,
  protectedCards: [],
  dislikedCards: [],
  printingChoices: {
    gameMedium: "paper",
    preferredLanguages: { state: "known", value: ["en"] },
    allowedFinishes: unknown,
    conditions: unknown,
  },
  socialPolicy: neutralSocialPolicy(),
};

async function missing(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/** Every pre-existing table digest, row count and sequence, for the before/after compare. */
function tableState(userPath: string) {
  // Immutable read: opening a frozen WAL backup read-write would create sidecars its verifier refuses.
  const db = new Database(immutableCatalogUri(userPath), { readonly: true, fileMustExist: true });
  try {
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .pluck()
      .all() as string[];
    return {
      tables: Object.fromEntries(tables.map((table) => [table, catalogTableDigest(db, table)])),
      sequences: catalogSequencesSha256(db),
    };
  } finally {
    db.close();
  }
}

/** The exact CLI Main runs live, so the rehearsal cannot pass on a different code path. */
function storeCommand(args: string[]) {
  // File descriptors, not pipes: the Windows sandbox and some service hosts refuse piped child stdio.
  const directory = mkdtempSync(join(tmpdir(), "mtg-tool-store-cli-"));
  try {
    const stdoutPath = join(directory, "stdout");
    const stderrPath = join(directory, "stderr");
    const stdoutFd = openSync(stdoutPath, "w");
    const stderrFd = openSync(stderrPath, "w");
    let status: number | null;
    try {
      status = spawnSync(
        process.execPath,
        ["--import", "tsx", fileURLToPath(new URL("./catalog-production-store-cli.ts", import.meta.url)), ...args],
        {
          env: { ...process.env, SQLITE_USE_URI: "1" },
          windowsHide: true,
          stdio: ["ignore", stdoutFd, stderrFd],
          timeout: 120_000,
        },
      ).status;
    } finally {
      closeSync(stdoutFd);
      closeSync(stderrFd);
    }
    return { status, stdout: readFileSync(stdoutPath, "utf8"), stderr: readFileSync(stderrPath, "utf8") };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

function commandResult(result: ReturnType<typeof storeCommand>, label: string): Record<string, unknown> {
  assert.equal(result.status, 0, `${label}: ${result.stderr || result.stdout}`);
  return JSON.parse((result.stdout as string).trim()) as Record<string, unknown>;
}

async function expectOk(response: Response, label: string): Promise<void> {
  if (!response.ok) assert.fail(`${label}: ${response.status} ${await response.text()}`);
}

function authoredDeck(title: string, at: string) {
  const deckId = randomUUID();
  const versionId = randomUUID();
  return {
    deckId,
    versionId,
    document: deckDocumentSchema.parse({
      schemaVersion: 1,
      deckId,
      createdAt: at,
      version: {
        versionId,
        revision: 1,
        previousVersionId: null,
        createdAt: at,
        title,
        format: "commander-paper-multiplayer",
        notes: "",
        preferences,
        entries: [
          {
            entryId: randomUUID(),
            board: "mainboard",
            quantity: 1,
            name: `Unknown ${title} card`,
            identity: {
              state: "unknown",
              unresolvedId: randomUUID(),
              reason: "unresolved",
              detail: "Authored wishlist-upgrade fixture",
            },
            printing: { state: "unlocked" },
          },
        ],
      },
    }),
  };
}

const fixture = await createNamedCollectionFixture({ commanderFacts: true });
try {
  const destination = join(fixture.root, "empty-registered-decks");
  const checkpoint = await initializeProductionCatalogStore({
    conversionDirectory: fixture.paths.converted,
    destinationDirectory: destination,
    composition: true,
    commanderFacts: true,
    empty: true,
  });
  assert.equal(checkpoint.controlFormat, "composition-compact-evidence-v2");

  const checkpointPath = join(destination, "initialization.json");
  const checkpointPin = await sha256File(checkpointPath);
  const handle = await readProductionApplicationHandle(checkpointPath, checkpointPin);
  const db = new Database(handle.userPath, { readonly: true, fileMustExist: true });
  let tables: string[];
  try {
    tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all() as string[];
    assert(tables.includes("registered_decks"), "Empty store is missing the registered_decks facet");
    assert(hasMergedProxyState(db), "Empty store is missing merged lot proxy state");
    assert(hasInventoryLotFlags(db), "Empty store cannot record Signed, Altered and Misprint");
    assert(
      tables.includes("named_collection_presentations"),
      "Empty store is missing the binder presentation facet",
    );
    assert.deepEqual(
      tables.filter((table) => table.startsWith("wishlist")).sort(),
      [...wishlistTables].sort(),
      "Empty store is missing the wishlist facet",
    );
    assert.deepEqual(
      db.prepare("SELECT singleton,version,format FROM wishlist_schema").all(),
      [{ singleton: 1, version: 1, format: "mtg-tool-wishlist-v1" }],
      "Empty store did not seed the wishlist schema marker",
    );
    assert.equal(
      db.prepare("SELECT count(*) FROM wishlists").pluck().get() as number,
      0,
      "Empty store holds a wishlist",
    );
    assert.equal(
      db.prepare("SELECT count(*) FROM wishlist_items").pluck().get() as number,
      0,
      "Empty store copied wishlist_items rows",
    );
    for (const table of [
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
      "named_collections",
      "registered_decks",
      "commander_profile_activations",
    ])
      assert.equal(
        db.prepare(`SELECT count(*) FROM "${table}"`).pluck().get() as number,
        0,
        `Empty store table ${table} is not empty`,
      );
    const converted = new Database(join(fixture.paths.converted, "user.sqlite"), {
      readonly: true,
      fileMustExist: true,
    });
    try {
      assert.equal(
        db.pragma("user_version", { simple: true }),
        converted.pragma("user_version", { simple: true }),
        "Empty store user_version differs from the converted store",
      );
      for (const table of ["app_metadata", "__drizzle_migrations"])
        assert(
          !db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table),
          `Empty store invented ${table}`,
        );
    } finally {
      converted.close();
    }
  } finally {
    db.close();
  }

  await activateInitialProductionComposition(handle);
  const stores = await openProductionApplicationStores(handle);
  let decks = 0,
    collections = 0;
  try {
    assert.equal((await stores.maintenance.status()).availability, "healthy");
    // The pre-#476 initialize --empty store answered 503 here; the wishlist facet must serve it.
    const emptyApp = await buildApp({
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
      imageCacheDirectory: false,
      serveWeb: false,
    });
    try {
      await emptyApp.listen({ host: "127.0.0.1", port: 0 });
      const address = emptyApp.server.address();
      assert(address && typeof address === "object");
      await expectOk(
        await fetch(`http://127.0.0.1:${address.port}/api/wishlists`, {
          headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" },
        }),
        "GET /api/wishlists (initialize --empty store)",
      );
    } finally {
      await emptyApp.close();
    }
    const lease = await stores.reader.acquire();
    try {
      decks = listDecks(lease.connection).length;
      collections = getCollectionOverviewTotals(lease.connection, []).size;
    } finally {
      lease.release();
    }
  } finally {
    stores.close();
  }
  assert.equal(decks, 0);
  assert.equal(collections, 0);

  // Use the real production writer: route stubs cannot prove sealed admission.
  const writeStores = await openProductionApplicationStores(handle);
  try {
    const createLease = await writeStores.reader.acquire();
    let created: { collectionId: string; displayName: string };
    try {
      created = await writeStores.writer.apply(
        createLease,
        prepareEmptyNamedCollectionUserWrite(createLease.connection, {
          displayName: "Facet binder",
          createdAt: "2026-11-02T12:00:00.000Z",
        }),
      );
    } finally {
      createLease.release();
    }
    const deleteLease = await writeStores.reader.acquire();
    try {
      const identity = getNamedCollectionIdentity(deleteLease.connection.sqlite, created.collectionId)!;
      const head = deleteLease.connection.sqlite
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
        .pluck()
        .get(identity.sourceNamespace) as string;
      await assert.rejects(
        writeStores.writer.apply(
          deleteLease,
          prepareNamedCollectionDeletionUserWrite(deleteLease.connection, {
            collectionId: created.collectionId,
            expectedDisplayName: "Wrong name",
            expectedActiveSnapshotId: head,
            expectedRelocatedCopies: 0,
          }),
        ),
        /changed after it was reviewed/u,
      );
      const options = {
        collectionId: created.collectionId.toUpperCase(),
        expectedDisplayName: created.displayName,
        expectedActiveSnapshotId: head,
        expectedRelocatedCopies: 0,
        retiredAt: "2026-11-02T12:01:00.000Z",
      };
      const plan = prepareNamedCollectionDeletionUserWrite(deleteLease.connection, options);
      await assert.rejects(
        writeStores.writer.apply(deleteLease, Object.freeze({ ...plan })),
        /identity deleted without a frozen deletion plan/u,
      );
      const deleted = await writeStores.writer.apply(deleteLease, plan);
      assert.equal(deleted.collectionId, created.collectionId);
    } finally {
      deleteLease.release();
    }
    const after = await writeStores.reader.acquire();
    try {
      assert.equal(getNamedCollectionIdentity(after.connection.sqlite, created.collectionId), undefined);
      assert.equal(after.connection.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get(), 0);
      assert.equal(after.connection.sqlite.prepare("SELECT count(*) FROM collection_source_heads").pluck().get(), 0);
    } finally {
      after.release();
    }
    const keeperLease = await writeStores.reader.acquire();
    let keeper: { collectionId: string; displayName: string };
    try {
      keeper = await writeStores.writer.apply(
        keeperLease,
        prepareEmptyNamedCollectionUserWrite(keeperLease.connection, {
          displayName: "Keep this binder",
          createdAt: "2026-11-02T12:01:30.000Z",
        }),
      );
    } finally {
      keeperLease.release();
    }
    const keeperBeforeLease = await writeStores.reader.acquire();
    let keeperBefore: unknown;
    try {
      keeperBefore = getNamedCollectionIdentity(keeperBeforeLease.connection.sqlite, keeper.collectionId);
    } finally {
      keeperBeforeLease.release();
    }
    const deckId = randomUUID(),
      versionId = randomUUID(),
      at = "2026-11-02T12:02:00.000Z";
    const document = deckDocumentSchema.parse({
      schemaVersion: 1,
      deckId,
      createdAt: at,
      version: {
        versionId,
        revision: 1,
        previousVersionId: null,
        createdAt: at,
        title: "Disassembled deck",
        format: "commander-paper-multiplayer",
        notes: "",
        preferences,
        entries: [
          {
            entryId: randomUUID(),
            board: "mainboard",
            quantity: 1,
            name: "Unknown authored card",
            identity: {
              state: "unknown",
              unresolvedId: randomUUID(),
              reason: "unresolved",
              detail: "Authored fixture",
            },
            printing: { state: "unlocked" },
          },
        ],
      },
    });
    const deckLease = await writeStores.reader.acquire();
    try {
      await writeStores.writer.apply(deckLease, prepareDeckUserWrite(deckLease.connection, document));
    } finally {
      deckLease.release();
    }
    const registerLease = await writeStores.reader.acquire();
    let ownedId: string;
    try {
      const registered = await writeStores.writer.apply(registerLease, {
        registry: { oracles: [], printings: [], finishes: [], images: [] },
        apply: (user) => registerDeck(user, { deckId, builtVersionId: versionId, registeredAt: at }),
      });
      ownedId = registered.collectionId;
    } finally {
      registerLease.release();
    }
    const disassembleLease = await writeStores.reader.acquire();
    try {
      await writeStores.writer.apply(
        disassembleLease,
        prepareRegisteredDeckDisassembleUserWrite(disassembleLease.connection, {
          deckId,
          destination: { mode: "delete" },
          changedAt: at,
        }),
      );
    } finally {
      disassembleLease.release();
    }
    const cleanupLease = await writeStores.reader.acquire();
    try {
      const plan = prepareDeckDeleteUserWrite(cleanupLease.connection, document.deckId, document.version.versionId);
      await assert.rejects(
        writeStores.writer.apply(cleanupLease, Object.freeze({ ...plan })),
        /identity deleted without a frozen deletion plan/u,
      );
      assert.equal(await writeStores.writer.apply(cleanupLease, plan), true);
    } finally {
      cleanupLease.release();
    }
    const cleanLease = await writeStores.reader.acquire();
    try {
      assert.equal(getNamedCollectionIdentity(cleanLease.connection.sqlite, ownedId), undefined);
      assert.equal(listDecks(cleanLease.connection).length, 0);
      assert.deepEqual(getNamedCollectionIdentity(cleanLease.connection.sqlite, keeper.collectionId), keeperBefore);
      for (const table of ["decks", "deck_versions", "deck_entries", "deck_heads"])
        assert.equal(
          cleanLease.connection.sqlite.prepare(`SELECT count(*) FROM ${table}`).pluck().get(),
          0,
          `${table} retained deck rows`,
        );
      assert.equal(
        cleanLease.connection.sqlite
          .prepare("SELECT count(*) FROM collection_source_heads WHERE source_namespace=?")
          .pluck()
          .get(`deck-owned-${deckId}`),
        0,
      );
      assert.equal(cleanLease.connection.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get(), 1);
    } finally {
      cleanLease.release();
    }
    // An ordinary deck removes no collection identity; generic plans remain allowed.
    const ordinary = deckDocumentSchema.parse({
      ...document,
      deckId: randomUUID(),
      version: { ...document.version, versionId: randomUUID(), format: "no-format" },
    });
    const ordinaryCreateLease = await writeStores.reader.acquire();
    try {
      await writeStores.writer.apply(
        ordinaryCreateLease,
        prepareDeckUserWrite(ordinaryCreateLease.connection, ordinary),
      );
    } finally {
      ordinaryCreateLease.release();
    }
    const ordinaryDeleteLease = await writeStores.reader.acquire();
    try {
      assert.equal(getActiveDeck(ordinaryDeleteLease.connection, ordinary.deckId)?.version.format, "no-format");
      const plan = prepareDeckDeleteUserWrite(
        ordinaryDeleteLease.connection,
        ordinary.deckId,
        ordinary.version.versionId,
      );
      assert.equal(await writeStores.writer.apply(ordinaryDeleteLease, Object.freeze({ ...plan })), true);
      assert.deepEqual(
        getNamedCollectionIdentity(ordinaryDeleteLease.connection.sqlite, keeper.collectionId),
        keeperBefore,
      );
    } finally {
      ordinaryDeleteLease.release();
    }
    const keeperDeleteLease = await writeStores.reader.acquire();
    try {
      const identity = getNamedCollectionIdentity(keeperDeleteLease.connection.sqlite, keeper.collectionId)!;
      const head = keeperDeleteLease.connection.sqlite
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
        .pluck()
        .get(identity.sourceNamespace) as string;
      await writeStores.writer.apply(
        keeperDeleteLease,
        prepareNamedCollectionDeletionUserWrite(keeperDeleteLease.connection, {
          collectionId: keeper.collectionId,
          expectedDisplayName: keeper.displayName,
          expectedActiveSnapshotId: head,
          expectedRelocatedCopies: 0,
        }),
      );
    } finally {
      keeperDeleteLease.release();
    }
  } finally {
    writeStores.close();
  }
  const backupDirectory = join(fixture.root, "empty-backup");
  await createProductionCompositionBackup({ ...handle, destinationDirectory: backupDirectory });
  const restoredDirectory = join(fixture.root, "empty-restored");
  const restored = await restoreProductionCompositionBackup({
    ...handle,
    backupDirectory,
    destinationDirectory: restoredDirectory,
  });
  assert.equal(restored.controlFormat, checkpoint.controlFormat);
  const restoredCheckpoint = join(restoredDirectory, "restoration.json");
  const restoredHandle = await readProductionApplicationHandle(
    restoredCheckpoint,
    await sha256File(restoredCheckpoint),
  );
  const restoredStores = await openProductionApplicationStores(restoredHandle);
  try {
    assert.equal((await restoredStores.maintenance.status()).availability, "healthy");
  } finally {
    restoredStores.close();
  }

  // A fresh --empty store already has the facet, so the one-time upgrade must
  // refuse it without creating a destination. This is the fresh-store case; the
  // later refusal below runs against an upgraded store.
  const emptyBackupPin = await sha256File(join(backupDirectory, "backup.json"));
  const emptyBackupUser = await sha256File(join(backupDirectory, "user.sqlite"));
  const freshInstalledDestination = join(fixture.root, "wishlist-refused-fresh-empty");
  const freshInstalled = storeCommand([
    "upgrade-wishlist",
    checkpointPath,
    checkpointPin,
    backupDirectory,
    emptyBackupPin,
    freshInstalledDestination,
  ]);
  assert.notEqual(freshInstalled.status, 0, "A fresh --empty wishlist store must refuse the upgrade");
  assert.match(`${freshInstalled.stderr}\n${freshInstalled.stdout}`, /Wishlist already installed/u);
  assert.equal(await missing(freshInstalledDestination), true, "A fresh --empty refusal wrote a destination");
  assert.equal(await sha256File(checkpointPath), checkpointPin, "Fresh-store refusal changed its checkpoint");
  assert.equal(
    await sha256File(join(backupDirectory, "backup.json")),
    emptyBackupPin,
    "Fresh-store refusal changed its backup",
  );
  assert.equal(
    await sha256File(join(backupDirectory, "user.sqlite")),
    emptyBackupUser,
    "Fresh-store refusal changed its backup user",
  );

  await assert.rejects(
    initializeProductionCatalogStore({
      conversionDirectory: fixture.paths.converted,
      destinationDirectory: join(fixture.root, "empty-no-facts"),
      composition: true,
      empty: true,
    }),
    /requires commander facts/u,
  );
  const existingDestination = join(fixture.root, "empty-existing");
  await mkdir(existingDestination);
  await assert.rejects(
    initializeProductionCatalogStore({
      conversionDirectory: fixture.paths.converted,
      destinationDirectory: existingDestination,
      composition: true,
      commanderFacts: true,
      empty: true,
    }),
    /Destination overwrite refused/u,
  );
  const failedDestination = join(fixture.root, "empty-failed");
  await assert.rejects(
    initializeProductionCatalogStore({
      conversionDirectory: fixture.paths.converted,
      destinationDirectory: failedDestination,
      composition: true,
      commanderFacts: true,
      empty: true,
      fault: (point) => {
        if (point === "after-empty-user") throw new Error("authored empty failure");
      },
    }),
    /authored empty failure/u,
  );
  await assert.rejects(lstat(failedDestination), { code: "ENOENT" });

  // #392: the live store-4 format, built the way PR #381/#389/#391 built it, plus
  // authored binders/decks/registrations that the wishlist upgrade must preserve.
  const populatedHandle = await readProductionApplicationHandle(
    join(fixture.paths.namedUpgrade, "restoration.json"),
    await sha256File(join(fixture.paths.namedUpgrade, "restoration.json")),
  );
  fixture.stores.close();
  const populatedBackup = join(fixture.root, "populated-backup");
  await createProductionCompositionBackup({ ...populatedHandle, destinationDirectory: populatedBackup });
  const populatedPin = await sha256File(join(populatedBackup, "backup.json"));
  const proxyUpgradeOptions = {
    ...populatedHandle,
    backupDirectory: populatedBackup,
    inventoryLotProxyUpgrade: { backupManifestSha256: populatedPin },
  };
  const interruptedProxyUpgrade = join(fixture.root, "lot-proxy-interrupted");
  await assert.rejects(
    restoreProductionCompositionBackup({
      ...proxyUpgradeOptions,
      destinationDirectory: interruptedProxyUpgrade,
      fault(point) {
        if (point === "after-inventory-lot-proxy-ddl") throw new Error("authored proxy upgrade interruption");
      },
    }),
    /authored proxy upgrade interruption/u,
  );
  assert.equal(await missing(join(interruptedProxyUpgrade, "restoration.json")), true);
  const interrupted = new Database(join(interruptedProxyUpgrade, "user.sqlite"), { readonly: true });
  try {
    assert.equal(hasMergedProxyState(interrupted), false);
    assert.equal(catalogSchemaSha256(interrupted), populatedHandle.controls.schemaSha256);
  } finally {
    interrupted.close();
  }

  const upgradedProxy = join(fixture.root, "lot-proxy-upgraded");
  const proxyPublication = commandResult(
    storeCommand([
      "upgrade-lot-proxy",
      join(fixture.paths.namedUpgrade, "restoration.json"),
      await sha256File(join(fixture.paths.namedUpgrade, "restoration.json")),
      populatedBackup,
      populatedPin,
      upgradedProxy,
    ]),
    "catalog:store upgrade-lot-proxy",
  );
  assert.equal(proxyPublication.applicationSelectionChanged, false);
  const proxyCheckpoint = join(upgradedProxy, "restoration.json");
  const proxyHandle = await readProductionApplicationHandle(proxyCheckpoint, await sha256File(proxyCheckpoint));
  const proxyStores = await openProductionApplicationStores(proxyHandle);
  try {
    assert.equal((await proxyStores.maintenance.status()).availability, "healthy");
    const lease = await proxyStores.reader.acquire();
    try {
      assert(hasMergedProxyState(lease.connection.sqlite), "Upgraded reader cannot see merged lot proxy state");
      assert.equal(
        lease.connection.sqlite.prepare("SELECT count(*) FROM inventory_lots WHERE merged_proxy_state IS NOT NULL").pluck().get(),
        0,
      );
    } finally {
      lease.release();
    }
  } finally {
    proxyStores.close();
  }
  const upgradedProxyBackup = join(fixture.root, "lot-proxy-backup");
  await createProductionCompositionBackup({ ...proxyHandle, destinationDirectory: upgradedProxyBackup });
  const recoveredProxy = await restoreProductionCompositionBackup({
    ...proxyHandle,
    backupDirectory: upgradedProxyBackup,
    destinationDirectory: join(fixture.root, "lot-proxy-restored"),
  });
  assert.deepEqual(recoveredProxy.controls, proxyHandle.controls);
  assert.deepEqual(
    tableState(recoveredProxy.userPath),
    tableState(join(upgradedProxyBackup, "user.sqlite")),
    "Restoring an upgraded backup changed the stored holdings or controls",
  );
  assert.equal(await sha256File(join(populatedBackup, "backup.json")), populatedPin);
  const liveFormatDirectory = join(fixture.root, "live-format-empty-restore");
  await restoreProductionCompositionBackupAsEmptyUser({
    backupDirectory: populatedBackup,
    backupManifestSha256: populatedPin,
    destinationDirectory: liveFormatDirectory,
    withoutRulesProfile: true,
  });
  const liveFormatCheckpoint = join(liveFormatDirectory, "restoration.json");
  {
    const recorded = JSON.parse(await readFile(liveFormatCheckpoint, "utf8")) as {
      controlFormat: string;
      provenance?: { withoutRulesProfile?: boolean };
    };
    assert.equal(recorded.controlFormat, "composition-facts-named-collections-registered-decks-v1");
    assert.equal(recorded.provenance?.withoutRulesProfile, true, "Empty restore did not record the profile opt-out");
  }
  {
    const restoredDb = new Database(join(liveFormatDirectory, "user.sqlite"), { readonly: true, fileMustExist: true });
    try {
      assert(hasMergedProxyState(restoredDb), "Empty restore is missing merged lot proxy state");
      assert.deepEqual(
        (restoredDb
          .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'wishlist%' ORDER BY name")
          .pluck()
          .all() as string[]),
        ["wishlist_items", "wishlist_schema", "wishlists"],
        "Empty restore lacks the wishlist facet",
      );
      assert.equal(
        restoredDb.prepare("SELECT count(*) FROM wishlist_items").pluck().get(),
        0,
        "Empty restore copied wishlist_items",
      );
    } finally {
      restoredDb.close();
    }
  }

  // The one-time upgrade still serves stores created before the facet. Use an explicit
  // pre-facet source: a restored copy of the authored named/registered store, which the
  // fixture builds without the wishlist facet.
  const wishlistSourceDirectory = join(fixture.root, "wishlist-upgrade-source");
  await restoreProductionCompositionBackup({
    ...populatedHandle,
    backupDirectory: populatedBackup,
    destinationDirectory: wishlistSourceDirectory,
  });
  const wishlistSourceCheckpoint = join(wishlistSourceDirectory, "restoration.json");
  const wishlistSourceHandle = await readProductionApplicationHandle(
    wishlistSourceCheckpoint,
    await sha256File(wishlistSourceCheckpoint),
  );
  {
    const sourceDb = new Database(wishlistSourceHandle.userPath, { readonly: true, fileMustExist: true });
    try {
      assert.equal(hasWishlistFacet(sourceDb), false, "The wishlist upgrade source already has the facet");
    } finally {
      sourceDb.close();
    }
  }

  const authoredAt = "2026-11-04T12:00:00.000Z";
  const registered = authoredDeck("Registered across the wishlist upgrade", authoredAt);
  const liveFormatStores = await openProductionApplicationStores(wishlistSourceHandle);
  let initialCollections = 0,
    initialDecks = 0,
    initialRegistered = 0;
  try {
    {
      const lease = await liveFormatStores.reader.acquire();
      try {
        const count = (table: string) =>
          lease.connection.sqlite.prepare(`SELECT count(*) FROM "${table}"`).pluck().get() as number;
        initialCollections = count("named_collections");
        initialDecks = count("decks");
        initialRegistered = count("registered_decks");
      } finally {
        lease.release();
      }
    }
    for (const displayName of ["Upgrade binder one", "Upgrade binder two"]) {
      const lease = await liveFormatStores.reader.acquire();
      try {
        await liveFormatStores.writer.apply(
          lease,
          prepareEmptyNamedCollectionUserWrite(lease.connection, { displayName, createdAt: authoredAt }),
        );
      } finally {
        lease.release();
      }
    }
    {
      const lease = await liveFormatStores.reader.acquire();
      try {
        await liveFormatStores.writer.apply(lease, prepareDeckUserWrite(lease.connection, registered.document));
      } finally {
        lease.release();
      }
    }
    {
      const lease = await liveFormatStores.reader.acquire();
      try {
        await liveFormatStores.writer.apply(lease, {
          registry: { oracles: [], printings: [], finishes: [], images: [] },
          apply: (user) =>
            registerDeck(user, {
              deckId: registered.deckId,
              builtVersionId: registered.versionId,
              registeredAt: authoredAt,
            }),
        });
      } finally {
        lease.release();
      }
    }
    const ordinary = authoredDeck("Ordinary deck kept across the wishlist upgrade", authoredAt);
    {
      const lease = await liveFormatStores.reader.acquire();
      try {
        await liveFormatStores.writer.apply(lease, prepareDeckUserWrite(lease.connection, ordinary.document));
      } finally {
        lease.release();
      }
    }
    const lease = await liveFormatStores.reader.acquire();
    try {
      const count = (table: string) =>
        lease.connection.sqlite.prepare(`SELECT count(*) FROM "${table}"`).pluck().get() as number;
      assert.equal(
        count("named_collections"),
        initialCollections + 3,
        "Authored binders and the deck-owned collection are missing",
      );
      assert.equal(count("decks"), initialDecks + 2, "Authored decks are missing");
      assert.equal(count("registered_decks"), initialRegistered + 1, "Authored registration is missing");
    } finally {
      lease.release();
    }
  } finally {
    liveFormatStores.close();
  }

  const sourceUserPath = join(wishlistSourceDirectory, "user.sqlite");
  const sourceState = tableState(sourceUserPath);
  const wishlistInputBackup = join(fixture.root, "wishlist-input-backup");
  await createProductionCompositionBackup({ ...wishlistSourceHandle, destinationDirectory: wishlistInputBackup });
  const wishlistInputPin = await sha256File(join(wishlistInputBackup, "backup.json"));
  const before = tableState(join(wishlistInputBackup, "user.sqlite"));
  assert.deepEqual(before, sourceState, "The verified wishlist-upgrade backup changed the source state");
  const sourcePins = {
    checkpoint: await sha256File(wishlistSourceCheckpoint),
    user: await sha256File(sourceUserPath),
    manifest: wishlistInputPin,
    backupUser: await sha256File(join(wishlistInputBackup, "user.sqlite")),
    backupLegacy: await sha256File(join(wishlistInputBackup, "components", "legacy-catalog.sqlite")),
    sourceLegacy: await sha256File(join(wishlistSourceDirectory, "components", "legacy-catalog.sqlite")),
  };

  const upgradedDirectory = join(fixture.root, "wishlist-upgraded");
  const upgrade = commandResult(
    storeCommand([
      "upgrade-wishlist",
      wishlistSourceCheckpoint,
      sourcePins.checkpoint,
      wishlistInputBackup,
      wishlistInputPin,
      upgradedDirectory,
    ]),
    "catalog:store upgrade-wishlist",
  );
  assert.equal(upgrade.command, "upgrade-wishlist");
  const upgradedCheckpoint = join(upgradedDirectory, "restoration.json");
  const upgradedCheckpointPin = await sha256File(upgradedCheckpoint);
  {
    const recorded = JSON.parse(await readFile(upgradedCheckpoint, "utf8")) as {
      controlFormat: string;
      upgrade?: { format?: string; wishlistEmpty?: boolean; backupManifestSha256?: string };
    };
    assert.equal(recorded.controlFormat, "composition-facts-named-collections-registered-decks-v1");
    assert.equal(recorded.upgrade?.format, "mtg-tool-wishlist-upgrade-v1");
    assert.equal(recorded.upgrade?.wishlistEmpty, true);
    assert.equal(
      recorded.upgrade?.backupManifestSha256,
      wishlistInputPin,
      "Wishlist upgrade checkpoint did not pin the reviewed backup",
    );
  }
  const verify = commandResult(
    storeCommand(["verify", upgradedCheckpoint, upgradedCheckpointPin]),
    "catalog:store verify",
  );
  assert.equal((verify.result as { availability?: string }).availability, "healthy");

  const after = tableState(join(upgradedDirectory, "user.sqlite"));
  for (const [table, digest] of Object.entries(before.tables))
    assert.deepEqual(after.tables[table], digest, `Wishlist upgrade changed ${table}`);
  assert.equal(after.sequences, before.sequences, "Wishlist upgrade changed user sequences");
  for (const table of ["wishlist_schema", "wishlists", "wishlist_items"])
    assert(after.tables[table], `Wishlist upgrade did not add ${table}`);

  const upgradedHandle = await readProductionApplicationHandle(upgradedCheckpoint, upgradedCheckpointPin);
  const upgradedStores = await openProductionApplicationStores(upgradedHandle);
  let wishlistCard: { oracle_id: string; name: string };
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  try {
    assert.equal((await upgradedStores.maintenance.status()).availability, "healthy");
    const cardLease = await upgradedStores.reader.acquire();
    try {
      wishlistCard = cardLease.connection.sqlite
        .prepare("SELECT oracle_id,name FROM oracle_cards WHERE oracle_id IS NOT NULL ORDER BY oracle_id LIMIT 1")
        .get() as { oracle_id: string; name: string };
    } finally {
      cardLease.release();
    }
    assert(wishlistCard, "The authored catalog has no Oracle card for the wishlist write");

    app = await buildApp({
      catalogReadStore: upgradedStores.reader,
      catalogWriteStore: upgradedStores.writer,
      imageCacheDirectory: false,
      serveWeb: false,
    });
    await app.listen({ host: "127.0.0.1", port: 0 });
    const address = app.server.address();
    assert(address && typeof address === "object");
    const base = `http://127.0.0.1:${address.port}`;
    const health = (await (await fetch(`${base}/api/health`)).json()) as { writeToken: string };
    const readHeaders = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" };
    const writeHeaders = {
      ...readHeaders,
      "content-type": "application/json",
      "x-mtg-tool-write-token": health.writeToken,
    };
    // (a) create a binder through the real routes.
    const binderResponse = await fetch(`${base}/api/collection/named/collections`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({ displayName: "HTTP binder" }),
    });
    await expectOk(binderResponse, "POST /api/collection/named/collections");
    const createdBinder = (await binderResponse.json()) as { collectionId: string; displayName: string };
    assert.equal(createdBinder.displayName, "HTTP binder");
    // (b) Collection mode reads the copy locations and compares a deck against them.
    const locationsResponse = await fetch(`${base}/api/physical/locations`, { headers: readHeaders });
    await expectOk(locationsResponse, "GET /api/physical/locations");
    const locations = (await locationsResponse.json()) as {
      state: string;
      locations: { kind: string; id: string }[];
    };
    assert.equal(locations.state, "available");
    assert(locations.locations.some((location) => location.id === createdBinder.collectionId));
    const collectionOptions = {
      // The pre-facet fixture store already owns authored binders; compare the binder
      // created here so the check does not depend on that fixture state.
      collectionIds: [createdBinder.collectionId],
      boards: ["commander", "companion", "mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: false,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    };
    const buildabilityResponse = await fetch(
      `${base}/api/decks/${encodeURIComponent(registered.deckId)}/versions/${encodeURIComponent(registered.versionId)}/buildability?options=${encodeURIComponent(JSON.stringify(collectionOptions))}`,
      { headers: readHeaders },
    );
    await expectOk(buildabilityResponse, "GET deck buildability (Collection mode)");
    const buildability = (await buildabilityResponse.json()) as { state: string };
    assert.equal(buildability.state, "compared");
    type WishlistBody = {
      revision: number;
      items: { itemId: string; name: string; quantity: number }[];
      catalogReview?: unknown;
    };
    const listsResponse = await fetch(`${base}/api/wishlists`, { headers: readHeaders });
    await expectOk(listsResponse, "GET /api/wishlists");
    const { wishlists, catalogReview } = (await listsResponse.json()) as {
      wishlists: { wishlistId: string; name: string }[];
      catalogReview?: unknown;
    };
    assert.deepEqual(wishlists, []);
    const createListResponse = await fetch(`${base}/api/wishlists`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({ name: "Wishlist", expectedCatalogReview: catalogReview }),
    });
    await expectOk(createListResponse, "POST /api/wishlists");
    const createdList = (await createListResponse.json()) as { wishlistId: string; name: string; revision: number };
    assert.equal(createdList.name, "Wishlist");
    assert.equal(createdList.revision, 0);
    const wishlistUrl = `${base}/api/wishlists/${createdList.wishlistId}`;
    const readWishlist = async (): Promise<WishlistBody> => {
      const response = await fetch(wishlistUrl, { headers: readHeaders });
      await expectOk(response, "GET /api/wishlists/:wishlistId");
      assert.equal(response.headers.get("cache-control"), "no-store");
      return (await response.json()) as WishlistBody;
    };
    const initial = await readWishlist();
    assert.equal(initial.revision, 0);
    assert.deepEqual(initial.items, []);
    assert(initial.catalogReview, "The split store did not return a catalog review");
    const addResponse = await fetch(`${wishlistUrl}/items`, {
      method: "POST",
      headers: writeHeaders,
      body: JSON.stringify({
        expectedRevision: initial.revision,
        expectedCatalogReview: initial.catalogReview,
        oracleId: wishlistCard.oracle_id,
        quantity: 1,
      }),
    });
    await expectOk(addResponse, "POST /api/wishlists/:wishlistId/items");
    const added = (await addResponse.json()) as WishlistBody;
    assert.equal(added.revision, 1);
    assert.equal(added.items.length, 1);
    assert.equal(added.items[0]!.name, wishlistCard.name);
    assert.equal(added.items[0]!.quantity, 1);
    const removeResponse = await fetch(`${wishlistUrl}/items/${added.items[0]!.itemId}`, {
      method: "DELETE",
      headers: writeHeaders,
      body: JSON.stringify({
        expectedRevision: added.revision,
        expectedCatalogReview: added.catalogReview,
      }),
    });
    await expectOk(removeResponse, "DELETE /api/wishlists/:wishlistId/items/:itemId");
    const removed = (await removeResponse.json()) as WishlistBody;
    assert.equal(removed.revision, 2);
    assert.deepEqual(removed.items, []);
    assert.deepEqual((await readWishlist()).items, []);
  } finally {
    try {
      await app?.close();
    } finally {
      upgradedStores.close();
    }
  }

  const wrongHashDestination = join(fixture.root, "wishlist-refused-wrong-hash");
  const wrongHash = storeCommand([
    "upgrade-wishlist",
    wishlistSourceCheckpoint,
    sourcePins.checkpoint,
    wishlistInputBackup,
    "0".repeat(64),
    wrongHashDestination,
  ]);
  assert.notEqual(wrongHash.status, 0, "A wrong reviewed backup hash must refuse");
  assert.match(`${wrongHash.stderr}\n${wrongHash.stdout}`, /Reviewed wishlist upgrade backup hash changed/u);
  assert.equal(await missing(wrongHashDestination), true, "A wrong backup hash wrote a destination");

  const installedBackup = join(fixture.root, "wishlist-installed-backup");
  await createProductionCompositionBackup({ ...upgradedHandle, destinationDirectory: installedBackup });
  const installedPin = await sha256File(join(installedBackup, "backup.json"));
  // The already-installed refusal must not touch its own source either.
  const installedPins = {
    checkpoint: await sha256File(upgradedCheckpoint),
    user: await sha256File(join(upgradedDirectory, "user.sqlite")),
    manifest: installedPin,
    backupUser: await sha256File(join(installedBackup, "user.sqlite")),
    backupLegacy: await sha256File(join(installedBackup, "components", "legacy-catalog.sqlite")),
  };
  const installedDestination = join(fixture.root, "wishlist-refused-installed");
  const installed = storeCommand([
    "upgrade-wishlist",
    upgradedCheckpoint,
    installedPins.checkpoint,
    installedBackup,
    installedPin,
    installedDestination,
  ]);
  assert.notEqual(installed.status, 0, "An already-installed wishlist must refuse");
  assert.match(`${installed.stderr}\n${installed.stdout}`, /Wishlist already installed/u);
  assert.equal(await missing(installedDestination), true, "An installed wishlist refusal wrote a destination");
  assert.equal(
    await sha256File(upgradedCheckpoint),
    installedPins.checkpoint,
    "Installed refusal changed its source checkpoint",
  );
  assert.equal(
    await sha256File(join(upgradedDirectory, "user.sqlite")),
    installedPins.user,
    "Installed refusal changed its source user store",
  );
  assert.equal(
    await sha256File(join(installedBackup, "backup.json")),
    installedPins.manifest,
    "Installed refusal changed its backup manifest",
  );
  assert.equal(
    await sha256File(join(installedBackup, "user.sqlite")),
    installedPins.backupUser,
    "Installed refusal changed its backup user file",
  );
  assert.equal(
    await sha256File(join(installedBackup, "components", "legacy-catalog.sqlite")),
    installedPins.backupLegacy,
    "Installed refusal changed its backup legacy component",
  );

  assert.equal(
    await sha256File(wishlistSourceCheckpoint),
    sourcePins.checkpoint,
    "Refusal changed the source checkpoint",
  );
  assert.equal(await sha256File(sourceUserPath), sourcePins.user, "Refusal changed the source user store");
  assert.equal(
    await sha256File(join(wishlistInputBackup, "backup.json")),
    sourcePins.manifest,
    "Refusal changed the backup manifest",
  );
  assert.equal(
    await sha256File(join(wishlistInputBackup, "user.sqlite")),
    sourcePins.backupUser,
    "Refusal changed the backup user file",
  );
  assert.equal(
    await sha256File(join(wishlistInputBackup, "components", "legacy-catalog.sqlite")),
    sourcePins.backupLegacy,
    "Refusal changed the backup legacy component",
  );
  assert.equal(
    await sha256File(join(wishlistSourceDirectory, "components", "legacy-catalog.sqlite")),
    sourcePins.sourceLegacy,
    "Refusal changed the source legacy component",
  );

  // Reconstruct the pre-upgrade format CHECK in the authored store only.
  // The converted DDL supplies the old table definition. All current facets
  // and registered Commander rows stay in place for the backup/restore test.
  const convertedDb = new Database(join(fixture.paths.converted, "user.sqlite"), { readonly: true, fileMustExist: true });
  let oldDeckVersionsSql: string;
  try {
    oldDeckVersionsSql = convertedDb.prepare("SELECT sql FROM sqlite_master WHERE name='deck_versions'").pluck().get() as string;
  } finally {
    convertedDb.close();
  }
  const beforeFormatDb = new Database(sourceUserPath, { fileMustExist: true });
  const oldControls = { ...wishlistSourceHandle.controls };
  try {
    assert(Number(beforeFormatDb.prepare("SELECT count(*) FROM registered_decks").pluck().get()) > 0);
    beforeFormatDb.unsafeMode(true);
    beforeFormatDb.pragma("writable_schema=ON");
    assert.equal(
      beforeFormatDb.prepare("UPDATE sqlite_master SET sql=? WHERE type='table' AND name='deck_versions'").run(oldDeckVersionsSql).changes,
      1,
    );
    beforeFormatDb.pragma("writable_schema=OFF");
    oldControls.schemaSha256 = catalogSchemaSha256(beforeFormatDb);
    assert.notEqual(oldControls.schemaSha256, wishlistSourceHandle.controls.schemaSha256);
  } finally {
    beforeFormatDb.close();
  }

  const oldHandle = { ...wishlistSourceHandle, controls: oldControls };
  const formatBackup = join(fixture.root, "format-backup");
  const formatDestination = join(fixture.root, "format-restored");
  const oldUserHash = await sha256File(sourceUserPath);
  const formatManifest = await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: formatBackup });
  const formatBackupPin = await sha256File(join(formatBackup, "backup.json"));
  const formatRestored = await restoreProductionCompositionBackup({
    ...oldHandle,
    backupDirectory: formatBackup,
    destinationDirectory: formatDestination,
    deckFormatUpgrade: { backupManifestSha256: formatBackupPin },
  });
  assert.deepEqual(formatRestored.controls, wishlistSourceHandle.controls);
  const formatCheckpoint = join(formatDestination, "restoration.json");
  const formatHandle = await readProductionApplicationHandle(formatCheckpoint, await sha256File(formatCheckpoint));
  const restoredState = tableState(formatHandle.userPath);
  assert.deepEqual(restoredState.tables, Object.fromEntries(formatManifest.user.rows.map((row) => [row.table, row])));
  assert.equal(restoredState.sequences, formatManifest.user.sequencesSha256);
  assert.equal(await sha256File(sourceUserPath), oldUserHash);
  assert.equal(await sha256File(join(formatBackup, "backup.json")), formatBackupPin);
  assert.equal(await sha256File(join(formatBackup, "user.sqlite")), formatManifest.userSha256);

  const noFormat = authoredDeck("No format after restore", authoredAt).document;
  noFormat.version.format = "no-format";
  const formatStores = await openProductionApplicationStores(formatHandle);
  try {
    const lease = await formatStores.reader.acquire();
    try {
      await formatStores.writer.apply(lease, prepareDeckUserWrite(lease.connection, noFormat));
    } finally {
      lease.release();
    }
  } finally {
    formatStores.close();
  }
  const reopenedFormatStores = await openProductionApplicationStores(formatHandle);
  try {
    const lease = await reopenedFormatStores.reader.acquire();
    try {
      assert.equal(getActiveDeck(lease.connection, noFormat.deckId)?.version.format, "no-format");
    } finally {
      lease.release();
    }
  } finally {
    reopenedFormatStores.close();
  }

  console.log(
    JSON.stringify({
      controlFormat: checkpoint.controlFormat,
      tables: tables.length,
      decks,
      collections,
      backupFormat: restored.controlFormat,
      wishlistUpgradeFormat: "mtg-tool-wishlist-upgrade-v1",
      binderPresentationFacetInstalled: true,
      wishlistFacetInstalled: true,
      wishlistPreservedTables: Object.keys(before.tables).length,
      wishlistHttpAddRemove: true,
      wishlistRefusalsWroteNothing: true,
      wishlistSourceUntouched: true,
      freshAndRestoredNoFormat: true,
    }),
  );
} finally {
  await fixture.dispose();
}
