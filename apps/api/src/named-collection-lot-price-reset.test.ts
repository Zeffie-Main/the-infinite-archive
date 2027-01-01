import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  namedCollectionLotPriceResetPreviewSchema,
  namedCollectionLotPriceResetResponseSchema,
} from "@mtg-tool/shared";
import {
  type CatalogUserWritePlan,
  createEmptyNamedCollection,
  type DatabaseConnection,
  getCurrentCollectionLots,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import Fastify, { type FastifyInstance, type InjectOptions } from "fastify";
import {
  openProductionApplicationStores,
  readProductionApplicationHandle,
} from "../../../packages/data/scripts/catalog-production-application.js";
import {
  createProductionCompositionBackup,
  restoreProductionCompositionBackup,
} from "../../../packages/data/scripts/catalog-production-composition-backup.js";
import { createNamedCollectionFixture } from "../../../packages/data/scripts/named-collection-api-fixture.js";
import { sha256File } from "../../../packages/data/src/backup.js";
import { buildApp } from "./app.js";
import { registerNamedCollectionRoutes } from "./routes/named-collections.js";

const childFlag = "--authored-price-reset-child";
const printingId = "20000000-0000-4000-8000-000000000001";

function seedKnownPrice(sqlite: { prepare(sql: string): { run(...parameters: unknown[]): unknown } }) {
  const activeSource = (
    sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'") as {
      pluck(): { get(): string };
    }
  )
    .pluck()
    .get();
  sqlite
    .prepare(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
        provider, basis, availability_state, availability_reason, observed_at, source_snapshot_id
      ) VALUES (?, 'foil', NULL, 'USD', '7.0000', 'known', NULL, 'scryfall', 'daily-estimate',
        'unknown', 'not-provided', '2026-10-10T00:00:00.000Z', ?)
    `)
    .run(printingId, activeSource);
}

async function runChild() {
  let fixture: Awaited<ReturnType<typeof createNamedCollectionFixture>> | undefined;
  let app: FastifyInstance | undefined;
  let stores: Awaited<ReturnType<typeof openProductionApplicationStores>> | undefined;
  try {
    fixture = await createNamedCollectionFixture({ seedOriginal: seedKnownPrice });
    const oldHandle = await readProductionApplicationHandle(
      fixture.paths.namedCheckpoint,
      fixture.pins.namedCheckpoint,
    );
    const backupDirectory = join(fixture.root, "price-reset-backup");
    const destinationDirectory = join(fixture.root, "price-reset-upgrade");
    await createProductionCompositionBackup({ ...oldHandle, destinationDirectory: backupDirectory });
    await restoreProductionCompositionBackup({
      ...oldHandle,
      backupDirectory,
      destinationDirectory,
      inventoryLotProxyUpgrade: { backupManifestSha256: await sha256File(join(backupDirectory, "backup.json")) },
    });
    const checkpoint = join(destinationDirectory, "restoration.json");
    stores = await openProductionApplicationStores(
      await readProductionApplicationHandle(checkpoint, await sha256File(checkpoint)),
    );
    app = await buildApp({
      catalogDatabasePath: false,
      catalogReadStore: stores.reader,
      catalogWriteStore: stores.writer,
      serveWeb: false,
      imageCacheDirectory: false,
    });
    const health = await app.inject({ url: "/api/health" });
    assert.equal(health.statusCode, 200, health.body);
    const headers = {
      host: "127.0.0.1:4310",
      origin: "http://127.0.0.1:4311",
      "x-mtg-tool-write-token": health.json().writeToken as string,
    };
    const request = async (status: number, options: InjectOptions) => {
      const response = await app!.inject({ ...options, headers });
      assert.equal(response.statusCode, status, `${options.url}: ${response.body}`);
      assert.equal(response.headers["cache-control"], "no-store");
      return response;
    };
    const collectionId = fixture.ids.idA;
    const binderUrl = `/api/collection/named/collections/${collectionId}`;
    const previewUrl = `${binderUrl}/reset-prices/preview`;
    const applyUrl = `${binderUrl}/reset-prices/apply`;
    const loadPreview = async (mode: "today" | "clear") =>
      namedCollectionLotPriceResetPreviewSchema.parse(
        (
          await request(200, {
            method: "POST",
            url: previewUrl,
            payload: { mode },
          })
        ).json(),
      );
    const missingToken = await app.inject({
      method: "POST",
      url: previewUrl,
      payload: { mode: "today" },
      headers: { host: headers.host, origin: headers.origin },
    });
    assert.equal(missingToken.statusCode, 403);
    async function importCopies(csv: string) {
      const preview = (
        await request(200, {
          method: "POST",
          url: "/api/collection/named/import/preview",
          payload: { csv, destination: { kind: "existing", collectionId } },
        })
      ).json();
      await request(200, {
        method: "POST",
        url: "/api/collection/named/import/apply",
        payload: {
          csv,
          destination: preview.destination,
          contentSha256: preview.preview.contentSha256,
          sourceContentSha256: preview.preview.sourceContentSha256,
          destinationReviewFingerprint: preview.destinationReviewFingerprint,
          expectedActiveSnapshotId: preview.expectedActiveSnapshotId,
          expectedCatalogReview: preview.expectedCatalogReview,
        },
      });
    }
    await importCopies(fixture.csvA);
    const todayPreview = await loadPreview("today");
    assert.equal(todayPreview.mode, "today");
    assert.equal(todayPreview.changedLots, 1);
    assert.equal(todayPreview.changedCopies, 2);
    assert.equal(todayPreview.alreadySameCopies, 0);
    assert.equal(todayPreview.withoutPriceCopies, 0);
    assert.equal(todayPreview.totalBefore, "0");
    assert.equal(todayPreview.totalAfter, "14");

    const forged = await request(409, {
      method: "POST",
      url: applyUrl,
      payload: { ...todayPreview.review, expectedReviewHash: "0".repeat(64) },
    });
    assert.equal(forged.json().code, "named-collection-lot-merge-stale");
    const missingApplyToken = await app.inject({
      method: "POST",
      url: applyUrl,
      payload: todayPreview.review,
      headers: { host: headers.host, origin: headers.origin },
    });
    assert.equal(missingApplyToken.statusCode, 403);

    // A binder changed after preview is stale too.
    await importCopies(fixture.csvA);
    await request(409, { method: "POST", url: applyUrl, payload: todayPreview.review });
    const bothPreview = await loadPreview("today");
    assert.equal(bothPreview.changedLots, 2);
    assert.equal(bothPreview.changedCopies, 4);
    assert.equal(bothPreview.totalAfter, "28");
    const resetToday = namedCollectionLotPriceResetResponseSchema.parse(
      (await request(200, { method: "POST", url: applyUrl, payload: bothPreview.review })).json(),
    );
    assert.equal(resetToday.changedLots, 2);
    assert.equal(resetToday.changedCopies, 4);
    assert.notEqual(resetToday.snapshotId, bothPreview.review.expectedActiveSnapshotId);
    assert.equal(
      (await request(200, { url: `${binderUrl}/export.txt` })).body,
      "2 Fixture Dawn // Fixture Dusk\r\n2 Fixture Dawn // Fixture Dusk\r\n",
    );
    const lease = await stores.reader.acquire();
    try {
      const rows = lease.connection.sqlite
        .prepare(`
          SELECT lot.purchase_price_amount AS amount, lot.purchase_price_currency AS currency
          FROM collection_source_heads head
          JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
          JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
          WHERE head.source_namespace = ? ORDER BY lot.id
        `)
        .all(fixture.ids.nsA) as Array<{ amount: string | null; currency: string | null }>;
      assert.deepEqual(
        rows,
        Array.from({ length: 2 }, () => ({ amount: "7", currency: "USD" })),
      );
    } finally {
      lease.release();
    }
    const alreadyPreview = await loadPreview("today");
    assert.equal(alreadyPreview.changedLots, 0);
    assert.equal(alreadyPreview.alreadySameCopies, 4);
    assert.equal(alreadyPreview.totalBefore, "28");
    assert.equal(alreadyPreview.totalAfter, "28");
    await request(400, { method: "POST", url: applyUrl, payload: alreadyPreview.review });

    const clearPreview = await loadPreview("clear");
    assert.equal(clearPreview.mode, "clear");
    assert.equal(clearPreview.changedLots, 2);
    assert.equal(clearPreview.changedCopies, 4);
    assert.equal(clearPreview.alreadySameCopies, 0);
    assert.equal(clearPreview.totalBefore, "28");
    assert.equal(clearPreview.totalAfter, "0");
    const cleared = namedCollectionLotPriceResetResponseSchema.parse(
      (await request(200, { method: "POST", url: applyUrl, payload: clearPreview.review })).json(),
    );
    assert.equal(cleared.changedLots, 2);
    assert.equal(cleared.changedCopies, 4);
    const clearedLease = await stores.reader.acquire();
    try {
      assert.deepEqual(
        clearedLease.connection.sqlite
          .prepare(`
            SELECT lot.purchase_price_amount AS amount, lot.purchase_price_currency AS currency
            FROM collection_source_heads head
            JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
            JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
            WHERE head.source_namespace = ?
          `)
          .all(fixture.ids.nsA),
        [
          { amount: null, currency: null },
          { amount: null, currency: null },
        ],
      );
    } finally {
      clearedLease.release();
    }
    assert.equal(
      (await request(200, { url: `${binderUrl}/export.txt` })).body,
      "2 Fixture Dawn // Fixture Dusk\r\n2 Fixture Dawn // Fixture Dusk\r\n",
    );
    await request(409, { method: "POST", url: applyUrl, payload: bothPreview.review });
    const other = await fixture.sourceState(fixture.ids.nsB);
    assert.equal(other.lots.length, 0);
    const replay = await request(409, { method: "POST", url: applyUrl, payload: clearPreview.review });
    assert.equal(replay.json().code, "named-collection-lot-merge-stale");
  } finally {
    await app?.close();
    stores?.close();
    await fixture?.dispose();
  }
}

if (process.argv.includes(childFlag)) {
  await runChild().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.stack : String(error)}\n`);
    process.exitCode = 1;
  });
} else {
  const { afterEach, beforeEach, describe, expect, it } = await import("vitest");
  const at = "2026-12-01T10:00:00.000Z";
  let root: string;
  let user: DatabaseConnection;
  let catalog: DatabaseConnection;
  let app: FastifyInstance;
  const source = {
    displayName: "Alpha",
    collectionId: randomUUID(),
    sourceNamespace: `collection-${randomUUID()}`,
    snapshotId: randomUUID(),
    createdAt: at,
  };
  const lotId = "30000000-0000-4000-8000-000000000001";
  const buildRoutes = async () => {
    const routes = Fastify({ logger: false });
    registerNamedCollectionRoutes(routes, {
      catalog,
      catalogForRequest: () => catalog,
      catalogReviewForRequest: () => ({
        version: 1,
        storeId: randomUUID(),
        generationId: randomUUID(),
        dependencySetId: "c".repeat(64),
        activationSequence: "1",
        referenceEpoch: "2",
        gateRevision: "0",
        sourceSnapshotId: randomUUID(),
      }),
      applyCatalogUserWrite: async <T>(_request: unknown, _review: unknown, plan: CatalogUserWritePlan<T>) =>
        user.sqlite.transaction(() => plan.apply(user)).immediate() as T,
      now: () => new Date("2026-12-01T12:00:00.000Z"),
    });
    await routes.ready();
    return routes;
  };
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), "mtg-price-reset-route-"));
    const path = join(root, "store.sqlite");
    user = openDatabase(path);
    migrateDatabase(user);
    const db = user.sqlite;
    db.pragma("recursive_triggers=ON");
    db.transaction(() => {
      db.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(db);
      installRegisteredDeckSchema(db);
      createEmptyNamedCollection(db, source);
      db.exec(`
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status)
        VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known', '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('10000000-0000-4000-8000-000000000001', 'Fixture Card', 'normal', '[]', 1, 'catalog');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
        VALUES ('${printingId}', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card', 'tst', 'Test Set', '1',
          'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
        INSERT INTO printing_finishes VALUES ('${printingId}', 'foil');
        INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state,
          amount_reason, provider, basis, availability_state, availability_reason, observed_at, source_snapshot_id)
        VALUES ('${printingId}', 'foil', NULL, 'USD', '3.5000', 'known', NULL, 'scryfall', 'daily-estimate',
          'unknown', 'not-provided', '2026-10-10T00:00:00.000Z', 'catalog');
        INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, purchase_price_amount, purchase_price_currency, acquired_at, created_at)
        VALUES ('${lotId}', '10000000-0000-4000-8000-000000000001', '${printingId}', 'foil', 'near_mint', 'en', 3,
          'manual', '${source.sourceNamespace}', '1.00', 'USD', '${at}', '${at}');
        INSERT INTO collection_snapshot_lots VALUES ('${source.snapshotId}', '${lotId}');
      `);
    })();
    catalog = openDatabase(path, { readonly: true, fileMustExist: true });
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    app = await buildRoutes();
  });
  afterEach(async () => {
    await app.close();
    catalog.close();
    user.close();
    await rm(root, { recursive: true, force: true });
  });

  it("resets and clears paid prices through the plain combined store", async () => {
    const previewUrl = `/api/collection/named/collections/${source.collectionId}/reset-prices/preview`;
    const applyUrl = `/api/collection/named/collections/${source.collectionId}/reset-prices/apply`;
    const today = namedCollectionLotPriceResetPreviewSchema.parse(
      (await app.inject({ method: "POST", url: previewUrl, payload: { mode: "today" } })).json(),
    );
    expect(today).toMatchObject({
      mode: "today",
      changedLots: 1,
      changedCopies: 3,
      alreadySameCopies: 0,
      withoutPriceCopies: 0,
      totalBefore: "3",
      totalAfter: "10.5",
    });
    const applied = namedCollectionLotPriceResetResponseSchema.parse(
      (await app.inject({ method: "POST", url: applyUrl, payload: today.review })).json(),
    );
    expect(applied).toMatchObject({ collectionId: source.collectionId, changedLots: 1, changedCopies: 3 });
    expect(getCurrentCollectionLots(user, source.sourceNamespace)[0]).toMatchObject({
      purchasePriceAmount: "3.5",
      purchasePriceCurrency: "USD",
    });
    const clear = namedCollectionLotPriceResetPreviewSchema.parse(
      (await app.inject({ method: "POST", url: previewUrl, payload: { mode: "clear" } })).json(),
    );
    expect(clear).toMatchObject({
      mode: "clear",
      changedLots: 1,
      changedCopies: 3,
      totalBefore: "10.5",
      totalAfter: "0",
    });
    const cleared = namedCollectionLotPriceResetResponseSchema.parse(
      (await app.inject({ method: "POST", url: applyUrl, payload: clear.review })).json(),
    );
    expect(cleared).toMatchObject({ collectionId: source.collectionId, changedLots: 1, changedCopies: 3 });
    expect(getCurrentCollectionLots(user, source.sourceNamespace)[0]).not.toHaveProperty("purchasePriceAmount");
    const stale = await app.inject({ method: "POST", url: applyUrl, payload: today.review });
    expect(stale.statusCode).toBe(409);
    expect(applied.snapshotId).not.toBe(today.review.expectedActiveSnapshotId);
  });

  it.skipIf(process.platform !== "win32" || process.arch !== "x64")(
    "resets and clears paid prices through the guarded production store",
    () => {
      const child = spawnSync(process.execPath, ["--import", "tsx", fileURLToPath(import.meta.url), childFlag], {
        env: { ...process.env, SQLITE_USE_URI: "1" },
        windowsHide: true,
        encoding: "utf8",
        timeout: 180_000,
      });
      expect(child.status, child.stderr || child.stdout || child.error?.message).toBe(0);
    },
    200_000,
  );
}
