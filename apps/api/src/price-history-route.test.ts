import { afterEach, describe, expect, it } from "vitest";
import Fastify, { type FastifyInstance } from "fastify";
import {
  capturePriceHistory,
  createEmptyNamedCollection,
  type DatabaseConnection,
  installNamedCollectionSchema,
  migrateDatabase,
  openDatabase,
  openPriceHistory,
} from "@mtg-tool/data";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  configureCollectionReaderFixture,
  createApplicationReaderFixture,
} from "../../../packages/data/scripts/catalog-application-reader-fixture.js";
import { createSyntheticCatalogReadStore } from "../../../packages/data/scripts/catalog-application-readers.js";
import { buildApp } from "./app.js";
import { registerPriceHistoryRoutes } from "./routes/price-history.js";

const PRINTING = "20000000-0000-4000-8000-000000000001";
const SECOND_PRINTING = "20000000-0000-4000-8000-000000000002";
const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" };
let app: FastifyInstance | undefined;
let directory: string | undefined;
let closeFixture: (() => void) | undefined;

afterEach(async () => {
  await app?.close();
  app = undefined;
  closeFixture?.();
  closeFixture = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function start(seed: boolean) {
  directory = await mkdtemp(join(tmpdir(), "mtg-tool-price-history-"));
  if (seed) {
    const history = openPriceHistory(join(directory, "price-history.sqlite"));
    for (const [day, amount] of [
      ["2026-10-01", "1.00"],
      ["2026-10-02", "1.25"],
    ] as const) {
      capturePriceHistory(history, {
        day,
        capturedAt: `${day}T06:00:00Z`,
        sourceSnapshotId: null,
        observations: [{ printingId: PRINTING, finish: "foil", currency: "USD", amount }],
      });
    }
    history.close();
  }
  app = await buildApp({
    serveWeb: false,
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    imageCacheDirectory: false,
    catalogWorkingDirectory: join(directory, "ingestion"),
  });
}

async function startComposed(seed: boolean, withPath = true) {
  directory = await mkdtemp(join(tmpdir(), "mtg-tool-price-history-"));
  const fixture = await createApplicationReaderFixture(
    join(directory, "case"),
    false,
    configureCollectionReaderFixture,
  );
  closeFixture = () => {
    if (fixture.db.open) fixture.db.close();
  };
  const priceHistoryPath = join(directory, "price-history.sqlite");
  if (withPath && seed) {
    const history = openPriceHistory(priceHistoryPath);
    for (const [day, etched, nonfoil] of [
      ["2026-10-01", "1.00", "2.00"],
      ["2026-10-02", "1.50", "2.25"],
    ] as const) {
      capturePriceHistory(history, {
        day,
        capturedAt: `${day}T06:00:00Z`,
        sourceSnapshotId: null,
        observations: [
          { printingId: PRINTING, finish: "etched", currency: "USD", amount: etched },
          { printingId: SECOND_PRINTING, finish: "nonfoil", currency: "USD", amount: nonfoil },
        ],
      });
    }
    history.close();
  }
  app = await buildApp({
    serveWeb: false,
    catalogReadStore: createSyntheticCatalogReadStore(fixture.handle),
    ...(withPath ? { priceHistoryPath } : {}),
    imageCacheDirectory: false,
  });
}

describe("price history routes", () => {
  it("reads two days of history and the collection trend in a composed store", async () => {
    await startComposed(true);
    const printing = await app!.inject({
      method: "GET",
      url: `/api/price-history/printings/${PRINTING}?finish=etched`,
      headers,
    });
    expect(printing.statusCode, printing.body).toBe(200);
    expect(printing.json()).toEqual({
      currency: "USD",
      finish: "etched",
      points: [
        { day: "2026-10-01", amount: "1.00" },
        { day: "2026-10-02", amount: "1.50" },
      ],
    });
    const collection = await app!.inject({ method: "GET", url: "/api/price-history/collection", headers });
    expect(collection.statusCode, collection.body).toBe(200);
    expect(collection.json()).toEqual({
      currency: "USD",
      points: [
        { day: "2026-10-01", knownValue: "9.00", pricedCopies: 5, unpricedCopies: 5 },
        { day: "2026-10-02", knownValue: "10.50", pricedCopies: 5, unpricedCopies: 5 },
      ],
    });
  });

  it("returns empty trends in a composed store before any capture file exists", async () => {
    await startComposed(false);
    const printing = await app!.inject({
      method: "GET",
      url: `/api/price-history/printings/${PRINTING}?finish=etched`,
      headers,
    });
    expect(printing.statusCode, printing.body).toBe(200);
    expect(printing.json()).toEqual({ currency: "USD", finish: "etched", points: [] });
    const collection = await app!.inject({ method: "GET", url: "/api/price-history/collection", headers });
    expect(collection.statusCode, collection.body).toBe(200);
    expect(collection.json()).toEqual({ currency: "USD", points: [] });
  });

  it("returns 503 only when the composed store has no price history path", async () => {
    await startComposed(true, false);
    for (const url of [`/api/price-history/printings/${PRINTING}`, "/api/price-history/collection"]) {
      const response = await app!.inject({ method: "GET", url, headers });
      expect(response.statusCode, response.body).toBe(503);
      expect(response.json()).toEqual({ error: "Price history unavailable" });
    }
  });

  it("returns a per-printing trend with exact decimal text", async () => {
    await start(true);
    const response = await app!.inject({
      method: "GET",
      url: `/api/price-history/printings/${PRINTING}?finish=foil`,
      headers,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      currency: "USD",
      finish: "foil",
      points: [
        { day: "2026-10-01", amount: "1.00" },
        { day: "2026-10-02", amount: "1.25" },
      ],
    });
  });

  it("returns an empty trend before any capture, and rejects bad input", async () => {
    await start(false);
    const empty = await app!.inject({ method: "GET", url: "/api/price-history/collection", headers });
    expect(empty.json()).toEqual({ currency: "USD", points: [] });
    const bad = await app!.inject({
      method: "GET",
      url: `/api/price-history/printings/${PRINTING}?currency=GBP`,
      headers,
    });
    expect(bad.statusCode).toBe(400);
    const badId = await app!.inject({ method: "GET", url: "/api/price-history/printings/nope", headers });
    expect(badId.statusCode).toBe(400);
  });
});

describe("collection value trend route", () => {
  const ts = "2026-12-20T12:00:00.000Z";
  const alphaId = "70000000-0000-4000-8000-000000000011";
  const bravoId = "70000000-0000-4000-8000-000000000012";
  const alphaSnapshot = "80000000-0000-4000-8000-000000000011";
  const bravoSnapshot = "80000000-0000-4000-8000-000000000012";
  const oracleA = "40000000-0000-4000-8000-000000000011";
  const oracleB = "40000000-0000-4000-8000-000000000012";
  const ghostPrinting = "50000000-0000-4000-8000-0000000000fe";
  let catalog: DatabaseConnection | undefined;
  let trendApp: FastifyInstance | undefined;
  let trendDirectory: string | undefined;

  const seedCatalog = () => {
    const connection = openDatabase(":memory:");
    catalog = connection;
    migrateDatabase(connection);
    connection.sqlite.pragma("recursive_triggers=ON");
    connection.sqlite.transaction(() => {
      connection.sqlite.exec(`
        CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status)
        VALUES ('fixture', 'fixture', 'all-cards', '${ts}', 'known', '${ts}', '${"a".repeat(64)}', 'v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${oracleA}', 'Bear', 'normal', '[]', 1, 'fixture'), ('${oracleB}', 'Fox', 'normal', '[]', 1, 'fixture');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
        VALUES
          ('${PRINTING}', '${oracleA}', 'known', 'Bear', 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known',
            'common', 'known', '["paper"]', 1, 'fixture'),
          ('${SECOND_PRINTING}', '${oracleB}', 'known', 'Fox', 'tst', 'Test Set', '2', 'en', '2026-01-01', 'known',
            'common', 'known', '["paper"]', 1, 'fixture');
        INSERT INTO printing_finishes VALUES ('${PRINTING}', 'nonfoil'), ('${SECOND_PRINTING}', 'nonfoil');
      `);
      installNamedCollectionSchema(connection.sqlite);
      createEmptyNamedCollection(connection.sqlite, {
        collectionId: alphaId,
        sourceNamespace: `collection-${alphaId}`,
        snapshotId: alphaSnapshot,
        displayName: "Alpha",
        createdAt: ts,
      });
      createEmptyNamedCollection(connection.sqlite, {
        collectionId: bravoId,
        sourceNamespace: `collection-${bravoId}`,
        snapshotId: bravoSnapshot,
        displayName: "Bravo",
        createdAt: ts,
      });
    })();
    connection.sqlite.pragma("foreign_keys=OFF");
    try {
      connection.sqlite.transaction(() => {
        connection.sqlite.exec(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
            source_namespace, created_at)
          VALUES
            ('90000000-0000-4000-8000-000000000011', '${oracleA}', '${PRINTING}', 'nonfoil', 'near_mint', 'en', 2,
              'manual', 'collection-${alphaId}', '${ts}'),
            ('90000000-0000-4000-8000-000000000012', '${oracleB}', '${SECOND_PRINTING}', 'nonfoil', 'near_mint', 'en', 1,
              'manual', 'collection-${alphaId}', '${ts}'),
            ('90000000-0000-4000-8000-000000000013', '${oracleB}', '${ghostPrinting}', 'nonfoil', 'near_mint', 'en', 1,
              'manual', 'collection-${alphaId}', '${ts}'),
            ('90000000-0000-4000-8000-000000000014', '${oracleB}', '${SECOND_PRINTING}', 'nonfoil', 'near_mint', 'en', 3,
              'manual', 'collection-${bravoId}', '${ts}');
          INSERT INTO collection_snapshot_lots VALUES
            ('${alphaSnapshot}', '90000000-0000-4000-8000-000000000011'),
            ('${alphaSnapshot}', '90000000-0000-4000-8000-000000000012'),
            ('${alphaSnapshot}', '90000000-0000-4000-8000-000000000013'),
            ('${bravoSnapshot}', '90000000-0000-4000-8000-000000000014');
        `);
      })();
    } finally {
      connection.sqlite.pragma("foreign_keys=ON");
    }
  };

  const start = async () => {
    trendDirectory = await mkdtemp(join(tmpdir(), "mtg-tool-collection-trend-"));
    seedCatalog();
    const priceHistoryPath = join(trendDirectory, "price-history.sqlite");
    const history = openPriceHistory(priceHistoryPath);
    const days: Array<[string, Array<[string, string]>]> = [
      [
        "2026-10-01",
        [
          [PRINTING, "1.00"],
          [SECOND_PRINTING, "2.00"],
        ],
      ],
      [
        "2026-10-02",
        [
          [PRINTING, "1.50"],
          [SECOND_PRINTING, "2.50"],
        ],
      ],
      ["2026-10-03", [[PRINTING, "1.75"]]],
      ["2026-10-04", []],
    ];
    for (const [day, prices] of days) {
      capturePriceHistory(history, {
        day,
        capturedAt: `${day}T06:00:00Z`,
        sourceSnapshotId: null,
        observations: prices.map(([printingId, amount]) => ({
          printingId,
          finish: "nonfoil",
          currency: "USD",
          amount,
        })),
      });
    }
    history.close();
    trendApp = Fastify({ logger: false });
    registerPriceHistoryRoutes(trendApp, {
      catalog,
      priceHistoryPath,
    });
    await trendApp.ready();
  };

  afterEach(async () => {
    await trendApp?.close();
    trendApp = undefined;
    catalog?.close();
    catalog = undefined;
    if (trendDirectory) await rm(trendDirectory, { recursive: true, force: true });
    trendDirectory = undefined;
  });

  it("values the whole collection across binders, with a gap day and unpriced copies", async () => {
    await start();
    const response = await trendApp!.inject({ method: "GET", url: "/api/price-history/collection" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      currency: "USD",
      points: [
        { day: "2026-10-01", knownValue: "10.00", pricedCopies: 6, unpricedCopies: 1 },
        { day: "2026-10-02", knownValue: "13.00", pricedCopies: 6, unpricedCopies: 1 },
        { day: "2026-10-03", knownValue: "3.50", pricedCopies: 2, unpricedCopies: 5 },
        { day: "2026-10-04", knownValue: "0.00", pricedCopies: 0, unpricedCopies: 7 },
      ],
    });
  });

  it("values only one binder with collectionId and matches its breakdown copies", async () => {
    await start();
    const response = await trendApp!.inject({
      method: "GET",
      url: `/api/price-history/collection?collectionId=${alphaId}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      currency: "USD",
      points: [
        { day: "2026-10-01", knownValue: "4.00", pricedCopies: 3, unpricedCopies: 1 },
        { day: "2026-10-02", knownValue: "5.50", pricedCopies: 3, unpricedCopies: 1 },
        { day: "2026-10-03", knownValue: "3.50", pricedCopies: 2, unpricedCopies: 2 },
        { day: "2026-10-04", knownValue: "0.00", pricedCopies: 0, unpricedCopies: 4 },
      ],
    });
  });

  it("answers 404 for an unknown binder and 400 for a malformed collectionId", async () => {
    await start();
    const unknown = await trendApp!.inject({
      method: "GET",
      url: "/api/price-history/collection?collectionId=70000000-0000-4000-8000-000000000099",
    });
    expect(unknown.statusCode, unknown.body).toBe(404);
    expect(unknown.json()).toEqual({ error: "Named collection not found" });
    const malformed = await trendApp!.inject({
      method: "GET",
      url: "/api/price-history/collection?collectionId=not-a-uuid",
    });
    expect(malformed.statusCode, malformed.body).toBe(400);
    expect(malformed.json()).toEqual({ error: "collectionId must be a UUID" });
  });
});

describe("owned price changes route", () => {
  const ts = "2026-12-20T12:00:00.000Z";
  const collectionId = "70000000-0000-4000-8000-000000000001";
  const snapshotId = "80000000-0000-4000-8000-000000000001";
  const oracleId = "40000000-0000-4000-8000-000000000001";
  const ghostOracleId = "40000000-0000-4000-8000-000000000002";
  const missingPrintingId = "50000000-0000-4000-8000-0000000000ff";
  let catalog: DatabaseConnection | undefined;
  let ownedApp: FastifyInstance | undefined;
  let ownedDirectory: string | undefined;

  const seedCatalog = (withMetadata: boolean) => {
    const connection = openDatabase(":memory:");
    catalog = connection;
    migrateDatabase(connection);
    connection.sqlite.pragma("recursive_triggers=ON");
    connection.sqlite.transaction(() => {
      connection.sqlite.exec(`
        CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status)
        VALUES ('fixture', 'fixture', 'all-cards', '${ts}', 'known', '${ts}', '${"a".repeat(64)}', 'v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${oracleId}', 'Bear', 'normal', '[]', 1, 'fixture');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
        VALUES ('${PRINTING}', '${oracleId}', 'known', 'Bear', 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known',
          'common', 'known', '["paper"]', 1, 'fixture');
        INSERT INTO printing_finishes VALUES ('${PRINTING}', 'nonfoil');
      `);
      if (withMetadata) {
        installNamedCollectionSchema(connection.sqlite);
        createEmptyNamedCollection(connection.sqlite, {
          collectionId,
          sourceNamespace: `collection-${collectionId}`,
          snapshotId,
          displayName: "Alpha",
          createdAt: ts,
        });
      }
    })();
    if (!withMetadata) return;
    connection.sqlite.pragma("foreign_keys=OFF");
    try {
      connection.sqlite.transaction(() => {
        connection.sqlite.exec(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
            source_namespace, created_at)
          VALUES ('90000000-0000-4000-8000-000000000001', '${oracleId}', '${PRINTING}', 'nonfoil', 'near_mint', 'en', 1,
            'manual', 'collection-${collectionId}', '${ts}');
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
            source_namespace, created_at)
          VALUES ('90000000-0000-4000-8000-000000000002', '${ghostOracleId}', '${missingPrintingId}', 'nonfoil',
            'near_mint', 'en', 1, 'manual', 'collection-${collectionId}', '${ts}');
          INSERT INTO collection_snapshot_lots VALUES
            ('${snapshotId}', '90000000-0000-4000-8000-000000000001'),
            ('${snapshotId}', '90000000-0000-4000-8000-000000000002');
        `);
      })();
    } finally {
      connection.sqlite.pragma("foreign_keys=ON");
    }
  };

  const startOwned = async (
    options: { seedHistory?: boolean; withPath?: boolean; withCatalog?: boolean; withMetadata?: boolean } = {},
  ) => {
    ownedDirectory = await mkdtemp(join(tmpdir(), "mtg-tool-owned-changes-"));
    if (options.withCatalog !== false) seedCatalog(options.withMetadata !== false);
    const priceHistoryPath = join(ownedDirectory, "price-history.sqlite");
    if (options.seedHistory !== false) {
      const history = openPriceHistory(priceHistoryPath);
      for (const [day, bear, ghost] of [
        ["2026-12-13", "1.00", "1.00"],
        ["2026-12-20", "1.25", "9.00"],
      ] as const) {
        capturePriceHistory(history, {
          day,
          capturedAt: `${day}T06:00:00Z`,
          sourceSnapshotId: null,
          observations: [
            { printingId: PRINTING, finish: "nonfoil", currency: "USD", amount: bear },
            { printingId: missingPrintingId, finish: "nonfoil", currency: "USD", amount: ghost },
          ],
        });
      }
      history.close();
    }
    ownedApp = Fastify({ logger: false });
    registerPriceHistoryRoutes(ownedApp, {
      catalog: options.withCatalog === false ? undefined : catalog,
      priceHistoryPath: options.withPath === false ? undefined : priceHistoryPath,
    });
    await ownedApp.ready();
  };

  const restartOwned = async (options: Parameters<typeof startOwned>[0]) => {
    await ownedApp?.close();
    ownedApp = undefined;
    catalog?.close();
    catalog = undefined;
    if (ownedDirectory) await rm(ownedDirectory, { recursive: true, force: true });
    ownedDirectory = undefined;
    await startOwned(options);
  };

  afterEach(async () => {
    await ownedApp?.close();
    ownedApp = undefined;
    catalog?.close();
    catalog = undefined;
    if (ownedDirectory) await rm(ownedDirectory, { recursive: true, force: true });
    ownedDirectory = undefined;
  });

  it("answers owned changes with card facts and drops a card the catalog lacks before the limit", async () => {
    await startOwned();
    const response = await ownedApp!.inject({ method: "GET", url: "/api/price-history/owned-changes?limit=1" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({
      asOf: "2026-12-20",
      since: "2026-12-13",
      changes: [
        {
          printingId: PRINTING,
          name: "Bear",
          setCode: "tst",
          collectorNumber: "1",
          finish: "nonfoil",
          price: "1.25",
          change: "0.25",
        },
      ],
    });
  });

  it("answers empty dates and changes before any capture", async () => {
    await startOwned({ seedHistory: false });
    const response = await ownedApp!.inject({ method: "GET", url: "/api/price-history/owned-changes" });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ asOf: null, since: null, changes: [] });
  });

  it("answers 503 when price history, the catalog or named metadata is unavailable", async () => {
    await startOwned({ withPath: false });
    const noHistory = await ownedApp!.inject({ method: "GET", url: "/api/price-history/owned-changes" });
    expect(noHistory.statusCode).toBe(503);
    expect(noHistory.json()).toEqual({ error: "Price history unavailable" });

    await restartOwned({ withCatalog: false });
    const noCatalog = await ownedApp!.inject({ method: "GET", url: "/api/price-history/owned-changes" });
    expect(noCatalog.statusCode).toBe(503);
    expect(noCatalog.json()).toEqual({ error: "Price history unavailable" });

    await restartOwned({ withMetadata: false });
    const noMetadata = await ownedApp!.inject({ method: "GET", url: "/api/price-history/owned-changes" });
    expect(noMetadata.statusCode).toBe(503);
    expect(noMetadata.json()).toEqual({
      error: "Named collection metadata is not available",
      code: "named-collection-metadata-absent",
    });
  });
});
