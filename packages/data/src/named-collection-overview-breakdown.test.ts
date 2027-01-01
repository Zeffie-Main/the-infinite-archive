import { randomUUID } from "node:crypto";
import { type DeckDocument, namedCollectionOverviewBreakdownSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { createDeck } from "./deck-store.js";
import { migrateDatabase } from "./migrations.js";
import { getNamedCollectionOverviewBreakdown, listNamedCollectionOverview } from "./named-collection-read.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { capturePriceHistory, openPriceHistory } from "./price-history.js";
import { registerDeck } from "./registered-deck-store.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const ts = "2026-12-20T12:00:00.000Z";
const id = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const oracle = (index: number) => id(4, index);
const printing = (index: number) => id(5, index);
const binderA = id(7, 1);
const binderB = id(7, 2);
const deckId = id(1, 1);
const versionId = id(2, 1);

type Face = { typeLine: string; colors?: string[]; manaCost?: string };
const card = (name: string, rarity: string | null, price: string | null, ...faces: Face[]) => ({
  name,
  rarity,
  price,
  faces,
});
const cards = [
  card("Gold Bear", "uncommon", "1.10", { typeLine: "Creature — Bear", colors: ["G", "W"] }),
  // Double-faced: the front face decides the type, both faces decide the color.
  card(
    "Night Walker",
    "mythic",
    "20.05",
    { typeLine: "Creature — Human", colors: ["U"] },
    { typeLine: "Legendary Planeswalker — Night", colors: ["B"] },
  ),
  card("Green Forest", "common", "0.10", { typeLine: "Basic Land — Forest", colors: [] }),
  card("Tin Golem", "common", "0.35", { typeLine: "Artifact Creature — Golem", colors: [] }),
  card("Priceless Bolt", "rare", null, { typeLine: "Instant", colors: ["R"] }),
  card("Odd Relic", null, "3.33", { typeLine: "Artifact", colors: [] }),
  card("Bonus Seal", "bonus", "7.00", { typeLine: "Enchantment", colors: ["B"] }),
  card("Siege", "rare", "2.00", { typeLine: "Battle — Siege", colors: ["R"] }),
  card("Land Creature", "rare", "4.00", { typeLine: "Land Creature — Dryad", colors: ["G"] }),
  // Split faces carry a mana cost and no colors.
  card(
    "Split Card",
    "uncommon",
    "0.50",
    { typeLine: "Sorcery", manaCost: "{1}{U}" },
    { typeLine: "Instant", manaCost: "{2}{U}" },
  ),
] as const;

const fact = (value: unknown) =>
  value === undefined ? { state: "unknown", reason: "not-provided" } : { state: "known", value };

let connection: DatabaseConnection;
let history: DatabaseConnection;

function addBinder(collectionId: string, displayName: string) {
  connection.sqlite.transaction(() =>
    createEmptyNamedCollection(connection.sqlite, {
      collectionId,
      sourceNamespace: `collection-${collectionId}`,
      snapshotId: randomUUID(),
      displayName,
      createdAt: ts,
    }),
  )();
}

function addLot(collectionId: string, index: number, quantity: number): string {
  const lotId = randomUUID();
  const namespace = `collection-${collectionId}`;
  connection.sqlite
    .prepare(`INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, created_at) VALUES (?, ?, ?, 'nonfoil', 'near_mint', 'en', ?, 'manual', ?, ?)`)
    .run(lotId, oracle(index), printing(index), quantity, namespace, ts);
  connection.sqlite
    .prepare(`INSERT INTO collection_snapshot_lots
      SELECT active_snapshot_id, ? FROM collection_source_heads WHERE source_namespace = ?`)
    .run(lotId, namespace);
  return lotId;
}

beforeEach(() => {
  history = openPriceHistory(":memory:");
  connection = openDatabase(":memory:");
  migrateDatabase(connection);
  connection.sqlite.pragma("recursive_triggers=ON");
  connection.sqlite.transaction(() => {
    connection.sqlite.exec(`
      CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(connection.sqlite);
    installRegisteredDeckSchema(connection.sqlite);
    connection.sqlite.exec(`
      CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT,
        oracle_id_state TEXT NOT NULL, oracle_id_reason TEXT, UNIQUE(printing_id, oracle_id));
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('fixture', 'fixture', 'all-cards', '${ts}', 'known', NULL, '${ts}', '${"a".repeat(64)}', 'v1', 'active');
    `);
  })();
  cards.forEach(({ name, rarity, price, faces }, index) => {
    connection.sqlite
      .prepare(`INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES (?, ?, 'normal', '["G"]', 1, 'fixture')`)
      .run(oracle(index), name);
    connection.sqlite
      .prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, rarity, rarity_state, rarity_reason, games_json,
        schema_version, source_snapshot_id)
        VALUES (?, ?, 'known', ?, 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known', ?, ?, ?, '["paper"]', 1, 'fixture')`)
      .run(printing(index), oracle(index), name, rarity, rarity ? "known" : "unknown", rarity ? null : "missing");
    connection.sqlite.prepare("INSERT INTO printing_finishes VALUES (?, 'nonfoil')").run(printing(index));
    faces.forEach(({ typeLine, colors, manaCost }: Face, face) =>
      connection.sqlite
        .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, ?, ?, ?)")
        .run(
          oracle(index),
          face,
          name,
          JSON.stringify({ typeLine: fact(typeLine), colors: fact(colors), manaCost: fact(manaCost) }),
        ),
    );
    if (price)
      connection.sqlite
        .prepare(`INSERT INTO price_observations (printing_id, finish, currency, amount_text, amount_state, provider,
          basis, availability_state, availability_reason, observed_at, source_snapshot_id)
          VALUES (?, 'nonfoil', 'USD', ?, 'known', 'scryfall', 'daily-estimate', 'unknown', 'not-provided', ?, 'fixture')`)
        .run(printing(index), price, ts);
  });
  addBinder(binderA, "Alpha");
  addBinder(binderB, "Bravo");
});
afterEach(() => {
  history.close();
  connection.close();
});

function breakdown(now?: string, collectionId?: string) {
  const result = getNamedCollectionOverviewBreakdown(
    connection,
    now ? { history, now: new Date(now) } : undefined,
    collectionId,
  );
  namedCollectionOverviewBreakdownSchema.parse(result);
  if (result.state !== "available") throw new Error("unavailable");
  return result;
}

/** Nonzero buckets only, as "quantity value". */
const shown = (buckets: Record<string, { quantity: number; value: string }>) =>
  Object.fromEntries(
    Object.entries(buckets).flatMap(([key, { quantity, value }]) => (quantity ? [[key, `${quantity} ${value}`]] : [])),
  );

function expectSumsMatchOverview() {
  const overview = listNamedCollectionOverview(connection);
  if (overview.state !== "available") throw new Error("unavailable");
  const quantity = overview.collections.reduce((sum, binder) => sum + binder.totalQuantity, 0);
  const cents = overview.collections.reduce(
    (sum, { currentValue }) =>
      sum + (currentValue.state === "known" ? Math.round(Number(currentValue.amount) * 100) : 0),
    0,
  );
  const result = breakdown();
  for (const buckets of [result.color, result.type, result.rarity]) {
    const rows = Object.values(buckets);
    expect(rows.reduce((sum, row) => sum + row.quantity, 0)).toBe(quantity);
    expect(rows.reduce((sum, row) => sum + Math.round(Number(row.value) * 100), 0)).toBe(cents);
  }
}

it("counts every binder copy once per breakdown and matches the overview totals to the cent", () => {
  cards.forEach((_, index) => addLot(index % 2 ? binderA : binderB, index, index + 1));
  addLot(binderA, 0, 3); // the same card in both binders
  const result = breakdown();
  expect(shown(result.color)).toEqual({
    blue: "10 5.00",
    black: "7 49.00",
    red: "13 16.00",
    green: "9 36.00",
    multicolor: "6 44.50",
    colorless: "13 21.68",
  });
  expect(shown(result.type)).toEqual({
    creature: "10 45.90",
    instant: "5 0.00",
    sorcery: "10 5.00",
    artifact: "6 19.98",
    enchantment: "7 49.00",
    land: "12 36.30",
    other: "8 16.00",
  });
  expect(shown(result.rarity)).toEqual({
    mythic: "2 40.10",
    rare: "22 52.00",
    uncommon: "14 9.40",
    common: "7 1.70",
    other: "13 68.98",
  });
  expectSumsMatchOverview();
});

it("counts one binder's own copies when a binder id is given and leaves the all-binders answer unchanged", () => {
  addLot(binderA, 0, 2);
  addLot(binderA, 2, 1);
  addLot(binderB, 0, 3);
  addLot(binderB, 3, 4);
  const all = breakdown();
  const alpha = breakdown(undefined, binderA);
  const overview = listNamedCollectionOverview(connection);
  if (overview.state !== "available") throw new Error("unavailable");
  const own = overview.collections.find((binder) => binder.collectionId === binderA)!;
  expect(own.totalQuantity).toBe(3);
  expect(own.currentValue.state).toBe("known");
  const cents = own.currentValue.state === "known" ? Math.round(Number(own.currentValue.amount) * 100) : 0;
  for (const buckets of [alpha.color, alpha.type, alpha.rarity]) {
    const rows = Object.values(buckets);
    expect(rows.reduce((sum, row) => sum + row.quantity, 0)).toBe(own.totalQuantity);
    expect(rows.reduce((sum, row) => sum + Math.round(Number(row.value) * 100), 0)).toBe(cents);
  }
  expect(shown(alpha.color)).toEqual({ colorless: "1 0.10", multicolor: "2 2.20" });
  expect(shown(alpha.type)).toEqual({ creature: "2 2.20", land: "1 0.10" });
  expect(shown(alpha.rarity)).toEqual({ uncommon: "2 2.20", common: "1 0.10" });
  expect(alpha.registeredDecks).toEqual([]);
  expect(shown(all.color)).toEqual({ colorless: "5 1.50", multicolor: "5 5.50" });
  expect(breakdown()).toEqual(all);
});

it("reports an empty binder breakdown and an unknown binder id", () => {
  const empty = breakdown(undefined, binderB);
  for (const buckets of [empty.color, empty.type, empty.rarity]) {
    for (const row of Object.values(buckets)) expect(row).toEqual({ quantity: 0, value: "0.00" });
  }
  expect(empty.weekChange).toBeNull();
  expect(empty.registeredDecks).toEqual([]);
  expect(getNamedCollectionOverviewBreakdown(connection, undefined, id(7, 99))).toEqual({ state: "not-found" });
});

it("lists a registered deck by the binders its copies came from and leaves them out of the breakdown", () => {
  const golem = addLot(binderA, 3, 5);
  const bear = addLot(binderA, 0, 2);
  const relic = addLot(binderB, 5, 4);
  const unknown = { state: "unknown", reason: "not-provided" } as const;
  createDeck(connection, {
    schemaVersion: 1,
    deckId,
    createdAt: ts,
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: ts,
      title: "Golem Parade",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences: {
        schemaVersion: 1,
        budget: unknown,
        collectionMode: unknown,
        availability: unknown,
        strategy: unknown,
        normalizedStrategyTags: unknown,
        powerIntent: unknown,
        complexity: unknown,
        proxies: unknown,
        infiniteCombos: unknown,
        tutors: unknown,
        reservedList: unknown,
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: unknown,
          allowedFinishes: unknown,
          conditions: unknown,
        },
        socialPolicy: neutralSocialPolicy(),
      },
      entries: [
        [3, 3],
        [0, 2],
        [5, 1],
      ].map(([index, quantity]) => ({
        entryId: id(3, index!),
        board: "mainboard",
        quantity,
        name: cards[index!]!.name,
        identity: { state: "known", oracleId: oracle(index!) },
        printing: { state: "printing", printingId: printing(index!), finish: { state: "exact", value: "nonfoil" } },
      })),
    },
  } as unknown as DeckDocument);
  registerDeck(connection, {
    deckId,
    builtVersionId: versionId,
    selections: [
      {
        collectionId: binderA,
        lots: [
          { lotId: golem, quantity: 3 },
          { lotId: bear, quantity: 2 },
        ],
      },
      { collectionId: binderB, lots: [{ lotId: relic, quantity: 1 }] },
    ],
    registeredAt: "2026-12-21T12:00:00.000Z",
  });

  const result = breakdown();
  expect(result.registeredDecks).toEqual([
    {
      deckId,
      title: "Golem Parade",
      value: "6.58",
      binders: [
        { collectionId: binderA, displayName: "Alpha", quantity: 5 },
        { collectionId: binderB, displayName: "Bravo", quantity: 1 },
      ],
    },
  ]);
  expect(shown(result.type)).toEqual({ creature: "2 0.70", artifact: "3 9.99" });
  const alpha = breakdown(undefined, binderA);
  expect(alpha.registeredDecks).toEqual([]);
  expect(shown(alpha.type)).toEqual({ creature: "2 0.70" });
  expectSumsMatchOverview();
});

it("compares the same copies at last week's prices and stays silent without them", () => {
  addLot(binderA, 0, 2);
  addLot(binderB, 5, 1);
  addLot(binderB, 6, 1);
  const capture = (day: string, prices: Record<number, string>) =>
    capturePriceHistory(history, {
      day,
      capturedAt: `${day}T12:00:00.000Z`,
      sourceSnapshotId: null,
      observations: Object.entries(prices).map(([index, amount]) => ({
        printingId: printing(Number(index)),
        finish: "nonfoil",
        currency: "USD",
        amount,
      })),
    });
  expect(breakdown().weekChange).toBeNull();
  expect(breakdown(ts).weekChange).toBeNull();
  capture("2026-12-13", { 0: "1.00", 5: "5.00" });
  expect(breakdown(ts).weekChange).toBeNull();
  // Card 6 gains its first price today: that is not a gain in value.
  capture("2026-12-20", { 0: "1.10", 5: "3.33", 6: "7.00" });
  expect(breakdown(ts).weekChange).toBe("-1.47");
  expect(breakdown(ts, binderA).weekChange).toBe("0.20");
  expect(breakdown(ts, binderB).weekChange).toBe("-1.67");
  // An old last capture says nothing about this week, nor does one 9 days before the latest.
  expect(breakdown("2026-12-24T12:00:00.000Z").weekChange).toBeNull();
  capture("2026-12-22", { 0: "9.00" });
  expect(breakdown("2026-12-22T12:00:00.000Z").weekChange).toBeNull();
});

it("reports absent named metadata instead of an empty breakdown", () => {
  const empty = openDatabase(":memory:");
  expect(getNamedCollectionOverviewBreakdown(empty)).toEqual({
    state: "unavailable",
    reason: "named-collection-metadata-absent",
  });
  empty.close();
});
