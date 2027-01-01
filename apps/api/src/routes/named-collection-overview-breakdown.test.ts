// Route proof for the whole-collection breakdown (#1921): status codes, headers and the week change
// read from a real capture file. The counting rules are tested in packages/data.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  capturePriceHistory,
  createEmptyNamedCollection,
  type DatabaseConnection,
  installNamedCollectionSchema,
  migrateDatabase,
  openDatabase,
  openPriceHistory,
} from "@mtg-tool/data";
import { namedCollectionOverviewBreakdownSchema } from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const url = "/api/collection/named/overview-breakdown";
const ts = "2026-12-20T12:00:00.000Z";
const collectionId = "70000000-0000-4000-8000-000000000001";
const snapshotId = "80000000-0000-4000-8000-000000000001";
const printingId = "50000000-0000-4000-8000-000000000001";
const oracleId = "40000000-0000-4000-8000-000000000001";
const lotId = "90000000-0000-4000-8000-000000000001";

let root: string;
let catalog: DatabaseConnection;
let app: FastifyInstance;

const start = async (overrides: { catalog?: undefined } = {}) => {
  app = Fastify({ logger: false });
  registerNamedCollectionRoutes(app, {
    catalog,
    priceHistoryPath: join(root, "prices.sqlite"),
    now: () => new Date(ts),
    ...overrides,
  });
  await app.ready();
};

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-overview-breakdown-"));
  catalog = openDatabase(":memory:");
  migrateDatabase(catalog);
  catalog.sqlite.pragma("recursive_triggers=ON");
  catalog.sqlite.transaction(() => {
    catalog.sqlite.exec(`
      CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(catalog.sqlite);
    createEmptyNamedCollection(catalog.sqlite, {
      collectionId,
      sourceNamespace: `collection-${collectionId}`,
      snapshotId,
      displayName: "Alpha",
      createdAt: ts,
    });
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status)
      VALUES ('fixture', 'fixture', 'all-cards', '${ts}', 'known', '${ts}', '${"a".repeat(64)}', 'v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${oracleId}', 'Bear', 'normal', '[]', 1, 'fixture');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
      VALUES ('${printingId}', '${oracleId}', 'known', 'Bear', 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known',
        'common', 'known', '["paper"]', 1, 'fixture');
      INSERT INTO printing_finishes VALUES ('${printingId}', 'nonfoil');
      INSERT INTO card_faces (oracle_id, face_index, name, facts_json)
      VALUES ('${oracleId}', 0, 'Bear', '{"typeLine":{"state":"known","value":"Creature — Bear"},"colors":{"state":"known","value":["G"]}}');
      INSERT INTO price_observations (printing_id, finish, currency, amount_text, amount_state, provider, basis,
        availability_state, availability_reason, observed_at, source_snapshot_id)
      VALUES ('${printingId}', 'nonfoil', 'USD', '1.10', 'known', 'scryfall', 'daily-estimate', 'unknown',
        'not-provided', '${ts}', 'fixture');
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
        source_namespace, created_at)
      VALUES ('${lotId}', '${oracleId}', '${printingId}', 'nonfoil', 'near_mint', 'en', 3, 'manual',
        'collection-${collectionId}', '${ts}');
      INSERT INTO collection_snapshot_lots VALUES ('${snapshotId}', '${lotId}');
    `);
  })();
});
afterEach(async () => {
  await app.close();
  catalog.close();
  await rm(root, { recursive: true, force: true });
});

it("returns the strict breakdown, with a week change only once prices were captured", async () => {
  await start();
  const first = await app.inject({ url });
  expect(first.statusCode).toBe(200);
  expect(first.headers["server-timing"]).toMatch(/^collection-breakdown;dur=/);
  const body = namedCollectionOverviewBreakdownSchema.parse(first.json());
  expect(body).toMatchObject({
    color: { green: { quantity: 3, value: "3.30" } },
    type: { creature: { quantity: 3, value: "3.30" } },
    rarity: { common: { quantity: 3, value: "3.30" } },
    weekChange: null,
    registeredDecks: [],
  });

  const history = openPriceHistory(join(root, "prices.sqlite"));
  for (const [day, amount] of [
    ["2026-12-13", "1.00"],
    ["2026-12-20", "1.10"],
  ] as const)
    capturePriceHistory(history, {
      day,
      capturedAt: `${day}T12:00:00.000Z`,
      sourceSnapshotId: null,
      observations: [{ printingId, finish: "nonfoil", currency: "USD", amount }],
    });
  history.close();
  expect((await app.inject({ url })).json().weekChange).toBe("0.30");
});

it("scopes to one binder by query id and answers 404 for an unknown binder", async () => {
  await start();
  const all = await app.inject({ url });
  const one = await app.inject({ url: `${url}?collectionId=${collectionId}` });
  expect(one.statusCode).toBe(200);
  expect(one.json()).toEqual(all.json());
  const unknown = await app.inject({ url: `${url}?collectionId=70000000-0000-4000-8000-000000000099` });
  expect(unknown.statusCode).toBe(404);
  expect(unknown.json()).toEqual({ error: "Named collection not found" });
  expect((await app.inject({ url: `${url}?collectionId=not-a-uuid` })).statusCode).toBe(400);
});

it("refuses any query parameter", async () => {
  await start();
  expect((await app.inject({ url: `${url}?limit=1` })).statusCode).toBe(400);
});

it("answers 503 without a catalog", async () => {
  await start({ catalog: undefined });
  expect((await app.inject({ url })).statusCode).toBe(503);
});
