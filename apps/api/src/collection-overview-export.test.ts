import {
  installNamedCollectionRetirementSchema,
  retireNamedCollectionIdentity,
} from "../../../packages/data/src/named-collection-schema.js";
import type { CatalogReadLease, DatabaseConnection } from "@mtg-tool/data";
import { exportAllNamedCollectionsCsv, openDatabase } from "@mtg-tool/data";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "./app.js";

const exportUrl = "/api/collection/named/collections/export.csv";
const apps: FastifyInstance[] = [];
const connections: DatabaseConnection[] = [];
afterEach(async () => {
  for (const app of apps) await app.close();
  apps.length = 0;
  for (const connection of connections) connection.close();
  connections.length = 0;
});

const ts = "2026-10-20T12:00:00.000Z";
const idA = "10000000-0000-4000-8000-000000000001";
const idMain = "10000000-0000-4000-8000-000000000003";
const idEmpty = "10000000-0000-4000-8000-000000000004";
const idLegacy = "10000000-0000-4000-8000-000000000006";
const lotA = "20000000-0000-4000-8000-000000000001";
const lotMain = "20000000-0000-4000-8000-000000000002";
const lotLegacy = "20000000-0000-4000-8000-000000000003";
const snapA = "50000000-0000-4000-8000-000000000001";
const snapMain = "50000000-0000-4000-8000-000000000002";
const snapLegacy = "50000000-0000-4000-8000-000000000003";
const p1 = "30000000-0000-4000-8000-000000000001";
const p2 = "30000000-0000-4000-8000-000000000002";
const p3 = "30000000-0000-4000-8000-000000000003";
const o1 = "40000000-0000-4000-8000-000000000001";
const o2 = "40000000-0000-4000-8000-000000000002";
const o3 = "40000000-0000-4000-8000-000000000003";
const nsA = "collection-aaaa";
const nsPrimary = "primary-collection";
const nsLegacy = "collection-legacy";

function track(connection: DatabaseConnection): DatabaseConnection {
  connections.push(connection);
  return connection;
}

function schema(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    CREATE TABLE collection_sources(namespace TEXT PRIMARY KEY, source_kind TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE collection_source_heads(source_namespace TEXT PRIMARY KEY, active_snapshot_id TEXT NOT NULL);
    CREATE TABLE collection_snapshots(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, previous_snapshot_id TEXT, import_batch_id TEXT, operation TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE TABLE collection_snapshot_lots(snapshot_id TEXT NOT NULL, inventory_lot_id TEXT NOT NULL);
    CREATE TABLE inventory_lots(id TEXT PRIMARY KEY, oracle_id TEXT, printing_id TEXT, finish TEXT, condition TEXT NOT NULL, language TEXT, quantity INTEGER NOT NULL, source_kind TEXT NOT NULL, source_namespace TEXT NOT NULL, import_batch_id TEXT, import_row_ordinal INTEGER, purchase_price_amount TEXT, purchase_price_currency TEXT, acquired_at TEXT, created_at TEXT NOT NULL);
    CREATE TABLE printings(printing_id TEXT PRIMARY KEY, oracle_id TEXT, name TEXT, set_code TEXT, set_name TEXT, collector_number TEXT, rarity TEXT);
    CREATE TABLE oracle_cards(oracle_id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE import_batches(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL, adapter_version TEXT, content_sha256 TEXT);
    CREATE TABLE import_rows(batch_id TEXT NOT NULL, row_ordinal INTEGER NOT NULL, raw_values_json TEXT);
    CREATE TABLE named_collections(id TEXT PRIMARY KEY, source_namespace TEXT NOT NULL UNIQUE, display_name TEXT NOT NULL, name_key TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  `);
}

function metadata(overrides: Record<string, string> = {}): string {
  return JSON.stringify({
    set_name: "Masters 25",
    rarity: "common",
    manabox_id: "mb-a",
    misprint: "false",
    altered: "false",
    signed: "false",
    proxy: "false",
    purchase_currency: "USD",
    ...overrides,
  });
}

function modernFixture(): DatabaseConnection {
  const connection = track(openDatabase(":memory:"));
  schema(connection);
  connection.sqlite.exec(`
    INSERT INTO oracle_cards VALUES('${o1}','Arbor Elf'),('${o2}','Sol Ring');
    INSERT INTO printings VALUES
      ('${p1}','${o1}','Arbor Elf','a25','Masters 25','160','common'),
      ('${p2}','${o2}','Sol Ring','c21','Commander 2021','263','rare');
    INSERT INTO collection_sources VALUES
      ('${nsA}','import','${ts}','${ts}'),
      ('${nsPrimary}','import','${ts}','${ts}'),
      ('collection-empty','manual','${ts}','${ts}');
    INSERT INTO collection_source_heads VALUES('${nsA}','${snapA}'),('${nsPrimary}','${snapMain}');
    INSERT INTO collection_snapshots VALUES
      ('${snapA}','${nsA}',NULL,'batch-a','import-replace','${ts}'),
      ('${snapMain}','${nsPrimary}',NULL,'batch-main','import-replace','${ts}');
    INSERT INTO import_batches VALUES
      ('batch-a','${nsA}','manabox-v3','${"a".repeat(64)}'),
      ('batch-main','${nsPrimary}','manabox-v3','${"b".repeat(64)}');
    INSERT INTO named_collections VALUES
      ('${idA}','${nsA}','Alpha Binder','alpha binder','${ts}','${ts}'),
      ('${idMain}','${nsPrimary}','Main collection','main collection','${ts}','${ts}'),
      ('${idEmpty}','collection-empty','Empty Binder','empty binder','${ts}','${ts}');
    INSERT INTO inventory_lots VALUES
      ('${lotA}','${o1}','${p1}','nonfoil','near_mint','en',2,'import','${nsA}','batch-a',1,'1.25','USD','${ts}','${ts}'),
      ('${lotMain}','${o2}','${p2}','nonfoil','near_mint','en',1,'import','${nsPrimary}','batch-main',1,'3.00','USD','${ts}','${ts}');
    INSERT INTO collection_snapshot_lots VALUES('${snapA}','${lotA}'),('${snapMain}','${lotMain}');
  `);
  connection.sqlite.prepare("INSERT INTO import_rows VALUES(?,?,?)").run("batch-a", 1, metadata());
  connection.sqlite
    .prepare("INSERT INTO import_rows VALUES(?,?,?)")
    .run("batch-main", 1, metadata({ set_name: "Commander 2021", rarity: "rare", manabox_id: "mb-main" }));
  return connection;
}

function legacyFixture(): DatabaseConnection {
  const connection = track(openDatabase(":memory:"));
  schema(connection);
  connection.sqlite.exec(`
    INSERT INTO oracle_cards VALUES('${o3}','Legacy Card');
    INSERT INTO printings VALUES('${p3}','${o3}','Legacy Card','tst','Legacy Set','998','common');
    INSERT INTO collection_sources VALUES('${nsLegacy}','import','${ts}','${ts}');
    INSERT INTO collection_source_heads VALUES('${nsLegacy}','${snapLegacy}');
    INSERT INTO collection_snapshots VALUES('${snapLegacy}','${nsLegacy}',NULL,'batch-legacy','import-replace','${ts}');
    INSERT INTO import_batches VALUES('batch-legacy','${nsLegacy}','manabox-v2','${"c".repeat(64)}');
    INSERT INTO named_collections VALUES
      ('${idLegacy}','${nsLegacy}','Legacy Binder','legacy binder','${ts}','${ts}');
    INSERT INTO inventory_lots VALUES
      ('${lotLegacy}','${o3}','${p3}','nonfoil','near_mint','en',1,'import','${nsLegacy}','batch-legacy',1,'0.25','USD','${ts}','${ts}');
    INSERT INTO collection_snapshot_lots VALUES('${snapLegacy}','${lotLegacy}');
  `);
  connection.sqlite.prepare("INSERT INTO import_rows VALUES(?,?,?)").run(
    "batch-legacy",
    1,
    JSON.stringify({
      set_name: "Legacy Set",
      rarity: "common",
      manabox_id: "mb-legacy",
      misprint: "false",
      altered: "false",
      purchase_currency: "USD",
    }),
  );
  return connection;
}

async function openApp(connection: DatabaseConnection) {
  let acquisitions = 0;
  const lease: CatalogReadLease = {
    connection,
    storeId: "store",
    generationId: "generation",
    dependencySetId: "dependencies",
    activationSequence: "1",
    referenceEpoch: "1",
    gateRevision: "1",
    sourceSnapshotId: "source",
    retainedGenerationIds: [],
    release() {},
  };
  const app = await buildApp({
    catalogReadStore: {
      async acquire() {
        acquisitions += 1;
        return lease;
      },
    },
    serveWeb: false,
    imageCacheDirectory: false,
    catalogDatabasePath: false,
    now: () => new Date("2026-10-21T15:00:00.000Z"),
  });
  apps.push(app);
  return { app, acquisitions: () => acquisitions };
}

it("serves the complete all-collections CSV with bounded public headers", async () => {
  const connection = modernFixture();
  const expected = exportAllNamedCollectionsCsv(connection);
  expect(expected.state).toBe("available");
  if (expected.state !== "available") return;
  const { app, acquisitions } = await openApp(connection);

  const response = await app.inject({ url: exportUrl });
  expect(response.statusCode).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["content-type"]).toBe("text/csv; charset=utf-8");
  expect(response.headers["content-disposition"]).toBe('attachment; filename="mtg-collections-2026-10-21.csv"');
  expect(response.headers["x-mtg-tool-export-format"]).toBe("manabox-all-collections-csv");
  expect(response.headers["x-mtg-tool-export-rows"]).toBe(String(expected.export.rows));
  expect(response.headers["x-mtg-tool-export-quantity"]).toBe(String(expected.export.quantity));
  expect(response.headers["x-mtg-tool-export-collections"]).toBe("2");
  expect(response.headers["x-mtg-tool-export-empty-collections-omitted"]).toBe("1");
  expect(response.body).toBe(expected.export.content);
  expect(response.body.startsWith("Binder Name,Binder Type,Name,Set code,Set name,Collector number,")).toBe(true);
  expect(response.body).not.toContain(nsA);
  expect(response.body).not.toContain(nsPrimary);
  expect(acquisitions()).toBe(1);
});

it("exports only remaining binders after the primary is retired", async () => {
  const connection = modernFixture();
  connection.sqlite.exec(`DROP TABLE named_collections;
    CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY,reference_epoch INTEGER NOT NULL,gate_state TEXT NOT NULL);
    INSERT INTO catalog_reference_control VALUES(1,0,'healthy');`);
  connection.sqlite.pragma("foreign_keys=ON");
  connection.sqlite.pragma("recursive_triggers=ON");
  connection.sqlite.transaction(() => installNamedCollectionRetirementSchema(connection.sqlite))();
  const insert = connection.sqlite.prepare(
    "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,?,?,?,?,?)",
  );
  insert.run(idA, nsA, "Alpha Binder", "alpha binder", ts, ts);
  insert.run(idMain, nsPrimary, "Main collection", "main collection", ts, ts);
  insert.run(idEmpty, "collection-empty", "Empty Binder", "empty binder", ts, ts);
  const retired = connection.sqlite
    .transaction(() =>
      retireNamedCollectionIdentity(connection.sqlite, {
        id: idMain,
        expectedDisplayName: "Main collection",
        expectedActiveSnapshotId: snapMain,
        retiredAt: ts,
      }),
    )
    .immediate();
  expect(retired.state).toBe("retired");
  const { app } = await openApp(connection);
  const response = await app.inject({ url: exportUrl });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.body).toContain("Alpha Binder");
  expect(response.body).not.toContain("Main collection");
  expect(response.headers["x-mtg-tool-export-collections"]).toBe("1");
  expect(response.headers["x-mtg-tool-export-rows"]).toBe("1");
});

it("rejects unknown query shapes and non-loopback host or origin", async () => {
  const connection = modernFixture();
  const { app } = await openApp(connection);

  for (const url of [`${exportUrl}?format=manabox-collection-csv`, `${exportUrl}?format=`]) {
    const response = await app.inject({ url });
    expect(response.statusCode).toBe(400);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.headers["content-type"]).toContain("application/json");
  }

  const badHost = await app.inject({ url: exportUrl, headers: { host: "evil.example" } });
  expect(badHost.statusCode).toBe(403);
  expect(badHost.headers["cache-control"]).toBe("no-store");

  const badOrigin = await app.inject({ url: exportUrl, headers: { origin: "https://evil.example" } });
  expect(badOrigin.statusCode).toBe(403);
  expect(badOrigin.headers["cache-control"]).toBe("no-store");
});

it("returns a complete 409 refusal for unrepresentable legacy metadata", async () => {
  const connection = legacyFixture();
  const { app, acquisitions } = await openApp(connection);
  const response = await app.inject({ url: exportUrl });
  expect(response.statusCode).toBe(409);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["content-type"]).toContain("application/json");
  expect(response.headers["x-mtg-tool-export-format"]).toBeUndefined();
  expect(response.headers["x-mtg-tool-export-rows"]).toBeUndefined();
  expect(response.json()).toMatchObject({ code: "collection-export-unavailable" });
  expect(response.body).not.toContain("Binder Name,Binder Type");
  expect(acquisitions()).toBe(1);
});

it("serves a neutral CSV for a binder that cannot export as strict ManaBox", async () => {
  const connection = legacyFixture();
  const { app, acquisitions } = await openApp(connection);
  const response = await app.inject({ url: exportUrl + "?format=generic-all-collections-csv" });

  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["content-disposition"]).toBe('attachment; filename="mtg-collections-2026-10-21.csv"');
  expect(response.headers["x-mtg-tool-export-format"]).toBe("generic-all-collections-csv");
  expect(response.headers["x-mtg-tool-export-rows"]).toBe("1");
  expect(response.headers["x-mtg-tool-export-quantity"]).toBe("1");
  expect(response.body).toMatch(/^Location,Name,[^\r\n]+,Proxy\r\nLegacy Binder,Legacy Card,/u);
  expect(response.body).not.toContain("mb-legacy");
  expect(response.body).not.toContain(nsLegacy);
  expect(acquisitions()).toBe(1);
});

it("refuses the whole download when a source member is missing", async () => {
  const connection = modernFixture();
  connection.sqlite.prepare("DELETE FROM inventory_lots WHERE id = ?").run(lotA);
  const { app, acquisitions } = await openApp(connection);
  const response = await app.inject({ url: exportUrl });
  expect(response.statusCode).toBe(503);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.headers["content-type"]).toContain("application/json");
  expect(response.headers["content-disposition"]).toBeUndefined();
  expect(response.headers["x-mtg-tool-export-rows"]).toBeUndefined();
  expect(response.body).not.toContain("Binder Name,Binder Type");
  expect(acquisitions()).toBe(1);
});

it("returns 503 for absent named metadata and malformed metadata", async () => {
  const absent = track(openDatabase(":memory:"));
  const absentApp = await openApp(absent);
  const absentResponse = await absentApp.app.inject({ url: exportUrl });
  expect(absentResponse.statusCode).toBe(503);
  expect(absentResponse.json()).toMatchObject({ code: "named-collection-metadata-absent" });
  expect(absentResponse.headers["cache-control"]).toBe("no-store");

  const malformed = track(openDatabase(":memory:"));
  malformed.sqlite.exec("CREATE VIEW named_collections AS SELECT 1");
  const malformedApp = await openApp(malformed);
  const malformedResponse = await malformedApp.app.inject({ url: exportUrl });
  expect(malformedResponse.statusCode).toBe(503);
  expect(malformedResponse.headers["cache-control"]).toBe("no-store");
});
