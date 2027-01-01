import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeckDocument,
  type DeckEntry,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCatalogUserWrite } from "./catalog-user-write-context.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import { prepareRegisteredDeckRegistrationUserWrite } from "./catalog-user-writes.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { appendDeckVersion, createDeck, getActiveDeck } from "./deck-store.js";
import { migrateDatabase } from "./migrations.js";
import { entriesShowingCopies } from "./registered-deck-document.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { getRegisteredDeck, readCollectionOwnedTotals, readDeckOwnedCopies } from "./registered-deck-read.js";
import { applyRegisteredDeckRegistration, planRegisteredDeckRegistration } from "./registered-deck-registration.js";
import {
  moveCollectionLots,
  RegisteredDeckError,
  registerDeck,
  updateRegisteredDeck,
} from "./registered-deck-store.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const ts = "2026-11-02T12:00:00.000Z";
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

const cards = [
  {
    oracleId: "40000000-0000-4000-8000-000000000001",
    printingId: "50000000-0000-4000-8000-000000000001",
    name: "Card One",
  },
  {
    oracleId: "40000000-0000-4000-8000-000000000002",
    printingId: "50000000-0000-4000-8000-000000000002",
    name: "Card Two",
  },
  {
    oracleId: "40000000-0000-4000-8000-000000000003",
    printingId: "50000000-0000-4000-8000-000000000003",
    name: "Card Three",
    typeLine: "Creature — Test",
  },
  {
    oracleId: "40000000-0000-4000-8000-000000000004",
    printingId: "50000000-0000-4000-8000-000000000004",
    name: "Island",
    typeLine: "Basic Land — Island",
  },
] as const;
const ids = {
  deck: "10000000-0000-4000-8000-000000000001",
  version: "20000000-0000-4000-8000-000000000001",
  version2: "20000000-0000-4000-8000-000000000002",
  entry: "30000000-0000-4000-8000-000000000001",
  entryTwo: "30000000-0000-4000-8000-000000000002",
  entryThree: "30000000-0000-4000-8000-000000000003",
  entryFour: "30000000-0000-4000-8000-000000000004",
  binderA: "70000000-0000-4000-8000-000000000001",
  binderB: "70000000-0000-4000-8000-000000000002",
  lotOne: "90000000-0000-4000-8000-000000000001",
  lotTwo: "90000000-0000-4000-8000-000000000002",
  lotThree: "90000000-0000-4000-8000-000000000003",
  lotFour: "90000000-0000-4000-8000-000000000004",
  targetDeck: "10000000-0000-4000-8000-000000000003",
  targetVersion: "20000000-0000-4000-8000-000000000003",
  targetVersionTwo: "20000000-0000-4000-8000-000000000004",
  targetEntry: "30000000-0000-4000-8000-000000000003",
  targetEntryTwo: "30000000-0000-4000-8000-000000000004",
} as const;

/** A complete strict card-face fact object; readBuildabilityBasicFacts reads typeLine. */
function faceFacts(card: (typeof cards)[number]): object {
  return {
    faceIndex: 0,
    name: card.name,
    manaCost: unknown,
    typeLine: { state: "known", value: card.typeLine },
    oracleText: unknown,
    colors: unknown,
    power: unknown,
    toughness: unknown,
    loyalty: unknown,
    defense: unknown,
  };
}

interface EntrySpec {
  entryId: string;
  card: number;
  quantity: number;
  board?: DeckEntry["board"];
}

function document(
  versionId: string,
  entries: EntrySpec[],
  revision = 1,
  deckId: string = ids.deck,
  title = "Fixture deck",
  previousVersionId: string | null = revision === 1 ? null : ids.version,
): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: ts,
    version: {
      versionId,
      revision,
      previousVersionId,
      createdAt: ts,
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: entries.map((spec) => ({
        entryId: spec.entryId,
        board: spec.board ?? "mainboard",
        quantity: spec.quantity,
        name: cards[spec.card]!.name,
        identity: { state: "known", oracleId: cards[spec.card]!.oracleId },
        printing: {
          state: "printing",
          printingId: cards[spec.card]!.printingId,
          finish: { state: "exact", value: "nonfoil" },
        },
      })),
    },
  });
}

function fixture(): DatabaseConnection {
  const connection = openDatabase(":memory:");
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
    `);
  })();
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
    VALUES ('fixture-snapshot', 'fixture', 'all-cards', '${ts}', 'known', NULL, '${ts}', '${"a".repeat(64)}', 'fixture-v1', 'active');
  `);
  for (const card of cards) {
    connection.sqlite
      .prepare(`
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES (?, ?, 'normal', '[]', 1, 'fixture-snapshot')
      `)
      .run(card.oracleId, card.name);
    connection.sqlite
      .prepare(`
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
          set_name, collector_number, language, released_at, released_at_state, released_at_reason, rarity,
          rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id)
        VALUES (?, ?, 'known', NULL, ?, 'tst', 'Test Set', '1', 'en', '2026-01-01', 'known', NULL, 'common',
          'known', NULL, '["paper"]', 1, 'fixture-snapshot')
      `)
      .run(card.printingId, card.oracleId, card.name);
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
      .run(card.printingId);
    connection.sqlite
      .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, 0, ?, ?)")
      .run(card.oracleId, card.name, JSON.stringify(faceFacts(card)));
  }
  return connection;
}

function binder(connection: DatabaseConnection, collectionId: string, displayName: string): void {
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
  connection: DatabaseConnection,
  collectionId: string,
  lotId: string,
  card: number,
  quantity: number,
  identity?: { oracleId: string | null; printingId: string },
): void {
  const scope = connection.sqlite
    .prepare(`
      SELECT collection.source_namespace AS namespace, head.active_snapshot_id AS snapshotId
      FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      WHERE collection.id = ?
    `)
    .get(collectionId) as { namespace: string; snapshotId: string };
  connection.sqlite
    .prepare(`
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, created_at)
      VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', ?, 'manual', ?, ?)
    `)
    .run(
      lotId,
      identity ? identity.oracleId : cards[card]!.oracleId,
      identity?.printingId ?? cards[card]!.printingId,
      quantity,
      scope.namespace,
      ts,
    );
  connection.sqlite
    .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
    .run(scope.snapshotId, lotId);
}

function alternatePrinting(connection: DatabaseConnection): string {
  const otherPrinting = "50000000-0000-4000-8000-000000000099";
  connection.sqlite
    .prepare(`INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
      released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id
    ) VALUES (?, ?, 'known', 'Card One', 'other', 'Other Set', '99', 'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'fixture-snapshot')`)
    .run(otherPrinting, cards[0]!.oracleId);
  connection.sqlite
    .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil'), (?, 'foil')")
    .run(otherPrinting, otherPrinting);
  return otherPrinting;
}

function activeLots(connection: DatabaseConnection, collectionId: string): { id: string; quantity: number }[] {
  return connection.sqlite
    .prepare(`
      SELECT lot.id, lot.quantity FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE collection.id = ? ORDER BY lot.id
    `)
    .all(collectionId) as { id: string; quantity: number }[];
}

const options = (collectionIds: string[]) => ({
  collectionIds,
  boards: ["commander", "companion", "mainboard"] as DeckEntry["board"][],
  includeBasicLands: true,
  useSpecifiedVersions: true,
  lookInOtherDecks: false,
  allowProxies: false,
  languages: null,
});

const temporaryDirectories: string[] = [];
async function temporaryDirectory(): Promise<string> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-registration-"));
  temporaryDirectories.push(directory);
  return directory;
}

/** Every user-owned row that a reviewed move may touch, for a zero-mutation assertion. */
function storeDigest(target: DatabaseConnection): string {
  const tables = [
    "inventory_lots",
    "collection_snapshots",
    "collection_source_heads",
    "collection_snapshot_lots",
    "named_collections",
    "registered_decks",
    "decks",
    "deck_versions",
    "deck_entries",
    "deck_heads",
  ];
  return JSON.stringify(
    tables.map((table) => [table, target.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]),
  );
}

let connection: DatabaseConnection;
beforeEach(() => {
  connection = fixture();
});
afterEach(async () => {
  connection.close();
  while (temporaryDirectories.length > 0) {
    await rm(temporaryDirectories.pop()!, { recursive: true, force: true });
  }
});

describe("registered-deck registration plan", () => {
  it("updates a fully owned deck without submitting zero-quantity matcher entries", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    const request = {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "update" as const,
      options: options([ids.binderA]),
    };
    const before = readDeckOwnedCopies(connection, ids.deck);
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ requiredQuantity: 1, ownedQuantity: 1, plannedQuantity: 0, missing: [] });
    const applied = applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint);
    expect(applied.registration.copyCount).toBe(1);
    expect(readDeckOwnedCopies(connection, ids.deck)).toEqual(before);
  });

  it.each(["nonfoil", "foil", null])(
    "reserves retained alternate copies with finish %s before strict Update",
    (finish) => {
      const otherPrinting = alternatePrinting(connection);
      binder(connection, ids.binderA, "Binder A");
      addLot(connection, ids.binderA, ids.lotOne, 0, 1, { oracleId: cards[0]!.oracleId, printingId: otherPrinting });
      connection.sqlite.prepare("UPDATE inventory_lots SET finish = ? WHERE id = ?").run(finish, ids.lotOne);
      addLot(connection, ids.binderA, ids.lotTwo, 0, 1);
      createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
      registerDeck(connection, {
        deckId: ids.deck,
        builtVersionId: ids.version,
        useSpecifiedVersions: false,
        registeredAt: ts,
        selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
      });
      const request = {
        deckId: ids.deck,
        versionId: ids.version,
        mode: "update" as const,
        options: options([ids.binderA]),
      };
      const planned = planRegisteredDeckRegistration(connection, request);
      expect(planned.plan).toMatchObject({ requiredQuantity: 1, ownedQuantity: 1, plannedQuantity: 0, missing: [] });
      expect(
        applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint).registration.copyCount,
      ).toBe(1);
      const before = storeDigest(connection);
      expect(() =>
        updateRegisteredDeck(connection, {
          deckId: ids.deck,
          builtVersionId: ids.version,
          useSpecifiedVersions: true,
          selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotTwo, quantity: 1 }] }],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid-copy", message: expect.stringContaining("exceeds") }));
      expect(storeDigest(connection)).toEqual(before);
    },
  );

  it.each([
    { reverse: false, unlocked: false },
    { reverse: true, unlocked: false },
    { reverse: false, unlocked: true },
    { reverse: true, unlocked: true },
  ])("assigns retained copies to exact entries before strict Update (%j)", ({ reverse, unlocked }) => {
    const otherPrinting = alternatePrinting(connection);
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1, { oracleId: cards[0]!.oracleId, printingId: otherPrinting });
    addLot(connection, ids.binderA, ids.lotTwo, 0, 1);
    if (!unlocked)
      addLot(connection, ids.binderA, ids.lotThree, 0, 1, { oracleId: cards[0]!.oracleId, printingId: otherPrinting });
    const deck = document(ids.version, [
      { entryId: reverse ? ids.entryTwo : ids.entry, card: 0, quantity: 1 },
      { entryId: reverse ? ids.entry : ids.entryTwo, card: 0, quantity: 1 },
    ]);
    if (unlocked) deck.version.entries[0]!.printing = { state: "unlocked" };
    deck.version.entries[1]!.printing = {
      state: "printing",
      printingId: otherPrinting as (typeof cards)[0]["printingId"],
      finish: { state: "exact", value: "nonfoil" },
    };
    createDeck(connection, deck);
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    const request = {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "update" as const,
      options: options([ids.binderA]),
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ requiredQuantity: 2, ownedQuantity: 1, plannedQuantity: 1, missing: [] });
    expect(planned.selections[0]!.lots).toEqual([{ lotId: ids.lotTwo, quantity: 1 }]);
    const before = storeDigest(connection);
    if (!unlocked)
      expect(() =>
        updateRegisteredDeck(connection, {
          deckId: ids.deck,
          builtVersionId: ids.version,
          useSpecifiedVersions: true,
          selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotThree, quantity: 1 }] }],
        }),
      ).toThrow(expect.objectContaining({ code: "invalid-copy", message: expect.stringContaining("exceeds") }));
    expect(storeDigest(connection)).toBe(before);
    expect(applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint).registration.copyCount).toBe(
      2,
    );
    expect(
      readDeckOwnedCopies(connection, ids.deck)
        .map((lot) => lot.printingId)
        .sort(),
    ).toEqual([cards[0]!.printingId, otherPrinting].sort());
  });

  it("reserves a retained foil against a printing with any finish before an exact nonfoil entry", () => {
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(cards[0]!.printingId);
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    connection.sqlite.prepare("UPDATE inventory_lots SET finish = 'foil' WHERE id = ?").run(ids.lotOne);
    addLot(connection, ids.binderA, ids.lotTwo, 0, 1);
    const deck = document(ids.version, [
      { entryId: ids.entry, card: 0, quantity: 1 },
      { entryId: ids.entryTwo, card: 0, quantity: 1 },
    ]);
    deck.version.entries[1]!.printing = {
      state: "printing",
      printingId: cards[0]!.printingId,
      finish: { state: "any" },
    };
    createDeck(connection, deck);
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    const request = {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "update" as const,
      options: options([ids.binderA]),
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ requiredQuantity: 2, ownedQuantity: 1, plannedQuantity: 1, missing: [] });
    expect(planned.selections[0]!.lots).toEqual([{ lotId: ids.lotTwo, quantity: 1 }]);
    expect(applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint).registration.copyCount).toBe(
      2,
    );
    expect(
      readDeckOwnedCopies(connection, ids.deck)
        .map((lot) => lot.finish)
        .sort(),
    ).toEqual(["foil", "nonfoil"]);
  });

  it("counts a retained same-printing foil without permitting another copy beyond demand", () => {
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(cards[0]!.printingId);
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    connection.sqlite.prepare("UPDATE inventory_lots SET finish = 'foil' WHERE id = ?").run(ids.lotOne);
    addLot(connection, ids.binderA, ids.lotTwo, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      useSpecifiedVersions: false,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    const request = {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "update" as const,
      options: options([ids.binderA]),
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ ownedQuantity: 1, plannedQuantity: 0, missing: [] });
    const before = storeDigest(connection);
    expect(() =>
      updateRegisteredDeck(connection, {
        deckId: ids.deck,
        builtVersionId: ids.version,
        useSpecifiedVersions: true,
        selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotTwo, quantity: 1 }] }],
      }),
    ).toThrow(expect.objectContaining({ code: "invalid-copy", message: expect.stringContaining("exceeds") }));
    expect(storeDigest(connection)).toBe(before);
  });

  it("previews and applies a single-store facet without a split identity registry", () => {
    connection.sqlite.exec("DROP TABLE catalog_printing_identities");
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const request = {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build" as const,
      options: options([ids.binderA]),
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan.plannedQuantity).toBe(1);
    const result = applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint);
    expect(result.registration.copyCount).toBe(1);
    expect(activeLots(connection, ids.binderA)).toEqual([]);
  });

  it("plans exact owned copies, reports missing cards, and registers nothing for them", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 3);
    addLot(connection, ids.binderA, ids.lotTwo, 1, 1);
    createDeck(
      connection,
      document(ids.version, [
        { entryId: ids.entry, card: 0, quantity: 2 },
        { entryId: ids.entryTwo, card: 1, quantity: 1 },
        { entryId: ids.entryThree, card: 2, quantity: 1 },
      ]),
    );

    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: options([ids.binderA]),
    });
    expect(planned.plan.requiredQuantity).toBe(4);
    expect(planned.plan.plannedQuantity).toBe(3);
    expect(planned.plan.ownedQuantity).toBe(0);
    expect(planned.plan.registration).toBeNull();
    expect(planned.plan.missing).toEqual([{ entryId: ids.entryThree, name: "Card Three", quantity: 1 }]);
    expect(planned.plan.sources).toHaveLength(1);
    expect(planned.plan.sources[0]!.lines.map((line) => [line.lotId, line.quantity])).toEqual([
      [ids.lotOne, 2],
      [ids.lotTwo, 1],
    ]);
    expect(() =>
      applyRegisteredDeckRegistration(
        connection,
        { deckId: ids.deck, versionId: ids.version, mode: "build", options: options([ids.binderA]) },
        "f".repeat(64),
      ),
    ).toThrowError(RegisteredDeckError);
    expect(getRegisteredDeck(connection, ids.deck)).toBeNull();

    const applied = applyRegisteredDeckRegistration(
      connection,
      { deckId: ids.deck, versionId: ids.version, mode: "build", options: options([ids.binderA]), changedAt: ts },
      planned.plan.fingerprint,
    );
    expect(applied.registration.copyCount).toBe(3);
    expect(getRegisteredDeck(connection, ids.deck)?.builtVersionId).toBe(ids.version);
    expect(
      readDeckOwnedCopies(connection, ids.deck)
        .map((lot) => `${lot.oracleId}:${lot.quantity}`)
        .sort(),
    ).toEqual([`${cards[0]!.oracleId}:2`, `${cards[1]!.oracleId}:1`].sort());
    // A partial source lot leaves an exact-fact remainder; the missing entry creates no lot.
    expect(activeLots(connection, ids.binderA).map((lot) => lot.quantity)).toEqual([1]);
    expect(readDeckOwnedCopies(connection, ids.deck).some((lot) => lot.oracleId === cards[2]!.oracleId)).toBe(false);
  });

  it("refuses to apply a review whose binder head changed", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLot(connection, ids.binderA, ids.lotOne, 0, 3);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 2 }]));
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: options([ids.binderA, ids.binderB]),
    });
    moveCollectionLots(connection, {
      sourceCollectionId: ids.binderA,
      destinationCollectionId: ids.binderB,
      moves: [{ lotId: ids.lotOne, quantity: 1 }],
      changedAt: ts,
    });
    expect(() =>
      applyRegisteredDeckRegistration(
        connection,
        { deckId: ids.deck, versionId: ids.version, mode: "build", options: options([ids.binderA, ids.binderB]) },
        planned.plan.fingerprint,
      ),
    ).toThrowError(/changed since the review/u);
    expect(getRegisteredDeck(connection, ids.deck)).toBeNull();
  });

  it("keeps the deck's own copies on Update and takes only the shortfall", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLot(connection, ids.binderA, ids.lotOne, 0, 2);
    addLot(connection, ids.binderB, ids.lotTwo, 1, 1);
    addLot(connection, ids.binderB, ids.lotThree, 0, 1);
    createDeck(
      connection,
      document(ids.version, [
        { entryId: ids.entry, card: 0, quantity: 2 },
        { entryId: ids.entryTwo, card: 1, quantity: 1 },
      ]),
    );
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 2 }] }],
    });
    appendDeckVersion(
      connection,
      document(
        ids.version2,
        [
          { entryId: ids.entry, card: 0, quantity: 3 },
          { entryId: ids.entryTwo, card: 1, quantity: 1 },
        ],
        2,
      ),
      ids.version,
    );

    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version2,
      mode: "update",
      options: options([ids.binderA, ids.binderB]),
    });
    expect(planned.plan.requiredQuantity).toBe(4);
    expect(planned.plan.ownedQuantity).toBe(2);
    expect(planned.plan.plannedQuantity).toBe(2);
    expect(planned.plan.missing).toEqual([]);
    expect(planned.plan.sources).toHaveLength(1);
    expect(planned.plan.sources[0]!.collectionId).toBe(ids.binderB);
    expect(planned.plan.sources[0]!.lines.map((line) => [line.lotId, line.quantity])).toEqual([
      [ids.lotThree, 1],
      [ids.lotTwo, 1],
    ]);

    const applied = applyRegisteredDeckRegistration(
      connection,
      {
        deckId: ids.deck,
        versionId: ids.version2,
        mode: "update",
        options: options([ids.binderA, ids.binderB]),
        changedAt: ts,
      },
      planned.plan.fingerprint,
    );
    expect(applied.registration.copyCount).toBe(4);
    expect(applied.registration.builtVersionId).toBe(ids.version2);
    expect(
      readDeckOwnedCopies(connection, ids.deck)
        .map((lot) => `${lot.oracleId}:${lot.quantity}`)
        .sort(),
    ).toEqual([`${cards[0]!.oracleId}:2`, `${cards[1]!.oracleId}:1`, `${cards[0]!.oracleId}:1`].sort());
  });

  it("refuses to register a historical version and writes nothing", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    appendDeckVersion(
      connection,
      document(ids.version2, [{ entryId: ids.entry, card: 0, quantity: 2 }], 2),
      ids.version,
    );
    const before = storeDigest(connection);
    expect(() =>
      planRegisteredDeckRegistration(connection, {
        deckId: ids.deck,
        versionId: ids.version,
        mode: "build",
        options: options([ids.binderA]),
      }),
    ).toThrowError(expect.objectContaining({ code: "stale-deck" }));
    expect(storeDigest(connection)).toBe(before);
  });

  it("rolls back the registration, copies and source heads when the Build write fails", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: options([ids.binderA]),
    });
    connection.sqlite.exec(
      "CREATE TRIGGER refuse_registration BEFORE INSERT ON registered_decks BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END",
    );
    const before = storeDigest(connection);
    expect(() =>
      applyRegisteredDeckRegistration(
        connection,
        { deckId: ids.deck, versionId: ids.version, mode: "build", options: options([ids.binderA]), changedAt: ts },
        planned.plan.fingerprint,
      ),
    ).toThrowError(/fixture refusal/u);
    expect(storeDigest(connection)).toBe(before);
    expect(getRegisteredDeck(connection, ids.deck)).toBeNull();
    expect(activeLots(connection, ids.binderA)).toEqual([{ id: ids.lotOne, quantity: 1 }]);
  });

  it("rolls back the Update move when the registration rebind fails", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    addLot(connection, ids.binderB, ids.lotTwo, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    appendDeckVersion(
      connection,
      document(ids.version2, [{ entryId: ids.entry, card: 0, quantity: 2 }], 2),
      ids.version,
    );
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version2,
      mode: "update",
      options: options([ids.binderA, ids.binderB]),
    });
    connection.sqlite.exec(
      "CREATE TRIGGER refuse_rebind BEFORE UPDATE ON registered_decks BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END",
    );
    const before = storeDigest(connection);
    expect(() =>
      applyRegisteredDeckRegistration(
        connection,
        {
          deckId: ids.deck,
          versionId: ids.version2,
          mode: "update",
          options: options([ids.binderA, ids.binderB]),
          changedAt: ts,
        },
        planned.plan.fingerprint,
      ),
    ).toThrowError(/fixture refusal/u);
    expect(storeDigest(connection)).toBe(before);
    expect(getRegisteredDeck(connection, ids.deck)?.builtVersionId).toBe(ids.version);
    expect(readDeckOwnedCopies(connection, ids.deck).map((lot) => [lot.lotId, lot.quantity])).toEqual([
      [expect.any(String), 1],
    ]);
  });

  it("refuses a changed own-collection head inside apply and changes nothing", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    addLot(connection, ids.binderB, ids.lotTwo, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const registration = registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    appendDeckVersion(
      connection,
      document(ids.version2, [{ entryId: ids.entry, card: 0, quantity: 2 }], 2),
      ids.version,
    );
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version2,
      mode: "update",
      options: options([ids.binderA, ids.binderB]),
    });
    const owned = readDeckOwnedCopies(connection, ids.deck)[0]!;
    moveCollectionLots(connection, {
      sourceCollectionId: registration.collectionId,
      destinationCollectionId: ids.binderB,
      moves: [{ lotId: owned.lotId, quantity: owned.quantity }],
      changedAt: ts,
      allowInternalSource: true,
    });
    const before = storeDigest(connection);
    expect(() =>
      applyRegisteredDeckRegistration(
        connection,
        {
          deckId: ids.deck,
          versionId: ids.version2,
          mode: "update",
          options: options([ids.binderA, ids.binderB]),
          changedAt: ts,
        },
        planned.plan.fingerprint,
      ),
    ).toThrowError(expect.objectContaining({ code: "stale-registration" }));
    expect(storeDigest(connection)).toBe(before);
  });

  it("registers a deck with no owned copies and creates no synthetic lot", () => {
    binder(connection, ids.binderA, "Binder A");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const lotsBefore = connection.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get();
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: options([ids.binderA]),
    });
    expect(planned.plan).toMatchObject({
      requiredQuantity: 1,
      plannedQuantity: 0,
      ownedQuantity: 0,
      sources: [],
      missing: [{ entryId: ids.entry, name: "Card One", quantity: 1 }],
    });
    const applied = applyRegisteredDeckRegistration(
      connection,
      { deckId: ids.deck, versionId: ids.version, mode: "build", options: options([ids.binderA]), changedAt: ts },
      planned.plan.fingerprint,
    );
    expect(applied.registration.copyCount).toBe(0);
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(0);
    expect(readDeckOwnedCopies(connection, ids.deck)).toEqual([]);
    expect(activeLots(connection, applied.registration.collectionId)).toEqual([]);
    expect(connection.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get()).toBe(lotsBefore);
  });

  it.each(["build", "update"] as const)(
    "applies non-empty %s on a true split writer with exact, printing-only and relaxed lots",
    async (mode) => {
      for (const kind of ["exact", "printing-only", "relaxed"] as const) {
        if (kind !== "exact") {
          connection.close();
          connection = fixture();
        }
        const otherPrinting = "50000000-0000-4000-8000-000000000099";
        if (kind === "relaxed") {
          connection.sqlite
            .prepare(`INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number, language,
        released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'known', 'Card One', 'other', 'Other Set', '99', 'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'fixture-snapshot')`)
            .run(otherPrinting, cards[0]!.oracleId);
          connection.sqlite
            .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
            .run(otherPrinting);
        }
        connection.sqlite.exec(`INSERT INTO catalog_printing_identities (printing_id, oracle_id, oracle_id_state)
      SELECT printing_id, oracle_id, 'known' FROM printings`);
        const identity = {
          oracleId: kind === "printing-only" ? null : cards[0]!.oracleId,
          printingId: kind === "relaxed" ? otherPrinting : cards[0]!.printingId,
        };
        binder(connection, ids.binderA, "Binder A");
        binder(connection, ids.binderB, "Binder B");
        addLot(connection, ids.binderA, ids.lotOne, 0, 1, identity);
        addLot(connection, ids.binderB, ids.lotTwo, 0, 1, identity);
        createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 2 }]));
        if (mode === "update")
          registerDeck(connection, { deckId: ids.deck, builtVersionId: ids.version, registeredAt: ts });
        const directory = await temporaryDirectory();
        const catalogPath = join(directory, "catalog.sqlite");
        const userPath = join(directory, "user.sqlite");
        await connection.sqlite.backup(catalogPath);
        await connection.sqlite.backup(userPath);
        connection.close();
        connection = openDatabase(userPath);
        connection.sqlite.pragma("foreign_keys=OFF");
        // Match the converted user schema: lot and list FKs target identity registries, never catalog tables.
        connection.sqlite.exec(`CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY);
      INSERT INTO catalog_oracle_identities SELECT oracle_id FROM oracle_cards`);
        for (const name of ["inventory_lots", "deck_entries"]) {
          const objects = connection.sqlite
            .prepare("SELECT type, sql FROM sqlite_master WHERE tbl_name=? AND sql IS NOT NULL ORDER BY type")
            .all(name) as { type: string; sql: string }[];
          const table = objects.find((object) => object.type === "table")!;
          connection.sqlite.exec(`CREATE TEMP TABLE row_copy AS SELECT * FROM ${name}; DROP TABLE ${name}`);
          connection.sqlite.exec(
            table.sql
              .replace(/REFERENCES\s+[`"]oracle_cards[`"]/giu, 'REFERENCES "catalog_oracle_identities"')
              .replace(/REFERENCES\s+[`"]printings[`"]/giu, 'REFERENCES "catalog_printing_identities"'),
          );
          connection.sqlite.exec(`INSERT INTO ${name} SELECT * FROM row_copy; DROP TABLE row_copy`);
          for (const object of objects.filter((object) => object.type !== "table")) connection.sqlite.exec(object.sql);
        }
        connection.sqlite.exec("DROP TABLE card_faces; DROP TABLE printings; DROP TABLE oracle_cards");
        connection.sqlite.pragma("foreign_keys=ON");
        connection.sqlite.pragma("recursive_triggers=ON");
        const catalog = createCatalogReadView(
          openDatabase(catalogPath, { readonly: true, fileMustExist: true }).sqlite,
          [{ generationId: "authored-catalog", path: catalogPath }],
          "fixture-snapshot",
        );
        try {
          const strict = planRegisteredDeckRegistration(catalog, {
            deckId: ids.deck,
            versionId: ids.version,
            mode,
            options: options([ids.binderA]),
          });
          expect(strict.plan.plannedQuantity).toBe(kind === "relaxed" ? 0 : 1);
          const request = {
            deckId: ids.deck,
            versionId: ids.version,
            mode,
            options: { ...options([ids.binderA]), useSpecifiedVersions: kind !== "relaxed" },
            changedAt: ts,
          };
          const prepared = prepareRegisteredDeckRegistrationUserWrite(catalog, request);
          const built = connection.sqlite.transaction(() => prepared.apply(connection)).immediate();
          expect(built.copyCount).toBe(1);
          expect(activeLots(connection, ids.binderA)).toEqual([]);
          expect(activeLots(connection, ids.binderB)).toEqual([{ id: ids.lotTwo, quantity: 1 }]);
          expect(readDeckOwnedCopies(connection, ids.deck)).toHaveLength(1);
        } finally {
          if (catalog.sqlite.open) catalog.close();
        }
      }
    },
  );

  it("ignores other registered decks when Look in other decks is off", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 2);
    addLot(connection, ids.binderA, ids.lotTwo, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 2 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 2 }] }],
    });
    createDeck(
      connection,
      document(
        ids.targetVersion,
        [{ entryId: ids.targetEntry, card: 0, quantity: 3 }],
        1,
        ids.targetDeck,
        "Target deck",
      ),
    );
    const request = {
      deckId: ids.targetDeck,
      versionId: ids.targetVersion,
      mode: "build" as const,
      options: options([ids.binderA]),
      changedAt: ts,
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ plannedQuantity: 1, missing: [{ entryId: ids.targetEntry, quantity: 2 }] });
    expect(planned.plan.sources).toEqual([expect.objectContaining({ collectionId: ids.binderA, kind: "binder" })]);
    expect(applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint).registration.copyCount).toBe(
      1,
    );
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(2);
    expect(getRegisteredDeck(connection, ids.targetDeck)?.copyCount).toBe(1);
  });

  it("takes reviewed exact copies from another registered deck when Look in other decks is on", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 2);
    addLot(connection, ids.binderA, ids.lotTwo, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 2 }]));
    const sourceRegistration = registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 2 }] }],
    });
    const sourceBefore = readDeckOwnedCopies(connection, ids.deck);
    createDeck(
      connection,
      document(
        ids.targetVersion,
        [{ entryId: ids.targetEntry, card: 0, quantity: 3 }],
        1,
        ids.targetDeck,
        "Target deck",
      ),
    );
    const request = {
      deckId: ids.targetDeck,
      versionId: ids.targetVersion,
      mode: "build" as const,
      options: { ...options([ids.binderA]), lookInOtherDecks: true },
      changedAt: ts,
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ plannedQuantity: 3, missing: [] });
    expect(planned.plan.sources).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ collectionId: ids.binderA, kind: "binder" }),
        expect.objectContaining({ kind: "registered-deck", displayName: "Fixture deck" }),
      ]),
    );
    const applied = applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint);
    expect(applied.registration.copyCount).toBe(3);
    expect(getRegisteredDeck(connection, ids.deck)).toMatchObject({ copyCount: 0 });
    expect(activeLots(connection, sourceRegistration.collectionId)).toEqual([]);
    expect(getRegisteredDeck(connection, ids.targetDeck)).toMatchObject({ copyCount: 3 });
    expect(
      readDeckOwnedCopies(connection, ids.targetDeck).map((lot) => [
        lot.oracleId,
        lot.printingId,
        lot.finish,
        lot.language,
        lot.quantity,
      ]),
    ).toEqual(
      expect.arrayContaining([
        [cards[0]!.oracleId, cards[0]!.printingId, "nonfoil", "en", 2],
        [cards[0]!.oracleId, cards[0]!.printingId, "nonfoil", "en", 1],
      ]),
    );
    expect(sourceBefore.map((lot) => lot.lotId).sort()).not.toContain(
      readDeckOwnedCopies(connection, ids.targetDeck)[0]!.lotId,
    );
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 3, deckOwned: 3, binderOwned: 0 });
  });

  it("updates with a partial take, leaving the source deck registered with its remainder", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 2);
    addLot(connection, ids.binderA, ids.lotTwo, 1, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 2 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 2 }] }],
    });
    createDeck(
      connection,
      document(
        ids.targetVersion,
        [{ entryId: ids.targetEntry, card: 1, quantity: 1 }],
        1,
        ids.targetDeck,
        "Target deck",
      ),
    );
    registerDeck(connection, {
      deckId: ids.targetDeck,
      builtVersionId: ids.targetVersion,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotTwo, quantity: 1 }] }],
    });
    appendDeckVersion(
      connection,
      document(
        ids.targetVersionTwo,
        [
          { entryId: ids.targetEntry, card: 1, quantity: 1 },
          { entryId: ids.targetEntryTwo, card: 0, quantity: 1 },
        ],
        2,
        ids.targetDeck,
        "Target deck",
        ids.targetVersion,
      ),
      ids.targetVersion,
    );
    const request = {
      deckId: ids.targetDeck,
      versionId: ids.targetVersionTwo,
      mode: "update" as const,
      options: { ...options([]), lookInOtherDecks: true },
      changedAt: ts,
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ plannedQuantity: 1, ownedQuantity: 1, missing: [] });
    expect(planned.plan.sources).toEqual([
      expect.objectContaining({ kind: "registered-deck", displayName: "Fixture deck" }),
    ]);
    const applied = applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint);
    expect(applied.registration).toMatchObject({ copyCount: 2, builtVersionId: ids.targetVersionTwo });
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(1);
    expect(
      activeLots(connection, getRegisteredDeck(connection, ids.deck)!.collectionId).map((lot) => lot.quantity),
    ).toEqual([1]);
  });

  it("refuses a stale source-deck head inside apply with zero mutation", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const source = registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    createDeck(
      connection,
      document(
        ids.targetVersion,
        [{ entryId: ids.targetEntry, card: 0, quantity: 1 }],
        1,
        ids.targetDeck,
        "Target deck",
      ),
    );
    const request = {
      deckId: ids.targetDeck,
      versionId: ids.targetVersion,
      mode: "build" as const,
      options: { ...options([]), lookInOtherDecks: true },
      changedAt: ts,
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    const sourceLot = readDeckOwnedCopies(connection, ids.deck)[0]!;
    moveCollectionLots(connection, {
      sourceCollectionId: source.collectionId,
      destinationCollectionId: ids.binderB,
      moves: [{ lotId: sourceLot.lotId, quantity: 1 }],
      changedAt: ts,
      allowInternalSource: true,
    });
    const before = storeDigest(connection);
    expect(() => applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint)).toThrowError(
      expect.objectContaining({ code: "stale-registration" }),
    );
    expect(storeDigest(connection)).toBe(before);
    expect(getRegisteredDeck(connection, ids.targetDeck)).toBeNull();
  });

  it("rolls back every location when a mid-transfer take fails", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    addLot(connection, ids.binderA, ids.lotTwo, 1, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    createDeck(
      connection,
      document(
        ids.targetVersion,
        [
          { entryId: ids.targetEntry, card: 0, quantity: 1 },
          { entryId: ids.targetEntryTwo, card: 1, quantity: 1 },
        ],
        1,
        ids.targetDeck,
        "Target deck",
      ),
    );
    const request = {
      deckId: ids.targetDeck,
      versionId: ids.targetVersion,
      mode: "build" as const,
      options: { ...options([ids.binderA]), lookInOtherDecks: true },
      changedAt: ts,
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan.plannedQuantity).toBe(2);
    connection.sqlite.exec(`
      CREATE TRIGGER refuse_take BEFORE INSERT ON inventory_lots
      WHEN NEW.printing_id = '${cards[0]!.printingId}'
      BEGIN SELECT RAISE(ABORT, 'fixture refusal'); END
    `);
    const before = storeDigest(connection);
    expect(() => applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint)).toThrowError(
      /fixture refusal/u,
    );
    expect(storeDigest(connection)).toBe(before);
    expect(getRegisteredDeck(connection, ids.targetDeck)).toBeNull();
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(1);
    expect(activeLots(connection, ids.binderA).map((lot) => lot.id)).toEqual([ids.lotTwo]);
  });

  // Protects preview/apply agreement: a language filter never un-counts an owned copy on Update.
  it("keeps an owned copy outside the language filter on Update and plans nothing extra", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    connection.sqlite.prepare("UPDATE inventory_lots SET language = 'ja' WHERE id = ?").run(ids.lotOne);
    addLot(connection, ids.binderB, ids.lotTwo, 0, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    appendDeckVersion(
      connection,
      document(ids.version2, [{ entryId: ids.entry, card: 0, quantity: 1 }], 2),
      ids.version,
    );
    const request = {
      deckId: ids.deck,
      versionId: ids.version2,
      mode: "update" as const,
      options: { ...options([ids.binderA, ids.binderB]), languages: ["en"] },
    };

    const planned = planRegisteredDeckRegistration(connection, request);
    expect(planned.plan).toMatchObject({ ownedQuantity: 1, plannedQuantity: 0, missing: [], sources: [] });
    const applied = applyRegisteredDeckRegistration(
      connection,
      { ...request, changedAt: ts },
      planned.plan.fingerprint,
    );
    expect(applied.registration).toMatchObject({ copyCount: 1, builtVersionId: ids.version2 });
  });

  it("applies the reviewed language filter and refuses a writer selection it excludes", () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotOne, 0, 1);
    connection.sqlite.prepare("UPDATE inventory_lots SET language = 'ja' WHERE id = ?").run(ids.lotOne);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    createDeck(
      connection,
      document(
        ids.targetVersion,
        [{ entryId: ids.targetEntry, card: 0, quantity: 1 }],
        1,
        ids.targetDeck,
        "Target deck",
      ),
    );
    const excluded = planRegisteredDeckRegistration(connection, {
      deckId: ids.targetDeck,
      versionId: ids.targetVersion,
      mode: "build",
      options: { ...options([]), lookInOtherDecks: true, languages: ["en"] },
    });
    expect(excluded.plan).toMatchObject({ plannedQuantity: 0, missing: [{ entryId: ids.targetEntry, quantity: 1 }] });
    const included = planRegisteredDeckRegistration(connection, {
      deckId: ids.targetDeck,
      versionId: ids.targetVersion,
      mode: "build",
      options: { ...options([]), lookInOtherDecks: true, languages: ["ja"] },
    });
    expect(included.plan.plannedQuantity).toBe(1);
    expect(
      applyRegisteredDeckRegistration(
        connection,
        {
          deckId: ids.targetDeck,
          versionId: ids.targetVersion,
          mode: "build",
          options: { ...options([]), lookInOtherDecks: true, languages: ["ja"] },
          changedAt: ts,
        },
        included.plan.fingerprint,
      ).registration.copyCount,
    ).toBe(1);
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(0);

    const other = fixture();
    try {
      binder(other, ids.binderA, "Binder A");
      addLot(other, ids.binderA, ids.lotOne, 0, 1);
      other.sqlite.prepare("UPDATE inventory_lots SET language = 'ja' WHERE id = ?").run(ids.lotOne);
      createDeck(
        other,
        document(ids.targetVersion, [{ entryId: ids.targetEntry, card: 0, quantity: 1 }], 1, ids.targetDeck),
      );
      const before = storeDigest(other);
      expect(() =>
        registerDeck(other, {
          deckId: ids.targetDeck,
          builtVersionId: ids.targetVersion,
          registeredAt: ts,
          languages: ["en"],
          selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
        }),
      ).toThrowError(
        expect.objectContaining({ code: "invalid-copy", message: expect.stringContaining("language filter") }),
      );
      expect(storeDigest(other)).toBe(before);
    } finally {
      other.close();
    }
  });

  it("reads basic-land facts from the catalog lease, not the split writer", async () => {
    binder(connection, ids.binderA, "Binder A");
    addLot(connection, ids.binderA, ids.lotFour, 3, 1);
    createDeck(connection, document(ids.version, [{ entryId: ids.entryFour, card: 3, quantity: 1 }]));

    const included = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: { ...options([ids.binderA]), includeBasicLands: true },
    });
    expect(included.plan.plannedQuantity).toBe(1);
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: { ...options([ids.binderA]), includeBasicLands: false },
    });
    expect(planned.plan).toMatchObject({ requiredQuantity: 0, plannedQuantity: 0, missing: [] });

    const directory = await temporaryDirectory();
    const catalogPath = join(directory, "catalog.sqlite");
    const catalogWriter = openDatabase(catalogPath);
    try {
      catalogWriter.sqlite.exec(`
        CREATE TABLE source_snapshots(id TEXT PRIMARY KEY NOT NULL, provider TEXT NOT NULL, feed TEXT NOT NULL,
          status TEXT NOT NULL);
        INSERT INTO source_snapshots VALUES ('fixture-snapshot', 'fixture', 'all-cards', 'active');
        CREATE TABLE oracle_cards(oracle_id TEXT PRIMARY KEY NOT NULL, source_snapshot_id TEXT NOT NULL);
        INSERT INTO oracle_cards VALUES ('${cards[3]!.oracleId}', 'fixture-snapshot');
        CREATE TABLE card_faces(oracle_id TEXT NOT NULL, face_index INTEGER NOT NULL, name TEXT NOT NULL,
          facts_json TEXT NOT NULL);
        CREATE TABLE printings(printing_id TEXT PRIMARY KEY NOT NULL, set_code TEXT, collector_number TEXT);
        INSERT INTO printings VALUES ('${cards[3]!.printingId}', 'tst', '1');
      `);
      catalogWriter.sqlite
        .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, 0, ?, ?)")
        .run(cards[3]!.oracleId, cards[3]!.name, JSON.stringify(faceFacts(cards[3]!)));
    } finally {
      catalogWriter.close();
    }
    const catalog = openDatabase(catalogPath, { readonly: true, fileMustExist: true });
    try {
      // The split writer has no card_faces table; apply must use the readonly lease.
      connection.sqlite.exec("DROP TABLE card_faces");
      const applied = connection.sqlite
        .transaction(() =>
          runCatalogUserWrite(connection, catalog, () =>
            applyRegisteredDeckRegistration(
              connection,
              {
                deckId: ids.deck,
                versionId: ids.version,
                mode: "build",
                options: { ...options([ids.binderA]), includeBasicLands: false },
                changedAt: ts,
              },
              planned.plan.fingerprint,
            ),
          ),
        )
        .immediate();
      expect(applied.registration.copyCount).toBe(0);
      expect(activeLots(connection, ids.binderA)).toEqual([{ id: ids.lotFour, quantity: 1 }]);
    } finally {
      catalog.close();
    }
  });
});

describe("a registered deck's list shows the copies it holds", () => {
  const build = (mode: "build" | "update" = "build") => {
    const request = {
      deckId: ids.deck,
      versionId: ids.version,
      mode,
      options: { ...options([ids.binderA]), useSpecifiedVersions: false },
      changedAt: ts,
    };
    const planned = planRegisteredDeckRegistration(connection, request);
    return applyRegisteredDeckRegistration(connection, request, planned.plan.fingerprint).registration;
  };
  /** A binder lot of Card One in the given printing and finish. */
  const hold = (lotId: string, printingId: string, finish: string | null, quantity = 1) => {
    addLot(connection, ids.binderA, lotId, 0, quantity, { oracleId: cards[0]!.oracleId, printingId });
    connection.sqlite.prepare("UPDATE inventory_lots SET finish = ? WHERE id = ?").run(finish, lotId);
  };
  const listed = () =>
    getActiveDeck(connection, ids.deck as DeckDocument["deckId"])!
      .version.entries.map((entry) => ({
        entryId: entry.entryId as string,
        board: entry.board,
        quantity: entry.quantity,
        printing:
          entry.printing.state === "printing" && entry.printing.finish.state === "exact"
            ? `${entry.printing.printingId.slice(-2)}/${entry.printing.finish.value}`
            : entry.printing.state,
      }))
      .sort((a, b) => `${a.board}|${a.printing}`.localeCompare(`${b.board}|${b.printing}`));
  const versions = () => connection.sqlite.prepare("SELECT count(*) FROM deck_versions").pluck().get();
  const cover = () =>
    connection.sqlite
      .prepare("SELECT artwork_printing_id AS printingId, artwork_face_index AS faceIndex FROM deck_presentations")
      .get();
  const addPicture = (printingId: string) =>
    connection.sqlite
      .prepare(`
        INSERT INTO printing_images (printing_id, face_index, image_status, small_uri_state, small_uri_reason,
          normal_uri, normal_uri_state, source_snapshot_id)
        VALUES (?, -1, 'highres_scan', 'unknown', 'not-provided', 'https://cards.example/card.jpg', 'known',
          'fixture-snapshot')
      `)
      .run(printingId);
  let other: string;
  beforeEach(() => {
    other = alternatePrinting(connection);
    binder(connection, ids.binderA, "Binder A");
  });

  it("protects the split store's keys: the prepared write carries the taken printing, foil and picture", async () => {
    addPicture(other);
    hold(ids.lotOne, other, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const path = join(await temporaryDirectory(), "catalog.sqlite");
    await connection.sqlite.backup(path);
    const catalog = createCatalogReadView(
      openDatabase(path, { readonly: true, fileMustExist: true }).sqlite,
      [{ generationId: "authored-catalog", path }],
      "fixture-snapshot",
    );
    try {
      const { registry } = prepareRegisteredDeckRegistrationUserWrite(catalog, {
        deckId: ids.deck,
        versionId: ids.version,
        mode: "build",
        options: { ...options([ids.binderA]), useSpecifiedVersions: false },
        changedAt: ts,
      });
      expect(registry.printings).toContainEqual(expect.objectContaining({ printing_id: other }));
      expect(registry.finishes).toContainEqual({ printing_id: other, finish: "foil" });
      expect(registry.images).toContainEqual({ printing_id: other, face_index: -1 });
    } finally {
      catalog.close();
    }
  });

  it("switches a built entry to the foil of another printing and registers that version", () => {
    hold(ids.lotOne, other, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const registration = build();
    const active = getActiveDeck(connection, ids.deck as DeckDocument["deckId"])!.version;
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "99/foil" }]);
    expect(active).toMatchObject({ revision: 2, previousVersionId: ids.version });
    expect(registration.builtVersionId).toBe(active.versionId);
    expect(getRegisteredDeck(connection, ids.deck)?.builtVersionId).toBe(active.versionId);
  });

  it("takes the listed printing over one that sorts first, and writes no new version", () => {
    hold(ids.lotOne, other, "nonfoil");
    hold(ids.lotTwo, cards[0]!.printingId, "nonfoil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    build();
    expect(activeLots(connection, ids.binderA)).toEqual([{ id: ids.lotOne, quantity: 1 }]);
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "01/nonfoil" }]);
    expect(versions()).toBe(1);
  });

  it("takes a foil of the listed printing before another printing", () => {
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(cards[0]!.printingId);
    hold(ids.lotOne, other, "nonfoil");
    hold(ids.lotTwo, cards[0]!.printingId, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    build();
    expect(activeLots(connection, ids.binderA)).toEqual([{ id: ids.lotOne, quantity: 1 }]);
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "01/foil" }]);
  });

  it("still takes another printing when the listed one is not held", () => {
    hold(ids.lotOne, other, "nonfoil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    expect(build().copyCount).toBe(1);
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "99/nonfoil" }]);
  });

  it("gives each of two entries of one card the copy of its own printing", () => {
    hold(ids.lotOne, other, "nonfoil");
    hold(ids.lotTwo, cards[0]!.printingId, "nonfoil");
    const deck = document(ids.version, [
      { entryId: ids.entry, card: 0, quantity: 1 },
      { entryId: ids.entryTwo, card: 0, quantity: 1, board: "sideboard" },
    ]);
    const second = deck.version.entries[1]!;
    if (second.printing.state === "printing") second.printing.printingId = other as typeof second.printing.printingId;
    createDeck(connection, deck);
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: { ...options([ids.binderA]), boards: ["mainboard", "sideboard"], useSpecifiedVersions: false },
    });
    expect(Object.fromEntries(planned.plan.sources[0]!.lines.map((line) => [line.entryId, line.lotId]))).toEqual({
      [ids.entry]: ids.lotTwo,
      [ids.entryTwo]: ids.lotOne,
    });
  });

  it("never loosens a listed finish when specified versions are on", () => {
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(cards[0]!.printingId);
    hold(ids.lotOne, cards[0]!.printingId, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    const planned = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: options([ids.binderA]),
    });
    expect(planned.plan).toMatchObject({
      requiredQuantity: 1,
      plannedQuantity: 0,
      missing: [{ entryId: ids.entry, quantity: 1 }],
    });
  });

  it("counts the total and the shortfall across passes, then takes all three copies", () => {
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 3 }]));
    hold(ids.lotTwo, cards[0]!.printingId, "nonfoil");
    const short = planRegisteredDeckRegistration(connection, {
      deckId: ids.deck,
      versionId: ids.version,
      mode: "build",
      options: { ...options([ids.binderA]), useSpecifiedVersions: false },
    });
    expect(short.plan).toMatchObject({ requiredQuantity: 3, plannedQuantity: 1, missing: [{ quantity: 2 }] });
    hold(ids.lotOne, other, "nonfoil", 2);
    expect(build().copyCount).toBe(3);
    expect(listed()).toEqual([
      { entryId: ids.entry, board: "mainboard", quantity: 1, printing: "01/nonfoil" },
      { entryId: expect.any(String), board: "mainboard", quantity: 2, printing: "99/nonfoil" },
    ]);
  });

  it("splits a three-copy entry into each taken printing and keeps the missing copy and total", () => {
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(cards[0]!.printingId);
    hold(ids.lotOne, cards[0]!.printingId, "foil");
    hold(ids.lotTwo, other, "nonfoil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 3 }]));
    build();
    expect(listed()).toEqual([
      { entryId: expect.any(String), board: "mainboard", quantity: 1, printing: "01/foil" },
      { entryId: ids.entry, board: "mainboard", quantity: 1, printing: "01/nonfoil" },
      { entryId: expect.any(String), board: "mainboard", quantity: 1, printing: "99/nonfoil" },
    ]);
  });

  it("locks an unlocked entry to the copy taken", () => {
    hold(ids.lotOne, other, "nonfoil");
    const deck = document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]);
    deck.version.entries[0]!.printing = { state: "unlocked" };
    createDeck(connection, deck);
    build();
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "99/nonfoil" }]);
  });

  it("writes no version when the list already shows the copies", () => {
    hold(ids.lotOne, cards[0]!.printingId, "nonfoil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    expect(build().builtVersionId).toBe(ids.version);
    expect(versions()).toBe(1);
  });

  it("leaves the entry alone for a copy whose finish is unknown", () => {
    hold(ids.lotOne, other, null);
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    expect(build().copyCount).toBe(1);
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "01/nonfoil" }]);
    expect(versions()).toBe(1);
  });

  it("aligns the copies an older registration already held on Update", () => {
    hold(ids.lotOne, other, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    registerDeck(connection, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      useSpecifiedVersions: false,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: ids.lotOne, quantity: 1 }] }],
    });
    expect(versions()).toBe(1);
    const registration = build("update");
    expect(listed()).toEqual([{ entryId: ids.entry, board: "mainboard", quantity: 1, printing: "99/foil" }]);
    expect(registration.builtVersionId).not.toBe(ids.version);
  });

  it("switches the mainboard copy and leaves the same card on the maybeboard", () => {
    hold(ids.lotOne, other, "foil");
    createDeck(
      connection,
      document(ids.version, [
        { entryId: ids.entry, card: 0, quantity: 1, board: "maybeboard" },
        { entryId: ids.entryTwo, card: 0, quantity: 1 },
      ]),
    );
    build();
    expect(listed()).toEqual([
      { entryId: ids.entryTwo, board: "mainboard", quantity: 1, printing: "99/foil" },
      { entryId: ids.entry, board: "maybeboard", quantity: 1, printing: "01/nonfoil" },
    ]);
  });

  it("moves the tile picture to the replacing printing of the same card", () => {
    addPicture(cards[0]!.printingId);
    addPicture(other);
    hold(ids.lotOne, other, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    expect(cover()).toEqual({ printingId: cards[0]!.printingId, faceIndex: -1 });
    build();
    expect(cover()).toEqual({ printingId: other, faceIndex: -1 });
  });

  it("keeps the tile on the same card when another card comes first in the list", () => {
    for (const printingId of [cards[1]!.printingId, cards[0]!.printingId, other]) addPicture(printingId);
    hold(ids.lotOne, other, "foil");
    createDeck(
      connection,
      document(ids.version, [
        { entryId: ids.entryTwo, card: 1, quantity: 1, board: "commander" },
        { entryId: ids.entry, card: 0, quantity: 1 },
      ]),
    );
    connection.sqlite.prepare("UPDATE deck_presentations SET artwork_printing_id = ?").run(cards[0]!.printingId);
    build();
    expect(cover()).toEqual({ printingId: other, faceIndex: -1 });
  });

  it("adds no tile picture to a deck that had none", () => {
    addPicture(other);
    hold(ids.lotOne, other, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    expect(cover()).toBeUndefined();
    build();
    expect(cover()).toBeUndefined();
  });

  it("rolls back copies, registration and list together when the version write fails", () => {
    hold(ids.lotOne, other, "foil");
    createDeck(connection, document(ids.version, [{ entryId: ids.entry, card: 0, quantity: 1 }]));
    connection.sqlite.exec(
      "CREATE TRIGGER fail_version BEFORE INSERT ON deck_versions BEGIN SELECT RAISE(ABORT, 'forced'); END",
    );
    const before = storeDigest(connection);
    expect(() => build()).toThrow("forced");
    expect(storeDigest(connection)).toBe(before);
  });

  it("never merges Commanders or splits an older multi-copy Commander", () => {
    const entries = document(ids.version, [
      { entryId: ids.entry, card: 0, quantity: 1, board: "commander" },
      { entryId: ids.entryTwo, card: 0, quantity: 1, board: "commander" },
      { entryId: ids.entryThree, card: 1, quantity: 2, board: "commander" },
    ]).version.entries;
    const result = entriesShowingCopies(entries, [
      { oracleId: cards[0]!.oracleId, printingId: other, finish: "foil", quantity: 2 },
      { oracleId: cards[1]!.oracleId, printingId: other, finish: "foil", quantity: 2 },
    ]);
    expect(result.map((entry) => [entry.entryId, entry.quantity])).toEqual(
      expect.arrayContaining([
        [ids.entry, 1],
        [ids.entryTwo, 1],
        [ids.entryThree, 2],
      ]),
    );
    expect(result).toHaveLength(3);
    expect(result).toContain(entries[2]);
  });

  it("joins moved copies to a matching entry and gives the same answer in any copy order", () => {
    const entries = document(ids.version, [
      { entryId: ids.entry, card: 0, quantity: 2 },
      { entryId: ids.entryTwo, card: 0, quantity: 1 },
    ]).version.entries;
    entries[1]!.printing = {
      state: "printing",
      printingId: other as (typeof cards)[0]["printingId"],
      finish: { state: "exact", value: "foil" },
    };
    const copies = [
      { oracleId: cards[0]!.oracleId, printingId: other, finish: "foil" as const, quantity: 2 },
      { oracleId: cards[0]!.oracleId, printingId: cards[0]!.printingId, finish: "nonfoil" as const, quantity: 1 },
    ];
    const result = entriesShowingCopies(entries, copies);
    expect(result.map((entry) => [entry.entryId, entry.quantity])).toEqual([
      [ids.entry, 1],
      [ids.entryTwo, 2],
    ]);
    expect(entriesShowingCopies(entries, [...copies].reverse())).toEqual(result);
  });
});
