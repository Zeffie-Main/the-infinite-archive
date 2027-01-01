// An app update brings an installed store's saved data up to date (#1919). Every test
// works on its own copy of one authored store; nothing here reads the installed app.
import { cp, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { hasTradesTable, openDatabase, prepareWishlistUserWrite, sha256File } from "@mtg-tool/data";
import { tradeSchema } from "@mtg-tool/shared";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
  retireSupersededUserStores,
  type UserStoreUpgradeOptions,
  upgradeInstalledUserStore,
} from "../../../packages/data/scripts/catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
  restoreProductionCompositionBackupAsEmptyUser,
  restoreProductionCompositionBackupFromBundle,
} from "../../../packages/data/scripts/catalog-production-composition-backup.js";
import {
  createNamedCollectionFixture,
  type NamedCollectionFixture,
} from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { catalogSchemaSha256, hasRulesProfileFormats } from "../../../packages/data/src/catalog-reference-control.js";
import { SCRYFALL_CATALOG_SOURCE_SCHEMA } from "../../../packages/data/src/catalog-source.js";
import { evaluateCommanderDeckLegality } from "../../../packages/data/src/commander-legality.js";
import { getActiveCommanderRulesProfile } from "../../../packages/data/src/commander-rules-profile-store.js";
import { InsufficientConversionCapacityError } from "../../../packages/data/src/conversion-capacity.js";
import {
  narrowDeckFormats,
  narrowRulesProfileFormats,
} from "../../../packages/data/src/rules-profile-format-fixture.js";
import { revertToSingleWishlist, wishlistFixtureIds } from "../../../packages/data/src/wishlist-fixture.js";
import { wishlistListsUpgradeTables } from "../../../packages/data/src/wishlist-lists-upgrade.js";
import { buildApp } from "./app.js";

process.env.SQLITE_USE_URI = "1";
const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));

type App = Awaited<ReturnType<typeof buildApp>>;
interface Installation {
  store: string;
  selection: string;
  environment: NodeJS.ProcessEnv;
}
interface Session {
  app: App;
  stores: Awaited<ReturnType<typeof openProductionApplicationStores>>;
  headers: Record<string, string>;
}
type Rows = Record<string, { columns: string[]; rows: unknown[] }>;

describe.skipIf(process.platform !== "win32" || process.arch !== "x64")("saved data after an app update", () => {
  let fixture: NamedCollectionFixture;
  let card: { oracleId: string; name: string };
  let installations = 0;

  beforeAll(async () => {
    fixture = await createNamedCollectionFixture({
      commanderFacts: true,
      // This suite starts from a store as the previous app version left it, before Modern rules existed.
      seedModernProfile: false,
      // An older source version, so the authored archive counts as a card update.
      seedOriginal: (db) => {
        const older = SCRYFALL_CATALOG_SOURCE_SCHEMA.replace(/\d+$/u, (version) => String(Number(version) - 1));
        db.prepare("UPDATE source_snapshots SET source_schema=? WHERE status='active'").run(older);
      },
    });
    card = await fixture.withLease(
      (lease) =>
        lease.connection.sqlite
          .prepare(
            "SELECT o.oracle_id AS oracleId, o.name FROM oracle_cards o JOIN printings p USING(oracle_id) WHERE p.printing_id=?",
          )
          .get(fixture.printingId) as { oracleId: string; name: string },
    );
    fixture.stores.close();
  });
  afterAll(() => fixture?.dispose());

  /** A selected copy of the authored store, which lacks every upgrade the app knows. */
  async function install(): Promise<Installation> {
    const root = join(fixture.root, `installation-${++installations}`);
    const store = join(root, "store");
    await cp(dirname(fixture.paths.namedCheckpoint), store, { recursive: true });
    await mkdir(join(root, "backups"));
    await mkdir(join(root, "media"));
    const selection = join(root, "application-selection.json");
    const installation = { store, selection, environment: { MTG_TOOL_APPLICATION_SELECTION: selection } };
    await select(installation, join(store, "restoration.json"));
    await downgrade(installation, (db) => {
      narrowRulesProfileFormats(db);
      narrowDeckFormats(db);
    });
    return installation;
  }
  async function select({ store, selection }: Installation, checkpoint: string) {
    await writeFile(
      selection,
      JSON.stringify({
        format: "mtg-tool-application-selection-v1",
        checkpoint: { path: checkpoint, sha256: await sha256File(checkpoint) },
        backupDirectory: join(dirname(store), "backups"),
        mediaDirectory: join(dirname(store), "media"),
      }),
    );
  }
  const selected = async (installation: Installation) =>
    (JSON.parse(await readFile(installation.selection, "utf8")) as { checkpoint: { path: string; sha256: string } })
      .checkpoint;
  async function selectedUser(installation: Installation) {
    const { path } = await selected(installation);
    return join(dirname(path), (JSON.parse(await readFile(path, "utf8")) as { userFile: string }).userFile);
  }
  /** Changes the selected store's tables back to an older shape and pins that shape. */
  async function downgrade(
    installation: Installation,
    change: (db: ReturnType<typeof openDatabase>["sqlite"]) => void,
  ) {
    const { path } = await selected(installation);
    const db = openDatabase(await selectedUser(installation)).sqlite;
    let schemaSha256: string;
    try {
      change(db);
      schemaSha256 = catalogSchemaSha256(db);
    } finally {
      db.close();
    }
    const checkpoint = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...checkpoint, controls: { ...checkpoint.controls, schemaSha256 } }));
    await select(installation, path);
  }
  /** Takes the newest upgrades away again: the store as a previous app version left it. */
  const removeNewestUpgrades = (installation: Installation) =>
    downgrade(installation, (db) => {
      revertToSingleWishlist(db);
      narrowRulesProfileFormats(db);
      narrowDeckFormats(db);
      for (const column of ["signed", "altered", "misprint"])
        db.exec(`ALTER TABLE inventory_lots DROP COLUMN ${column}`);
    });
  /** The previous app version's store under its original names, with no trace of an earlier update. */
  async function installPrevious(): Promise<Installation> {
    const installation = await install();
    await update(installation);
    await removeNewestUpgrades(installation);
    const { path } = await selected(installation);
    const checkpoint = JSON.parse(await readFile(path, "utf8"));
    const user = join(installation.store, "user.sqlite");
    await rm(user);
    await cp(await selectedUser(installation), user);
    await rm(await selectedUser(installation));
    await rm(path);
    for (const field of ["upgradedAt", "upgradedFrom", "userSha256"]) delete checkpoint[field];
    const original = join(installation.store, "restoration.json");
    await writeFile(original, JSON.stringify({ ...checkpoint, userFile: "user.sqlite" }));
    await select(installation, original);
    return installation;
  }

  /** What the production server does before it opens the stores. */
  async function update(installation: Installation, seams: Partial<UserStoreUpgradeOptions> = {}) {
    const { path, sha256 } = await selected(installation);
    return await upgradeInstalledUserStore({
      checkpoint: path,
      checkpointSha256: sha256,
      repoRoot,
      environment: installation.environment,
      ...seams,
    });
  }
  async function start<T>(
    installation: Installation,
    use: (session: Session) => Promise<T>,
    options: { seams?: Partial<UserStoreUpgradeOptions>; refresh?: object; previousApp?: boolean } = {},
  ): Promise<T> {
    const pinned = await selected(installation);
    const opened: Awaited<ReturnType<typeof update>> = options.previousApp
      ? { checkpoint: pinned.path, checkpointSha256: pinned.sha256 }
      : await update(installation, options.seams);
    const handle = await readProductionApplicationHandle(opened.checkpoint, opened.checkpointSha256);
    const stores = await openProductionApplicationStores(handle, options.refresh as never);
    try {
      if (!options.previousApp)
        await retireSupersededUserStores({ ...opened, repoRoot, environment: installation.environment });
      const app = await buildApp({
        catalogReadStore: stores.reader,
        catalogWriteStore: stores.writer,
        serveWeb: false,
        imageCacheDirectory: false,
        savedDataNotice: opened.notice,
      });
      try {
        const { writeToken } = (await app.inject("/api/health")).json() as { writeToken: string };
        return await use({
          app,
          stores,
          headers: { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken },
        });
      } finally {
        await app.close();
      }
    } finally {
      stores.close();
    }
  }
  const opens = (installation: Installation) =>
    start(installation, async ({ app }) => expect((await app.inject("/api/decks")).statusCode).toBe(200), {
      previousApp: true,
    });

  /** Every row of every table, read without the code under test. */
  function readRows(path: string, only?: Rows): Rows {
    const db = openDatabase(path, { readonly: true }).sqlite;
    try {
      const tables = db
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name <> 'sqlite_stat1' ORDER BY name")
        .pluck()
        .all() as string[];
      return Object.fromEntries(
        (only ? Object.keys(only) : tables).map((table) => {
          const columns =
            only?.[table]?.columns ??
            (db.pragma(`table_info("${table}")`) as { name: string }[]).map(({ name }) => name);
          const list = columns.map((column) => `"${column}"`).join(",");
          return [table, { columns, rows: db.prepare(`SELECT ${list} FROM "${table}" ORDER BY ${list}`).all() }];
        }),
      );
    } finally {
      db.close();
    }
  }
  const upgradeFiles = async (installation: Installation) =>
    // SQLite may leave empty side files after a plain read.
    (await readdir(installation.store)).filter((name) => /-upgrade-.*(?:sqlite|json|pending)$/u.test(name)).sort();

  async function ok(
    session: Session,
    method: "GET" | "POST" | "PATCH" | "PUT" | "DELETE",
    url: string,
    payload?: object,
  ) {
    const response = await session.app.inject({
      method,
      url,
      headers: session.headers,
      ...(payload ? { payload } : {}),
    });
    expect(response.statusCode, `${url}: ${response.body}`).toBeLessThan(300);
    return response.statusCode === 204 ? undefined : response.json();
  }
  /** Binders with import history and a colour, and a registered deck with two revisions. */
  async function saveUserData(session: Session) {
    const binder = `/api/collection/named/collections/${fixture.ids.idA}`;
    for (let count = 0; count < 2; count++) {
      const reviewed = await ok(session, "POST", "/api/collection/named/import/preview", {
        csv: fixture.csvB,
        destination: { kind: "existing", collectionId: fixture.ids.idA },
      });
      await ok(session, "POST", "/api/collection/named/import/apply", {
        csv: fixture.csvB,
        destination: reviewed.destination,
        contentSha256: reviewed.preview.contentSha256,
        sourceContentSha256: reviewed.preview.sourceContentSha256,
        destinationReviewFingerprint: reviewed.destinationReviewFingerprint,
        expectedActiveSnapshotId: reviewed.expectedActiveSnapshotId,
        expectedCatalogReview: reviewed.expectedCatalogReview,
      });
    }
    await ok(session, "PATCH", binder, {
      displayName: "Alpha",
      expectedDisplayName: "Alpha",
      accentColor: "#F44336",
    });
    const { catalogReview } = await ok(session, "GET", "/api/decks");
    const { document, catalogReview: afterCreate } = await ok(session, "POST", "/api/decks", {
      title: "Kept through the update",
      expectedCatalogReview: catalogReview,
      initialEntry: {
        entryId: "10000000-0000-4000-8000-000000001919",
        board: "mainboard",
        quantity: 1,
        name: card.name,
        identity: { state: "known", oracleId: card.oracleId },
        printing: { state: "unlocked" },
      },
    });
    const { checks: _checks, ...changed } = structuredClone(document);
    changed.version.title = "Second revision";
    const { document: second } = await ok(session, "POST", `/api/decks/${document.deckId}/versions`, {
      document: changed,
      expectedActiveVersionId: document.version.versionId,
      expectedCatalogReview: afterCreate,
    });
    const request = {
      mode: "build",
      versionId: second.version.versionId,
      options: {
        collectionIds: [fixture.ids.idA],
        boards: ["commander", "companion", "mainboard"],
        includeBasicLands: true,
        useSpecifiedVersions: true,
        lookInOtherDecks: false,
        allowProxies: false,
        languages: null,
      },
    };
    const deck = `/api/decks/${document.deckId}/registered`;
    const plan = await ok(session, "POST", `${deck}/preview`, request);
    await ok(session, "POST", `${deck}/apply`, {
      ...request,
      fingerprint: plan.fingerprint,
      expectedCatalogReview: plan.catalogReview,
    });
    return document.deckId as string;
  }
  const wishlistUrl = `/api/wishlists/${wishlistFixtureIds.wishlist}`;
  async function seedWishlistList(session: Session) {
    const lease = await session.stores.reader.acquire();
    try {
      await session.stores.writer.apply(
        lease,
        prepareWishlistUserWrite(
          lease.connection,
          {
            type: "create",
            wishlistId: wishlistFixtureIds.wishlist,
            name: "Wishlist",
            accentColor: null,
            coverImage: null,
          },
          "2026-12-01T11:59:00.000Z",
        ),
      );
    } finally {
      lease.release();
    }
  }
  async function saveWishlist(session: Session) {
    const wishlist = await ok(session, "GET", wishlistUrl);
    await ok(session, "POST", `${wishlistUrl}/items`, {
      oracleId: card.oracleId,
      quantity: 3,
      expectedRevision: wishlist.revision,
      expectedCatalogReview: wishlist.catalogReview,
    });
  }
  /** What the previous version saved: three own copies with a printing and a note, and two foils a deck wanted; and a saved deck check. */
  function savePreviousRows(user: string, deckId: string) {
    const db = openDatabase(user).sqlite;
    try {
      db.pragma("recursive_triggers=ON");
      db.function("catalog_gate_authorized", { varargs: true }, () => 1);
      const [item, at] = ["80000000-0000-4000-8000-00000000000a", "2026-12-01T12:00:00.000Z"];
      db.transaction(() => {
        db.prepare("INSERT INTO wishlist_items VALUES (?,?,?,?,3,'printing',?,'any',NULL,'played is fine',?,?)").run(
          item,
          wishlistFixtureIds.wishlist,
          card.oracleId,
          card.name,
          fixture.printingId,
          at,
          at,
        );
        db.prepare("INSERT INTO wishlist_deck_wants VALUES (?,?,'Deck','v',2,'printing',?,'exact','foil',?)").run(
          ...[item, deckId, fixture.printingId, at],
        );
        db.prepare("UPDATE wishlists SET revision=2,updated_at=?").run(at);
        db.prepare(
          "INSERT INTO deck_version_checks (deck_id,version_id,validation_json) SELECT deck_id,active_version_id,'{}' FROM deck_heads",
        ).run();
      }).immediate();
    } finally {
      db.close();
    }
  }
  const previousWishlist = async (session: Session) => {
    const list = await ok(session, "GET", wishlistUrl);
    expect(list).toMatchObject({ name: "Wishlist", revision: 2, entries: 2, copies: 5 });
    expect(list.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ quantity: 3, printingId: fixture.printingId, finish: null, note: "played is fine" }),
        expect.objectContaining({ quantity: 2, printingId: fixture.printingId, finish: "foil", note: "" }),
      ]),
    );
  };
  async function markSigned(session: Session, user: string) {
    const db = openDatabase(user, { readonly: true }).sqlite;
    const head = db
      .prepare(
        "SELECT head.active_snapshot_id AS snapshot, member.inventory_lot_id AS lot FROM collection_source_heads head JOIN collection_snapshot_lots member ON member.snapshot_id=head.active_snapshot_id WHERE head.source_namespace=?",
      )
      .get(fixture.ids.nsA) as { snapshot: string; lot: string };
    db.close();
    return await session.app.inject({
      method: "POST",
      url: `/api/collection/named/collections/${fixture.ids.idA}/lots/${head.lot}/correction`,
      headers: session.headers,
      payload: {
        printingId: fixture.printingId,
        finish: "foil",
        expectedActiveSnapshotId: head.snapshot,
        signed: true,
        quantity: 7,
      },
    });
  }

  it("updates the previous version's store and keeps every row, a fallback, backups and card updates", async () => {
    const installation = await installPrevious();
    const original = join(installation.store, "user.sqlite");
    const originalCheckpoint = await selected(installation);
    const deckId = await start(
      installation,
      async (session) => {
        const id = await saveUserData(session);
        const refused = await markSigned(session, original);
        expect(refused.statusCode, refused.body).toBe(400);
        expect(refused.body).toContain("cannot record Signed");
        return id;
      },
      { previousApp: true },
    );
    savePreviousRows(original, deckId);
    const before = readRows(original);
    const kept = Object.fromEntries(
      Object.entries(before).filter(([table]) => !wishlistListsUpgradeTables.includes(table)),
    );
    for (const table of [
      "inventory_lots",
      "collection_snapshots",
      "deck_versions",
      "deck_entries",
      "deck_heads",
      "deck_version_checks",
      "registered_decks",
      "wishlist_items",
      "wishlist_deck_wants",
      "named_collection_presentations",
    ])
      expect(before[table]?.rows.length, table).toBeGreaterThan(0);
    const originalSha256 = await sha256File(original);

    // A failed update leaves the old file in use, unchanged.
    const points: string[] = [];
    const stopped = await update(installation, {
      fault(point) {
        points.push(point);
        if (point === "upgraded:wishlist-lists") throw new Error("injected stop");
      },
    });
    expect(points.filter((point) => point.startsWith("upgraded"))).toEqual([
      "upgraded:deck-format",
      "upgraded:lot-marks",
      "upgraded:rules-profile-formats",
      "upgraded:wishlist-lists",
    ]);
    expect(stopped.notice).toContain("Your saved data was not updated");
    expect(await selected(installation)).toEqual(originalCheckpoint);
    expect(await sha256File(original)).toBe(originalSha256);

    await start(installation, async (session) => {
      expect(session.app).toBeDefined();
      const user = await selectedUser(installation);
      expect(basename(user)).toMatch(/^user-upgrade-/u);
      expect(readRows(user, kept)).toEqual(kept);
      await previousWishlist(session);
      expect((await ok(session, "GET", `/api/decks/${deckId}`)).document.version.title).toBe("Second revision");
      const marked = await markSigned(session, user);
      expect(marked.statusCode, marked.body).toBe(200);
    });
    // The mark and the quantity of one save are both there after a restart; the rest stays unknown.
    await start(installation, async (session) => {
      const { items } = await ok(session, "GET", `/api/collection/named/collections/${fixture.ids.idA}?limit=60`);
      expect(items.filter((item: { signed: boolean | null }) => item.signed)).toEqual([
        expect.objectContaining({ quantity: 7, signed: true, altered: null, misprint: null }),
      ]);
    });
    expect(await sha256File(original)).toBe(originalSha256);
    expect(await sha256File(originalCheckpoint.path)).toBe(originalCheckpoint.sha256);

    // A current store is opened as it is: nothing new is written.
    const files = await upgradeFiles(installation);
    const current = await selected(installation);
    expect(await update(installation)).toEqual({ checkpoint: current.path, checkpointSha256: current.sha256 });
    expect(await upgradeFiles(installation)).toEqual(files);

    const trade = await start(installation, async (session) => {
      const created = tradeSchema.parse(await ok(session, "POST", "/api/trades", {}));
      return tradeSchema.parse(
        await ok(session, "PUT", `/api/trades/${created.id}`, {
          expectedRevision: created.revision,
          name: "Offline swap",
          give: {
            rows: [
              {
                printingId: "20000000-0000-4000-8000-000000000099",
                finish: "etched",
                quantity: 3,
                customPriceCents: 175,
                cardName: "Retired printing",
                setCode: "tst",
                collectorNumber: "1",
              },
            ],
            cashCents: null,
          },
          get: { rows: [], cashCents: 50 },
        }),
      );
    });
    expect(trade).toMatchObject({ name: "Offline swap", revision: 1 });

    // Backup and restore of the updated store.
    const user = await selectedUser(installation);
    const saved = readRows(user);
    expect(saved.inventory_lots?.rows).toContainEqual(expect.objectContaining({ signed: 1, altered: null }));
    const handle = await readProductionApplicationHandle(current.path, current.sha256);
    const backupDirectory = join(dirname(installation.store), "backups", "after");
    const destinationDirectory = join(dirname(installation.store), "restored");
    await createProductionCompositionBackup({ ...handle, destinationDirectory: backupDirectory });
    await restoreProductionCompositionBackup({ ...handle, backupDirectory, destinationDirectory });
    const restored = readRows(join(destinationDirectory, "user.sqlite"), saved);
    for (const table of ["inventory_lots", "deck_versions", "registered_decks", "wishlists", "wishlist_items"])
      expect(restored[table], table).toEqual(saved[table]);
    expect(restored.trades?.rows).toHaveLength(1);
    expect(restored.trades).toEqual(saved.trades);
    const restoredCheckpoint = join(destinationDirectory, "restoration.json");
    const restoredHandle = await readProductionApplicationHandle(
      restoredCheckpoint,
      await sha256File(restoredCheckpoint),
    );
    (await openProductionApplicationStores(restoredHandle)).close();
    const emptyDirectory = join(dirname(installation.store), "restored-empty");
    await restoreProductionCompositionBackupAsEmptyUser({
      backupDirectory,
      backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")),
      destinationDirectory: emptyDirectory,
    });
    expect(readRows(join(emptyDirectory, "user.sqlite")).trades?.rows).toEqual([]);

    // A real card update from the authored archive, on the updated store.
    const archive = join(fixture.root, "fixture.gz");
    const candidate = {
      kind: "permitted-scryfall-archive" as const,
      directory: join(installation.store, "components", "authored"),
      generationId: "authored",
      compressedFilePath: archive,
      compressedSha256: await sha256File(archive),
      retrievedAt: "2026-09-28T00:00:00.000Z",
      minimumRecords: 1,
      bulkItem: {
        id: "40000000-0000-4000-8000-000000000001",
        type: "all_cards",
        name: "Offline fixture",
        updated_at: "2026-09-28T00:00:00.000Z",
        compressed_size: (await stat(archive)).size,
        jsonl_download_uri: "https://data.scryfall.io/never-requested-fixture.gz",
      },
    };
    const refreshed = await start(
      installation,
      async ({ stores }) => {
        const previous = (await stores.runtimeMaintenance.status()).active!.snapshotId;
        await stores.runtimeMaintenance.refresh({});
        const active = (await stores.runtimeMaintenance.status()).active!.snapshotId;
        expect(active).not.toBe(previous);
        return active;
      },
      { refresh: { candidate } },
    );
    await start(installation, async (session) => {
      expect((await session.stores.runtimeMaintenance.status()).active!.snapshotId).toBe(refreshed);
      await previousWishlist(session);
      expect(await ok(session, "GET", `/api/trades/${trade.id}`)).toEqual(trade);
    });
    expect(await selected(installation)).toEqual(current);

    // Rollback: the fallback opens by the path the previous version used, with its own rows.
    await select(installation, originalCheckpoint.path);
    await start(
      installation,
      async (session) => {
        expect((await ok(session, "GET", `/api/decks/${deckId}`)).document.version.title).toBe("Second revision");
      },
      { previousApp: true },
    );
    expect(readRows(original)).toEqual(before);
    // The newer version may update it again; the set with later work in it is never treated as leftover.
    await start(installation, async () => undefined);
    expect(await readdir(installation.store)).toContain(basename(user));
  }, 240_000);

  it("adds only trades to an older installed store and restores a backup made before trades", async () => {
    const installation = await install();
    await update(installation);
    await downgrade(installation, (db) => db.exec("DROP TABLE IF EXISTS trades"));
    const pinned = await selected(installation);
    const oldUser = await selectedUser(installation);
    const before = readRows(oldUser);
    const hash = await sha256File(oldUser);
    const root = dirname(installation.store);
    const backupDirectory = join(root, "backups", "before-trades");
    const previous = await readProductionApplicationHandle(pinned.path, pinned.sha256);
    await createProductionCompositionBackup({ ...previous, destinationDirectory: backupDirectory });

    const faults: string[] = [];
    const interrupted = await update(installation, {
      fault(point) {
        if (point === "upgraded:trades") {
          faults.push(point);
          throw new Error("injected trades upgrade stop");
        }
      },
    });
    expect(faults).toEqual(["upgraded:trades"]);
    expect(interrupted.notice).toContain("Your saved data was not updated");
    expect(await selected(installation)).toEqual(pinned);
    expect(await sha256File(oldUser)).toBe(hash);
    await opens(installation);
    expect(await selected(installation)).toEqual(pinned);

    await start(installation, async (session) => {
      const rows = readRows(await selectedUser(installation));
      expect(rows).toEqual({
        ...before,
        trades: { columns: ["id", "name", "revision", "created_at", "updated_at", "sides_json"], rows: [] },
      });
      expect(await ok(session, "GET", "/api/trades")).toEqual({ trades: [] });
    });

    const restored: Installation = {
      ...installation,
      store: join(root, "restored-before-trades"),
      selection: join(root, "restored-selection.json"),
    };
    restored.environment = { MTG_TOOL_APPLICATION_SELECTION: restored.selection };
    const backupManifestSha256 = await sha256File(join(backupDirectory, "backup.json"));
    await restoreProductionCompositionBackupFromBundle({
      backupDirectory,
      backupManifestSha256,
      destinationDirectory: restored.store,
    });
    await select(restored, join(restored.store, "restoration.json"));
    const db = openDatabase(await selectedUser(restored), { readonly: true });
    try {
      expect(hasTradesTable(db.sqlite)).toBe(false);
    } finally {
      db.close();
    }
    await start(restored, async (session) => {
      expect(await ok(session, "GET", "/api/trades")).toEqual({ trades: [] });
    });

    const upgradedDirectory = join(root, "restored-with-trades-upgrade");
    const upgraded = await restoreProductionCompositionBackup({
      ...previous,
      backupDirectory,
      destinationDirectory: upgradedDirectory,
      tradesUpgrade: { backupManifestSha256 },
    });
    expect(upgraded.upgrade).toMatchObject({ format: "mtg-tool-trades-upgrade-v1" });
    expect(readRows(join(upgradedDirectory, "user.sqlite")).trades?.rows).toEqual([]);
  }, 120_000);

  it("lets the rules tables hold every format and keeps the Commander profile, its decks and older backups", async () => {
    const installation = await install();
    await update(installation);
    await start(installation, async (session) => {
      await seedWishlistList(session);
    });
    await downgrade(installation, narrowRulesProfileFormats);
    const old = await selected(installation);
    const oldUser = await selectedUser(installation);
    const formats = (path: string) => {
      const db = openDatabase(path, { readonly: true }).sqlite;
      try {
        return hasRulesProfileFormats(db);
      } finally {
        db.close();
      }
    };
    /** What the app says about the saved deck's rules, and the profile it reads them from. */
    const rules = async ({ stores }: Session, deckId: string) => {
      const lease = await stores.reader.acquire();
      try {
        const legality = evaluateCommanderDeckLegality(lease.connection, { deckId });
        expect(legality.state, JSON.stringify(legality)).toBe("evaluated");
        return { legality, profile: getActiveCommanderRulesProfile(lease.connection) };
      } finally {
        lease.release();
      }
    };
    const [deckId, before] = await start(
      installation,
      async (session) => {
        const id = await saveUserData(session);
        await saveWishlist(session);
        return [id, await rules(session, id)] as const;
      },
      { previousApp: true },
    );
    expect(before.profile?.profile.profileId).toBe("fixture-profile");
    expect(formats(oldUser)).toBe(false);
    const rows = readRows(oldUser);
    const backupDirectory = join(dirname(installation.store), "backups", "before");
    await createProductionCompositionBackup({
      ...(await readProductionApplicationHandle(old.path, old.sha256)),
      destinationDirectory: backupDirectory,
    });

    // A failed update leaves the old file in use, unchanged.
    const oldSha256 = await sha256File(oldUser);
    const stopped = await update(installation, {
      fault(point) {
        if (point === "upgraded:rules-profile-formats") throw new Error("injected stop");
      },
    });
    expect(stopped.notice).toContain("Your saved data was not updated");
    expect(await selected(installation)).toEqual(old);
    expect(await sha256File(oldUser)).toBe(oldSha256);

    const points: string[] = [];
    await start(
      installation,
      async (session) => {
        expect(await rules(session, deckId)).toEqual(before);
        expect(readRows(await selectedUser(installation))).toEqual(rows);
      },
      { seams: { fault: (point) => void points.push(point) } },
    );
    expect(points.filter((point) => point.startsWith("upgraded:"))).toEqual(["upgraded:rules-profile-formats"]);
    expect(formats(await selectedUser(installation))).toBe(true);
    const current = await selected(installation);
    expect(await update(installation)).toEqual({ checkpoint: current.path, checkpointSha256: current.sha256 });

    // The backup from before the update restores as it was, opens, and is then updated like any older store.
    const restored: Installation = { ...installation, store: join(dirname(installation.store), "restored-before") };
    await restoreProductionCompositionBackupFromBundle({
      backupDirectory,
      backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")),
      destinationDirectory: restored.store,
    });
    await select(restored, join(restored.store, "restoration.json"));
    expect(formats(await selectedUser(restored))).toBe(false);
    const sameRules = async (session: Session) => expect(await rules(session, deckId)).toEqual(before);
    await start(restored, sameRules, { previousApp: true });
    await start(restored, sameRules);
    expect(formats(await selectedUser(restored))).toBe(true);
  }, 240_000);

  it("runs several updates in one start and answers what was unavailable", async () => {
    const installation = await install();
    const before = readRows(join(installation.store, "user.sqlite"));
    await start(installation, async ({ app }) => expect((await app.inject("/api/wishlists")).statusCode).toBe(503), {
      previousApp: true,
    });
    await start(installation, async (session) => {
      expect((await ok(session, "GET", "/api/wishlists")).wishlists).toEqual([]);
      expect((await session.app.inject("/api/health")).headers["x-mtg-tool-saved-data-notice"]).toBeUndefined();
      expect(readRows(await selectedUser(installation), before)).toEqual(before);
      await seedWishlistList(session);
      await saveUserData(session);
      await saveWishlist(session);
      expect((await markSigned(session, await selectedUser(installation))).statusCode).toBe(200);
    });
    // The last wishlist can go, and the app starts without one.
    await start(installation, async (session) => {
      const { revision, catalogReview } = await ok(session, "GET", wishlistUrl);
      await ok(session, "DELETE", wishlistUrl, { expectedRevision: revision, expectedCatalogReview: catalogReview });
    });
    await start(installation, async (session) => {
      expect((await ok(session, "GET", "/api/wishlists")).wishlists).toEqual([]);
      const { catalogReview } = await ok(session, "GET", "/api/wishlists");
      await ok(session, "POST", "/api/wishlists", { name: "Again", expectedCatalogReview: catalogReview });
    });
  }, 120_000);

  it("keeps exactly one fallback, and removes the older one only after the new set opened", async () => {
    const installation = await install();
    const names = async () => (await readdir(installation.store)).filter((name) => /\.(?:sqlite|json)$/u.test(name));
    await start(installation, async () => undefined);
    const first = await selected(installation);
    expect(await names()).toEqual(expect.arrayContaining(["user.sqlite", "restoration.json"]));
    await removeNewestUpgrades(installation);
    const firstUser = await selectedUser(installation);
    await update(installation);
    expect(await names()).toEqual(expect.arrayContaining(["user.sqlite", "restoration.json", basename(firstUser)]));
    await start(installation, async () => undefined);
    const kept = await names();
    expect(kept).not.toContain("user.sqlite");
    expect(kept).not.toContain("restoration.json");
    expect((await upgradeFiles(installation)).sort()).toEqual(
      [
        basename(first.path),
        basename(firstUser),
        basename((await selected(installation)).path),
        basename(await selectedUser(installation)),
      ].sort(),
    );
    await select(installation, first.path);
    await opens(installation);
  }, 120_000);

  it("keeps the old set usable after a stop at any step, and the next start cleans up and finishes", async () => {
    const installation = await install();
    const original = join(installation.store, "user.sqlite");
    const before = readRows(original);
    const originalSha256 = await sha256File(original);
    const pinned = await selected(installation);
    // Not this feature's name: it must survive every clean-up.
    const foreign = "user-upgrade-notes.sqlite";
    await writeFile(join(installation.store, foreign), "kept");
    const points: string[] = [];
    for (const last of [
      "copied",
      "upgraded:wishlist",
      "upgraded:deck-format",
      "upgraded:lot-proxy",
      "upgraded:deck-entry-category",
      "upgraded:deck-version-tokens",
      "upgraded:deck-version-checks",
      "upgraded:lot-marks",
      "upgraded:rules-profile-formats",
      "upgraded",
      "checkpoint-written",
      "before-switch",
    ]) {
      points.length = 0;
      // Each try starts from what the stop before it left behind.
      const stopped = await update(installation, {
        fault(point) {
          points.push(point);
          if (point === last) throw new Error("injected stop");
        },
      });
      expect(points.at(-1)).toBe(last);
      expect(stopped, last).toEqual({
        checkpoint: pinned.path,
        checkpointSha256: pinned.sha256,
        notice: expect.stringContaining("Your saved data was not updated"),
      });
      expect(await selected(installation), last).toEqual(pinned);
      expect(await sha256File(original), last).toBe(originalSha256);
      const leftover = (await upgradeFiles(installation)).filter(
        (name) => name !== foreign && name.endsWith(".sqlite"),
      );
      expect(leftover, last).toHaveLength(1);
    }
    await opens(installation);

    const switched = await update(installation, {
      fault(point) {
        if (point === "after-switch") throw new Error("injected stop");
      },
    });
    expect(switched).toEqual({
      checkpoint: (await selected(installation)).path,
      checkpointSha256: (await selected(installation)).sha256,
    });
    expect(switched.checkpoint).not.toBe(pinned.path);
    await start(installation, async (session) => void (await ok(session, "GET", "/api/wishlists")));
    const user = await selectedUser(installation);
    expect(readRows(user, before)).toEqual(before);
    expect(await sha256File(original)).toBe(originalSha256);
    expect(await upgradeFiles(installation)).toEqual([basename(switched.checkpoint), basename(user), foreign].sort());
  }, 240_000);

  it("keeps the old set when an update changes a saved row or the copy is damaged", async () => {
    const installation = await install();
    const pinned = await selected(installation);
    const original = join(installation.store, "user.sqlite");
    const originalSha256 = await sha256File(original);
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    onTestFinished(() => log.mockRestore());
    const faults: Record<string, (path: string) => Promise<void>> = {
      async "An upgrade changed saved rows in "(path) {
        const db = openDatabase(path).sqlite;
        db.pragma("recursive_triggers=ON");
        db.function("catalog_gate_authorized", { varargs: true }, () => 1);
        expect(
          db.prepare("UPDATE collection_sources SET updated_at='2020-01-01T00:00:00.000Z'").run().changes,
        ).toBeGreaterThan(0);
        db.close();
      },
      async "Saved-data copy differs from its source"(path) {
        const bytes = await readFile(path);
        bytes.fill(0xff, bytes.length - 64);
        await writeFile(path, bytes);
      },
    };
    for (const [index, [reason, damage]] of Object.entries(faults).entries()) {
      const stop = ["upgraded:wishlist", "copied"][index];
      const result = await update(installation, {
        fault: (point, path) => (point === stop ? damage(path) : undefined),
      });
      expect(result.notice, reason).toContain("the update could not be completed");
      expect(String(log.mock.lastCall?.[1])).toContain(reason);
      expect(await selected(installation)).toEqual(pinned);
      expect(await sha256File(original)).toBe(originalSha256);
    }
    await opens(installation);
  }, 120_000);

  it("says so and writes nothing when the disk is too full", async () => {
    const installation = await install();
    const pinned = await selected(installation);
    await start(
      installation,
      async ({ app }) => {
        const health = await app.inject("/api/health");
        expect(health.headers["x-mtg-tool-saved-data-notice"]).toBe(
          "Your saved data was not updated for this version because there is not enough free disk space, but it is safe and everything else still works.",
        );
        expect((await app.inject("/api/decks")).statusCode).toBe(200);
      },
      {
        seams: {
          capacity: async () => {
            throw new InsufficientConversionCapacityError({
              requiredAdditionalBytes: "2",
              availableBytes: "1",
            } as never);
          },
        },
      },
    );
    expect(await selected(installation)).toEqual(pinned);
    expect(await upgradeFiles(installation)).toEqual([]);
  }, 60_000);

  it("refuses a store from a newer app before writing, whether or not it also looks older", async () => {
    for (const older of [false, true]) {
      const installation = await install();
      if (!older) await update(installation);
      const db = openDatabase(await selectedUser(installation)).sqlite;
      db.exec("CREATE TABLE from_a_newer_app (id TEXT PRIMARY KEY)");
      const schemaSha256 = catalogSchemaSha256(db);
      db.close();
      const { path } = await selected(installation);
      const checkpoint = JSON.parse(await readFile(path, "utf8"));
      await writeFile(path, JSON.stringify({ ...checkpoint, controls: { ...checkpoint.controls, schemaSha256 } }));
      await select(installation, path);
      const files = await upgradeFiles(installation);
      const pinned = await selected(installation);
      const user = await sha256File(await selectedUser(installation));
      expect(await update(installation)).toEqual({ checkpoint: pinned.path, checkpointSha256: pinned.sha256 });
      await expect(opens(installation)).rejects.toThrow();
      expect(await selected(installation)).toEqual(pinned);
      expect(await upgradeFiles(installation)).toEqual(files);
      expect(await sha256File(await selectedUser(installation))).toBe(user);
    }
  }, 60_000);

  it("lets only one of two starts update", async () => {
    const installation = await install();
    const launched = await selected(installation);
    let second: unknown;
    const first = await update(installation, {
      async fault(point) {
        if (point !== "copied") return;
        second = await update(installation, { lockTimeoutMs: 50 }).catch((error: unknown) => error);
      },
    });
    expect(second).toBeInstanceOf(Error);
    expect((second as Error).message).toContain("still updating your saved data");
    expect(first.notice).toBeUndefined();
    // A start that read the selection before the switch opens the updated set, not the old one.
    const late = await update(installation, { checkpoint: launched.path, checkpointSha256: launched.sha256 });
    expect(late).toEqual({ checkpoint: first.checkpoint, checkpointSha256: first.checkpointSha256 });
    expect(await upgradeFiles(installation)).toHaveLength(2);
  }, 60_000);
});
