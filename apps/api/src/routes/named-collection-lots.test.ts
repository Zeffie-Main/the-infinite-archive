import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createEmptyNamedCollection,
  type DatabaseConnection,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  openDatabase,
} from "@mtg-tool/data";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const at = "2026-12-01T10:00:00.000Z";
const ALPHA_ORACLE = "10000000-0000-4000-8000-000000000001";
const BETA_ORACLE = "10000000-0000-4000-8000-000000000002";
const FOIL_PRINTING = "20000000-0000-4000-8000-000000000001";
const NONFOIL_PRINTING = "20000000-0000-4000-8000-000000000002";
const lotIdFor = (index: number) => `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;

const binder = (displayName: string) => ({
  displayName,
  collectionId: randomUUID(),
  sourceNamespace: `collection-${randomUUID()}`,
  snapshotId: randomUUID(),
  createdAt: at,
});

let root: string;
let user: DatabaseConnection;
let catalog: DatabaseConnection;
let app: FastifyInstance;
let source: ReturnType<typeof binder>;
let target: ReturnType<typeof binder>;
let deck: ReturnType<typeof binder>;

it("filters and ranks only priced finishes of copies in the binder", async () => {
  seedLots(1);
  const dear = "20000000-0000-4000-8000-000000000003";
  user.sqlite.exec(`
    INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
      language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
    VALUES ('${dear}', '${ALPHA_ORACLE}', 'known', 'Alpha Card', 'tst', 'Test Set', '3',
      'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
    INSERT INTO printing_finishes VALUES ('${FOIL_PRINTING}', 'nonfoil'), ('${dear}', 'nonfoil');
    INSERT INTO price_observations (printing_id, finish, currency, amount_text, amount_state,
      provider, basis, availability_state, available, observed_at, source_snapshot_id)
    VALUES ('${FOIL_PRINTING}', 'foil', 'USD', '0.75', 'known', 'scryfall', 'daily-estimate', 'known', 1, '${at}', 'catalog'),
      ('${FOIL_PRINTING}', 'nonfoil', 'USD', '25.00', 'known', 'scryfall', 'daily-estimate', 'known', 1, '${at}', 'catalog'),
      ('${dear}', 'nonfoil', 'USD', '12.00', 'known', 'scryfall', 'daily-estimate', 'known', 1, '${at}', 'catalog');
  `);
  const owned = async (operator: "lt" | "gt", value: string) => {
    const filters = encodeURIComponent(JSON.stringify([{ kind: "price", operator, value }]));
    const response = await detail(source.collectionId, `?group=card&owned=1&filters=${filters}`);
    expect(response.statusCode, response.body).toBe(200);
    return response.json();
  };
  expect(await owned("gt", "5")).toMatchObject({ matchingCards: 0, items: [] });
  user.sqlite.exec(`
    INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, created_at)
    VALUES ('${lotIdFor(8)}', '${ALPHA_ORACLE}', '${dear}', 'nonfoil', 'near_mint', 'en', 1,
      'manual', '${source.sourceNamespace}', '${at}');
    INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
    VALUES ('${source.snapshotId}', '${lotIdFor(8)}');
  `);
  expect(await owned("lt", "20")).toMatchObject({
    matchingCards: 1,
    items: [{ printingId: FOIL_PRINTING, finish: "foil", comparisonPrice: { amount: "0.75" } }],
  });
  expect(await owned("gt", "0.50")).toMatchObject({
    matchingCards: 1,
    items: [{ printingId: dear, finish: "nonfoil", comparisonPrice: { amount: "12.00" } }],
  });
});

async function buildRoutes() {
  const routes = Fastify({ logger: false });
  registerNamedCollectionRoutes(routes, {
    catalog,
    catalogForRequest: () => catalog,
    catalogReviewForRequest: () => undefined,
    now: () => new Date("2026-12-01T12:00:00.000Z"),
  });
  await routes.ready();
  return routes;
}

function seedLots(count: number) {
  const insertLot = user.sqlite.prepare(`
    INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, purchase_price_amount, purchase_price_currency, created_at)
    VALUES (?, ?, ?, ?, 'near_mint', 'en', ?, 'manual', ?, ?, 'USD', ?)
  `);
  const insertMember = user.sqlite.prepare(
    "INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)",
  );
  user.sqlite.transaction(() => {
    for (let index = 0; index < count; index += 1) {
      const foil = index % 2 === 0;
      const lotId = lotIdFor(index + 1);
      insertLot.run(
        lotId,
        foil ? ALPHA_ORACLE : BETA_ORACLE,
        foil ? FOIL_PRINTING : NONFOIL_PRINTING,
        foil ? "foil" : "nonfoil",
        index + 1,
        source.sourceNamespace,
        foil ? "1.2500" : "2.5000",
        at,
      );
      insertMember.run(source.snapshotId, lotId);
    }
  })();
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "mtg-lots-route-"));
  const path = join(root, "store.sqlite");
  user = openDatabase(path);
  migrateDatabase(user);
  const db = user.sqlite;
  db.pragma("recursive_triggers=ON");
  source = binder("Alpha");
  target = binder("Trades");
  deck = binder("Deck binder");
  db.transaction(() => {
    db.exec(`
      CREATE TABLE catalog_reference_control(
        id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
      );
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(db);
    installRegisteredDeckSchema(db);
    for (const item of [source, target, deck]) createEmptyNamedCollection(db, item);
    db.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status)
      VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known', '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${ALPHA_ORACLE}', 'Alpha Card', 'normal', '[]', 1, 'catalog'),
        ('${BETA_ORACLE}', 'Beta Card', 'normal', '[]', 1, 'catalog');
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
        language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
      VALUES ('${FOIL_PRINTING}', '${ALPHA_ORACLE}', 'known', 'Alpha Card', 'tst', 'Test Set', '1',
        'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
        ('${NONFOIL_PRINTING}', '${BETA_ORACLE}', 'known', 'Beta Card', 'tst', 'Test Set', '2',
        'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
      INSERT INTO printing_finishes VALUES ('${FOIL_PRINTING}', 'foil'), ('${NONFOIL_PRINTING}', 'nonfoil');
      INSERT INTO decks (id, created_at) VALUES ('deck', '${at}');
      INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
      VALUES ('version', 'deck', 1, '${at}', 'Deck', 'no-format', '', '{}');
      INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
      VALUES ('deck', '${deck.collectionId}', '${at}', 'version');
    `);
  })();
  db.exec(`
    CREATE VIEW active_search_printings AS SELECT * FROM printings;
    CREATE VIEW active_search_printing_finishes AS SELECT * FROM printing_finishes;
  `);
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

const get = (binderId: string, query = "") =>
  app.inject({ method: "GET", url: `/api/collection/named/collections/${binderId}/lots${query}` });
const detail = (binderId: string, query = "") =>
  app.inject({ method: "GET", url: `/api/collection/named/collections/${binderId}${query}` });

describe("binder selection lots route", () => {
  it("returns every matching lot beyond one page in the detail sort order, ignoring paging and grouping", async () => {
    seedLots(350);
    const filters = encodeURIComponent(JSON.stringify([{ kind: "finish", value: "foil" }]));
    const lotsResponse = await get(
      source.collectionId,
      `?offset=10&limit=5&group=card&sort=quantity&direction=asc&filters=${filters}`,
    );
    expect(lotsResponse.statusCode, lotsResponse.body).toBe(200);
    const lots = lotsResponse.json();
    expect(lots.collectionId).toBe(source.collectionId);
    expect(lots.activeSnapshotId).toBe(source.snapshotId);
    expect(lots.lots).toHaveLength(175);
    expect(lots.lots.map((lot: { lotId: string }) => lot.lotId)).toEqual(
      Array.from({ length: 175 }, (_, index) => lotIdFor(index * 2 + 1)),
    );
    const detailResponse = await detail(
      source.collectionId,
      `?limit=60&sort=quantity&direction=asc&filters=${filters}`,
    );
    expect(detailResponse.statusCode, detailResponse.body).toBe(200);
    const page = detailResponse.json();
    expect(page.matchingLots).toBe(lots.lots.length);
    expect(page.items).toHaveLength(60);
    expect(page.items.map((item: { lotId: string }) => item.lotId)).toEqual(
      lots.lots.slice(0, 60).map((lot: { lotId: string }) => lot.lotId),
    );
    // Optional facts and unknown marks match what the detail item carries.
    expect(lots.lots[0]).toEqual({
      lotId: lotIdFor(1),
      oracleId: ALPHA_ORACLE,
      quantity: 1,
      finish: "foil",
      condition: "near_mint",
      language: "en",
      purchasePriceAmount: "1.2500",
      purchasePriceCurrency: "USD",
      proxy: page.items[0].proxy,
      signed: page.items[0].signed,
      altered: page.items[0].altered,
      misprint: page.items[0].misprint,
    });

    const all = await get(source.collectionId, "?sort=quantity&direction=desc");
    expect(all.statusCode, all.body).toBe(200);
    expect(all.json().lots).toHaveLength(350);
    expect(all.json().lots[0].lotId).toBe(lotIdFor(350));
    expect(all.json().lots.at(-1).lotId).toBe(lotIdFor(1));
  });

  it("answers an unknown binder and a registered deck like the detail route", async () => {
    const unknownId = randomUUID();
    const [unknownLots, unknownDetail, deckLots, deckDetail] = await Promise.all([
      get(unknownId),
      detail(unknownId),
      get(deck.collectionId),
      detail(deck.collectionId),
    ]);
    expect(unknownLots.statusCode).toBe(404);
    expect(unknownLots.statusCode).toBe(unknownDetail.statusCode);
    expect(unknownLots.json()).toEqual(unknownDetail.json());
    expect(deckLots.statusCode).toBe(deckDetail.statusCode);
    if (deckLots.statusCode === 404) expect(deckLots.json()).toEqual(deckDetail.json());
    else expect(deckLots.json().collectionId).toBe(deckDetail.json().collectionId);
  });

  it("refuses more than 20,000 matching lots without truncating", async () => {
    seedLots(20_001);
    const response = await get(source.collectionId);
    expect(response.statusCode, response.body).toBe(409);
    expect(response.json()).toEqual({
      error: "Select at most 20,000 cards at once. Use a filter to narrow the list.",
    });
  });
});

it("filters owned groups by Cards price and includes registered collection heads only for owned reads", async () => {
  seedLots(2);
  const registeredId = randomUUID();
  const registered = { ...binder("Registered copies"), sourceNamespace: `deck-owned-${registeredId}` };
  const unregistered = { ...binder("Unregistered internal copies"), sourceNamespace: `deck-owned-${randomUUID()}` };
  const version = randomUUID();
  const db = user.sqlite;
  db.transaction(() => {
    for (const item of [registered, unregistered]) {
      db.prepare(
        "INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at) VALUES (?, 'manual', ?, ?)",
      ).run(item.sourceNamespace, at, at);
      db.prepare(
        "INSERT INTO collection_snapshots (id, source_namespace, operation, created_at) VALUES (?, ?, 'manual-edit', ?)",
      ).run(item.snapshotId, item.sourceNamespace, at);
      db.prepare("INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES (?, ?)").run(
        item.sourceNamespace,
        item.snapshotId,
      );
      db.prepare(
        "INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
      ).run(item.collectionId, item.sourceNamespace, item.displayName, item.displayName.toLowerCase(), at, at);
    }
    db.exec(`
      CREATE VIEW active_search_price_observations AS SELECT * FROM price_observations;
      CREATE VIEW active_search_source_snapshots AS SELECT * FROM source_snapshots;
      INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
        provider, basis, provider_item_id, purchase_uri, availability_state, available, availability_reason, observed_at,
        source_snapshot_id)
      VALUES ('${FOIL_PRINTING}', 'foil', NULL, 'USD', '0.75', 'known', NULL, 'scryfall', 'daily-estimate',
        NULL, NULL, 'known', 1, NULL, '${at}', 'catalog');
      INSERT INTO decks (id, created_at) VALUES ('${registeredId}', '${at}');
      INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
      VALUES ('${version}', '${registeredId}', 1, '${at}', 'Registered', 'no-format', '', '{}');
      INSERT INTO deck_heads (deck_id, active_version_id) VALUES ('${registeredId}', '${version}');
      INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
      VALUES ('${registeredId}', '${registered.collectionId}', '${at}', '${version}');
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, created_at)
      VALUES ('${lotIdFor(10)}', '${ALPHA_ORACLE}', '${FOIL_PRINTING}', 'foil', 'near_mint', 'en', 1,
        'manual', '${registered.sourceNamespace}', '${at}');
      INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id)
      VALUES ('${registered.snapshotId}', '${lotIdFor(10)}');
    `);
  })();
  const overview = await app.inject("/api/collection/named/collections?owned=1");
  expect(overview.statusCode, overview.body).toBe(200);
  const ids = (overview.json().collections as { collectionId: string }[]).map((item) => item.collectionId);
  expect(ids).toContain(registered.collectionId);
  expect(ids).not.toContain(unregistered.collectionId);
  expect((await detail(registered.collectionId)).statusCode).toBe(404);
  const fromDeck = await detail(registered.collectionId, "?group=card&owned=1");
  expect(fromDeck.statusCode, fromDeck.body).toBe(200);
  expect(fromDeck.json()).toMatchObject({ matchingCards: 1, items: [{ oracleId: ALPHA_ORACLE }] });
  expect((await detail(unregistered.collectionId, "?group=card&owned=1")).statusCode).toBe(404);

  const filters = encodeURIComponent(JSON.stringify([{ kind: "price", operator: "lt", value: "1" }]));
  expect((await detail(source.collectionId, `?group=card&filters=${filters}`)).statusCode).toBe(400);
  const response = await detail(source.collectionId, `?group=card&owned=1&filters=${filters}`);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ matchingCards: 1, items: [{ oracleId: ALPHA_ORACLE }] });
});
