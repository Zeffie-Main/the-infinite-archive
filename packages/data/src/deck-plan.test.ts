import { randomUUID } from "node:crypto";
import { type DeckBoard, deckDocumentSchema, type DeckPreferenceSnapshot, neutralSocialPolicy } from "@mtg-tool/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { getDeckPlan } from "./deck-plan.js";
import { createDeck } from "./deck-store.js";
import { migrateDatabase } from "./migrations.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { registerDeck } from "./registered-deck-store.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const ts = "2026-12-25T12:00:00.000Z";
const id = (kind: number, index: number) => `${kind}0000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const oracle = (index: number) => id(4, index);
const printing = (index: number) => id(5, index);
const binderA = id(7, 1);
const binderB = id(7, 2);

const unknown = { state: "unknown", reason: "not-provided" } as const;
const preferences: DeckPreferenceSnapshot = {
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
  printingChoices: { gameMedium: "paper", preferredLanguages: unknown, allowedFinishes: unknown, conditions: unknown },
  socialPolicy: neutralSocialPolicy(),
};

const cards = [
  { name: "Shared Stone", typeLine: "Artifact", price: "2.50" },
  { name: "Dearest Crown", typeLine: "Artifact", price: "10.00" },
  { name: "Unpriced Charm", typeLine: "Instant", price: null },
  { name: "Solo Scroll", typeLine: "Sorcery", price: "1.25" },
  { name: "Island", typeLine: "Basic Land — Island", price: "0.01" },
  { name: "Twin Printing", typeLine: "Creature — Human", price: "4.00" },
  { name: "Spare Priced", typeLine: "Artifact", price: "0.50" },
  { name: "Foreign Copy", typeLine: "Artifact", price: "3.00" },
  { name: "Proxy Card", typeLine: "Artifact", price: "5.00" },
  { name: "Maybeboard Card", typeLine: "Artifact", price: "2.00" },
  { name: "Registered Card", typeLine: "Artifact", price: "7.00" },
  { name: "Unknown Lot Printing", typeLine: "Artifact", price: "1.00" },
] as const;

const fact = (value: unknown) =>
  value === undefined ? { state: "unknown", reason: "not-provided" } : { state: "known", value };

let connection: DatabaseConnection;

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

function addLot(
  collectionId: string,
  options: {
    oracleIndex?: number | null;
    printingIndex?: number;
    quantity?: number;
    language?: string;
    mergedProxyState?: string | null;
  },
) {
  const lotId = randomUUID();
  const namespace = `collection-${collectionId}`;
  const oracleId = options.oracleIndex === null ? null : oracle(options.oracleIndex ?? 0);
  const printingId = printing(options.printingIndex ?? options.oracleIndex ?? 11);
  connection.sqlite
    .prepare(`INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, created_at, merged_proxy_state)
      VALUES (?, ?, ?, 'nonfoil', 'near_mint', ?, ?, 'manual', ?, ?, ?)`)
    .run(
      lotId,
      oracleId,
      printingId,
      options.language ?? "en",
      options.quantity ?? 1,
      namespace,
      ts,
      options.mergedProxyState ?? null,
    );
  connection.sqlite
    .prepare(`INSERT INTO collection_snapshot_lots
      SELECT active_snapshot_id, ? FROM collection_source_heads WHERE source_namespace = ?`)
    .run(lotId, namespace);
  return lotId;
}

let entryCounter = 0;
type EntrySpec = {
  oracleIndex?: number;
  printingIndex?: number;
  quantity?: number;
  board?: DeckBoard;
  name?: string;
  unknown?: boolean;
};

function addDeck(index: number, title: string, entries: EntrySpec[]) {
  const deckId = id(1, index);
  const versionId = id(2, index);
  const document = deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: ts,
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: ts,
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: entries.map((spec) => {
        entryCounter += 1;
        const oracleIndex = spec.oracleIndex ?? 0;
        return {
          entryId: id(3, entryCounter),
          board: spec.board ?? "mainboard",
          quantity: spec.quantity ?? 1,
          name: spec.unknown ? (spec.name ?? "Mystery Entry") : (spec.name ?? cards[oracleIndex]!.name),
          identity: spec.unknown
            ? { state: "unknown", unresolvedId: id(8, entryCounter), reason: "unresolved" }
            : { state: "known", oracleId: oracle(oracleIndex) },
          printing: spec.unknown
            ? { state: "unlocked" }
            : {
                state: "printing",
                printingId: printing(spec.printingIndex ?? oracleIndex),
                finish: { state: "exact", value: "nonfoil" },
              },
        };
      }),
    },
  });
  return createDeck(connection, document);
}

function plan(deckIds: string[], share = false) {
  const result = getDeckPlan(connection, deckIds, share);
  if (result.state !== "planned") throw new Error(`Expected a plan, got ${result.state}`);
  return result.plan;
}

beforeEach(() => {
  entryCounter = 0;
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
      VALUES ('fixture', 'scryfall', 'all-cards', '${ts}', 'known', NULL, '${ts}', '${"a".repeat(64)}', 'v1', 'active');
    `);
  })();
  const insertCard = (index: number, card: { name: string; typeLine: string; price: string | null }) => {
    connection.sqlite
      .prepare(`INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES (?, ?, 'normal', '["G"]', 1, 'fixture')`)
      .run(oracle(index), card.name);
    connection.sqlite
      .prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, rarity, rarity_state, rarity_reason, games_json,
        schema_version, source_snapshot_id)
        VALUES (?, ?, 'known', ?, 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known', 'common', 'known', NULL, '["paper"]', 1, 'fixture')`)
      .run(printing(index), oracle(index), card.name);
    connection.sqlite.prepare("INSERT INTO printing_finishes VALUES (?, 'nonfoil')").run(printing(index));
    connection.sqlite
      .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, 0, ?, ?)")
      .run(
        oracle(index),
        card.name,
        JSON.stringify({
          faceIndex: 0,
          name: card.name,
          manaCost: fact(undefined),
          typeLine: fact(card.typeLine),
          oracleText: fact(undefined),
          colors: fact(card.typeLine.startsWith("Basic") ? [] : ["G"]),
          power: fact(undefined),
          toughness: fact(undefined),
          loyalty: fact(undefined),
          defense: fact(undefined),
        }),
      );
    if (card.price !== null)
      connection.sqlite
        .prepare(`INSERT INTO price_observations (printing_id, finish, currency, amount_text, amount_state, provider,
          basis, availability_state, availability_reason, observed_at, source_snapshot_id)
          VALUES (?, 'nonfoil', 'USD', ?, 'known', 'scryfall', 'daily-estimate', 'unknown', 'not-provided', ?, 'fixture')`)
        .run(printing(index), card.price, ts);
  };
  cards.forEach((card, index) => insertCard(index, card));
  // A second, cheaper printing of Twin Printing so different printings meet on one card.
  connection.sqlite
    .prepare(`INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name,
      collector_number, language, released_at, released_at_state, rarity, rarity_state, rarity_reason, games_json,
      schema_version, source_snapshot_id)
      VALUES (?, ?, 'known', ?, 'tst2', 'Test Set Two', '2', 'en', '2026-06-01', 'known', 'common', 'known', NULL, '["paper"]', 1, 'fixture')`)
    .run(printing(60), oracle(5), cards[5]!.name);
  connection.sqlite.prepare("INSERT INTO printing_finishes VALUES (?, 'nonfoil')").run(printing(60));
  connection.sqlite
    .prepare(`INSERT INTO price_observations (printing_id, finish, currency, amount_text, amount_state, provider,
      basis, availability_state, availability_reason, observed_at, source_snapshot_id)
      VALUES (?, 'nonfoil', 'USD', '2.00', 'known', 'scryfall', 'daily-estimate', 'unknown', 'not-provided', ?, 'fixture')`)
    .run(printing(60), ts);
  addBinder(binderA, "Alpha");
  addBinder(binderB, "Bravo");
});

afterEach(() => {
  connection.close();
});

it("counts shared shortages dearest first, unpriced last, and keeps single-deck cards in the other list", () => {
  const alpha = addDeck(1, "Alpha Deck", [
    { oracleIndex: 0 },
    { oracleIndex: 1 },
    { oracleIndex: 2 },
    { oracleIndex: 3, quantity: 2 },
    { oracleIndex: 4, quantity: 5 },
    { oracleIndex: 9, board: "maybeboard" },
  ]);
  const bravo = addDeck(2, "Bravo Deck", [
    { oracleIndex: 0 },
    { oracleIndex: 1, quantity: 2 },
    { oracleIndex: 2 },
    { oracleIndex: 4, quantity: 5 },
    { oracleIndex: 9, board: "considering" },
  ]);
  addLot(binderA, { oracleIndex: 0, quantity: 1 });
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards.map((card) => card.name)).toEqual(["Dearest Crown", "Shared Stone", "Unpriced Charm"]);
  const crown = result.shared.cards[0]!;
  expect(crown).toMatchObject({
    have: 0,
    need: 3,
    missing: 3,
    unitPrice: "10.00",
    cost: "30.00",
  });
  expect(crown.decks.map(({ title, quantity }) => ({ title, quantity }))).toEqual([
    { title: "Alpha Deck", quantity: 1 },
    { title: "Bravo Deck", quantity: 2 },
  ]);
  expect(result.shared.cards[1]).toMatchObject({
    name: "Shared Stone",
    have: 1,
    need: 2,
    missing: 1,
    unitPrice: "2.50",
    cost: "2.50",
  });
  expect(result.shared.cards[2]).toMatchObject({
    name: "Unpriced Charm",
    have: 0,
    need: 2,
    missing: 2,
    unitPrice: null,
    cost: null,
  });
  expect(result.shared).toMatchObject({ missingCopies: 6, cost: "32.50", unpricedCards: 1 });
  expect(result.other.cards.map((card) => card.name)).toEqual(["Solo Scroll"]);
  expect(result.other.cards[0]).toMatchObject({ have: 0, need: 2, missing: 2, cost: "2.50" });
  expect(result.other).toMatchObject({ missingCopies: 2, cost: "2.50", unpricedCards: 0 });
  expect(result.unmatchedDeckEntries).toBe(0);
  expect(result.unmatchedLotCopies).toBe(0);
});

it("does not list cards when the binders already have enough real copies", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0 }]);
  addLot(binderA, { oracleIndex: 0, quantity: 2 });
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards).toEqual([]);
  expect(result.other.cards).toEqual([]);
  expect(result.shared.missingCopies).toBe(0);
  expect(result.shared.cost).toBeNull();
});

it("counts different printings of one card and foreign-language copies together", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 5, printingIndex: 5 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 5, printingIndex: 60 }]);
  addLot(binderA, { oracleIndex: 5, printingIndex: 60, language: "ja" });
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards).toHaveLength(1);
  expect(result.shared.cards[0]).toMatchObject({
    name: "Twin Printing",
    have: 1,
    need: 2,
    missing: 1,
    unitPrice: "2.00",
    cost: "2.00",
  });
});

it("leaves proxies out of the real copies", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 8 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 8 }]);
  addLot(binderA, { oracleIndex: 8, quantity: 5, mergedProxyState: "true" });
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards[0]).toMatchObject({ name: "Proxy Card", have: 0, need: 2, missing: 2 });
});

it("does not count a registered deck's copies and refuses to plan a registered deck", () => {
  const registered = addDeck(9, "Registered Deck", [{ oracleIndex: 10 }]);
  const lotId = addLot(binderA, { oracleIndex: 10 });
  registerDeck(connection, {
    deckId: registered.deckId,
    builtVersionId: registered.version.versionId,
    selections: [{ collectionId: binderA, lots: [{ lotId, quantity: 1 }] }],
    registeredAt: ts,
  });
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 10 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 10 }]);
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards[0]).toMatchObject({ name: "Registered Card", have: 0, need: 2, missing: 2 });
  expect(getDeckPlan(connection, [alpha.deckId, registered.deckId])).toEqual({
    state: "deck-registered",
    deckId: registered.deckId,
  });
});

it("hands out owned copies in the chosen deck order and swapping the order swaps the copy", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0 }]);
  addLot(binderA, { oracleIndex: 0, quantity: 1 });
  const bravoFirst = plan([bravo.deckId, alpha.deckId]);
  expect(bravoFirst.shared.cards).toHaveLength(1);
  expect(bravoFirst.shared.cards[0]!.decks.map(({ title, quantity, gets }) => ({ title, quantity, gets }))).toEqual([
    { title: "Bravo Deck", quantity: 1, gets: 1 },
    { title: "Alpha Deck", quantity: 1, gets: 0 },
  ]);
  const alphaFirst = plan([alpha.deckId, bravo.deckId]);
  expect(alphaFirst.shared.cards[0]!.decks.map(({ title, quantity, gets }) => ({ title, quantity, gets }))).toEqual([
    { title: "Alpha Deck", quantity: 1, gets: 1 },
    { title: "Bravo Deck", quantity: 1, gets: 0 },
  ]);
});

it("gives a deck wanting two copies the one copy left", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0, quantity: 2 }]);
  addLot(binderA, { oracleIndex: 0, quantity: 2 });
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards[0]).toMatchObject({ have: 2, need: 3, missing: 1 });
  expect(result.shared.cards[0]!.decks.map(({ title, quantity, gets }) => ({ title, quantity, gets }))).toEqual([
    { title: "Alpha Deck", quantity: 1, gets: 1 },
    { title: "Bravo Deck", quantity: 2, gets: 1 },
  ]);
});

it("shares one owned copy across the decks and leaves the card out when every deck has it", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0 }]);
  addLot(binderA, { oracleIndex: 0, quantity: 1 });
  const result = plan([alpha.deckId, bravo.deckId], true);
  expect(result.shared.cards).toEqual([]);
  expect(result.other.cards).toEqual([]);
  expect(result.shared.missingCopies).toBe(0);
});

it("uses the largest quantity when sharing copies between decks", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0, quantity: 2 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0, quantity: 1 }]);
  addLot(binderA, { oracleIndex: 0, quantity: 1 });
  const result = plan([alpha.deckId, bravo.deckId], true);
  const card = result.shared.cards[0]!;
  expect(card).toMatchObject({ have: 1, need: 2, missing: 1, unitPrice: "2.50", cost: "2.50" });
  expect(card.decks.map(({ title, quantity, gets }) => ({ title, quantity, gets }))).toEqual([
    { title: "Alpha Deck", quantity: 2, gets: 1 },
    { title: "Bravo Deck", quantity: 1, gets: 1 },
  ]);
});

it("keeps a registered deck's copies unavailable with sharing on", () => {
  const registered = addDeck(9, "Registered Deck", [{ oracleIndex: 10 }]);
  const lotId = addLot(binderA, { oracleIndex: 10 });
  registerDeck(connection, {
    deckId: registered.deckId,
    builtVersionId: registered.version.versionId,
    selections: [{ collectionId: binderA, lots: [{ lotId, quantity: 1 }] }],
    registeredAt: ts,
  });
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 10 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 10, quantity: 2 }]);
  const result = plan([alpha.deckId, bravo.deckId], true);
  expect(result.shared.cards[0]).toMatchObject({ name: "Registered Card", have: 0, need: 2, missing: 2 });
  expect(result.shared.cards[0]!.decks.map(({ title, quantity, gets }) => ({ title, quantity, gets }))).toEqual([
    { title: "Alpha Deck", quantity: 1, gets: 0 },
    { title: "Bravo Deck", quantity: 2, gets: 0 },
  ]);
  expect(getDeckPlan(connection, [alpha.deckId, registered.deckId], true)).toEqual({
    state: "deck-registered",
    deckId: registered.deckId,
  });
});

it("counts the basic land copies it skips", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 4, quantity: 5 }, { oracleIndex: 0 }]);
  const bravo = addDeck(2, "Bravo Deck", [
    { oracleIndex: 4, quantity: 7 },
    { oracleIndex: 0 },
    { oracleIndex: 4, quantity: 3, board: "maybeboard" },
  ]);
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.basicLandsSkipped).toBe(12);
});

it("reports the oldest observation date among the prices it used", () => {
  const updateDate = connection.sqlite.prepare(
    "UPDATE price_observations SET observed_at = ? WHERE printing_id = ? AND finish = 'nonfoil'",
  );
  updateDate.run("2026-12-21T12:00:00.000Z", printing(1));
  updateDate.run("2026-12-20T12:00:00.000Z", printing(0));
  // The dearer printing of Twin Printing is unused, so its older date must not count.
  updateDate.run("2026-12-01T12:00:00.000Z", printing(5));
  updateDate.run("2026-12-22T12:00:00.000Z", printing(60));
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0 }, { oracleIndex: 1 }, { oracleIndex: 5 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0 }, { oracleIndex: 1 }, { oracleIndex: 5 }]);
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards.find((card) => card.name === "Twin Printing")?.unitPrice).toBe("2.00");
  expect(result.pricesFrom).toBe("2026-12-20T12:00:00.000Z");
});

it("reports no price date when no card has a price", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 2 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 2 }]);
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards.map((card) => card.name)).toEqual(["Unpriced Charm"]);
  expect(result.shared.cost).toBeNull();
  expect(result.pricesFrom).toBeNull();
});

it("ignores basic lands and ignored boards and reports unmatched entries and lots", () => {
  const alpha = addDeck(1, "Alpha Deck", [
    { oracleIndex: 4, quantity: 5 },
    { oracleIndex: 9, board: "maybeboard" },
    { oracleIndex: 9, board: "considering", unknown: true },
    { unknown: true },
  ]);
  const bravo = addDeck(2, "Bravo Deck", [
    { oracleIndex: 4, quantity: 5 },
    { unknown: true, board: "sideboard" },
  ]);
  addLot(binderA, { oracleIndex: 4, quantity: 10 });
  addLot(binderB, { oracleIndex: null, printingIndex: 11, quantity: 4 });
  const result = plan([alpha.deckId, bravo.deckId]);
  expect(result.shared.cards).toEqual([]);
  expect(result.other.cards).toEqual([]);
  expect(result.unmatchedDeckEntries).toBe(2);
  expect(result.unmatchedLotCopies).toBe(4);
});

it("writes nothing while planning", () => {
  const alpha = addDeck(1, "Alpha Deck", [{ oracleIndex: 0 }]);
  const bravo = addDeck(2, "Bravo Deck", [{ oracleIndex: 0 }]);
  addLot(binderA, { oracleIndex: 0, quantity: 1 });
  const totalChanges = connection.sqlite.prepare("SELECT total_changes()").pluck();
  const before = totalChanges.get();
  plan([alpha.deckId, bravo.deckId]);
  plan([alpha.deckId, bravo.deckId], true);
  expect(totalChanges.get()).toBe(before);
});
