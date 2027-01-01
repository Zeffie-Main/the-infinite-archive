import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  type BuildabilityOptions,
  type DeckDocument,
  type DeckEntry,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runCatalogUserWrite } from "./catalog-user-write-context.js";
import { applyReviewedSnapshotSuccessor, getCollectionHeadStatus } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { prepareStoredDeckBuildability } from "./deck-buildability.js";
import { appendDeckVersion, createDeck, DeckPhysicalHistoryError, deleteDeck } from "./deck-store.js";
import { hasMergedProxyState } from "./lot-proxy-status.js";
import { migrateDatabase } from "./migrations.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { materializeRegisteredDeckChildDocument } from "./registered-deck-document.js";
import {
  assertCollectionConservation,
  CollectionConservationError,
  getRegisteredDeck,
  RegisteredDeckSchemaError,
  readCollectionOwnedTotals,
  readDeckOwnedCopies,
  readOwnedCountsByOracle,
} from "./registered-deck-read.js";
import { planRegisteredDeckRegistration } from "./registered-deck-registration.js";
import {
  deleteRegisteredDeckCollection,
  disassembleRegisteredDeck,
  moveCollectionLots,
  RegisteredDeckError,
  registerDeck,
  takeRegisteredDeckCards,
  updateRegisteredDeck,
} from "./registered-deck-store.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const ts = "2026-10-30T12:00:00.000Z";
const ids = {
  deckA: "10000000-0000-4000-8000-00000000000a",
  versionA: "20000000-0000-4000-8000-00000000000a",
  entryA: "30000000-0000-4000-8000-00000000000a",
  deckB: "10000000-0000-4000-8000-00000000000b",
  versionB: "20000000-0000-4000-8000-00000000000b",
  deckB2: "20000000-0000-4000-8000-00000000000c",
  entryB: "30000000-0000-4000-8000-00000000000b",
  entryB2: "30000000-0000-4000-8000-00000000000c",
  deckC: "10000000-0000-4000-8000-00000000000d",
  versionC: "20000000-0000-4000-8000-00000000000d",
  entryC: "30000000-0000-4000-8000-00000000000d",
  deckD: "10000000-0000-4000-8000-00000000000e",
  versionD: "20000000-0000-4000-8000-00000000000e",
  entryD: "30000000-0000-4000-8000-00000000000e",
  deckE: "10000000-0000-4000-8000-00000000000f",
  versionE: "20000000-0000-4000-8000-00000000000f",
  entryE: "30000000-0000-4000-8000-00000000000f",
  deckF: "10000000-0000-4000-8000-000000000010",
  versionF: "20000000-0000-4000-8000-000000000010",
  entryF: "30000000-0000-4000-8000-000000000010",
  binderA: "70000000-0000-4000-8000-00000000000a",
  binderB: "70000000-0000-4000-8000-00000000000b",
  binderC: "70000000-0000-4000-8000-00000000000c",
  binderD: "70000000-0000-4000-8000-00000000000d",
  binderE: "70000000-0000-4000-8000-00000000000e",
  oracle: "40000000-0000-4000-8000-000000000001",
  printing: "50000000-0000-4000-8000-000000000001",
  printing2: "50000000-0000-4000-8000-000000000002",
} as const;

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

function document(input: {
  deckId: string;
  versionId: string;
  entryId: string;
  quantity: number;
  revision?: number;
  previousVersionId?: string | null;
  title?: string;
  finish?: "any" | "nonfoil" | "foil" | "etched";
  board?: DeckEntry["board"];
  printingUnlocked?: boolean;
}): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: input.deckId,
    createdAt: ts,
    version: {
      versionId: input.versionId,
      revision: input.revision ?? 1,
      previousVersionId: input.previousVersionId ?? null,
      createdAt: ts,
      title: input.title ?? "Fixture deck",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        {
          entryId: input.entryId,
          board: input.board ?? "mainboard",
          quantity: input.quantity,
          name: "Fixture Card",
          identity: { state: "known", oracleId: ids.oracle },
          printing: input.printingUnlocked
            ? { state: "unlocked" }
            : {
                state: "printing",
                printingId: ids.printing,
                finish:
                  input.finish === "any" ? { state: "any" } : { state: "exact", value: input.finish ?? "nonfoil" },
              },
        },
      ],
    },
  });
}

function seedCatalog(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      'fixture-snapshot', 'fixture', 'all-cards', '2026-10-30T12:00:00.000Z', 'known',
      NULL, '2026-10-30T12:00:01.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${ids.oracle}', 'Fixture Card', 'normal', '[]', 1, 'fixture-snapshot');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      set_name, collector_number, language, released_at, released_at_state,
      released_at_reason, rarity, rarity_state, rarity_reason, games_json,
      schema_version, source_snapshot_id
    ) VALUES (
      '${ids.printing}', '${ids.oracle}', 'known', NULL, 'Fixture Card', 'tst',
      'Test Set', '1', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL,
      '["paper"]', 1, 'fixture-snapshot'
    ), (
      '${ids.printing2}', '${ids.oracle}', 'known', NULL, 'Fixture Card', 'tst',
      'Test Set', '2', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL,
      '["paper"]', 1, 'fixture-snapshot'
    );
    INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('${ids.printing}', 'nonfoil'), ('${ids.printing}', 'foil'), ('${ids.printing}', 'etched'),
        ('${ids.printing2}', 'nonfoil');
    INSERT INTO import_batches (
      id, source_namespace, content_sha256, adapter_version, status, created_at
    ) VALUES ('fixture-batch', 'fixture', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${ts}');
    INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
      VALUES ('fixture-batch', 1, '{}', 'unresolved', '{}');
  `);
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
  })();
  seedCatalog(connection);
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

function binderNamespace(collectionId: string): string {
  return `collection-${collectionId}`;
}

interface LotSpec {
  id: string;
  quantity: number;
  condition?: string;
  language?: string;
  finish?: "nonfoil" | "foil" | "etched";
  printingId?: string;
  price?: { amount: string; currency: string };
  acquiredAt?: string;
  importProvenance?: boolean;
}

function addLots(connection: DatabaseConnection, collectionId: string, lots: readonly LotSpec[]): void {
  const scope = connection.sqlite
    .prepare(`
      SELECT collection.source_namespace AS namespace, head.active_snapshot_id AS snapshotId
      FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      WHERE collection.id = ?
    `)
    .get(collectionId) as { namespace: string; snapshotId: string };
  const insert = connection.sqlite.prepare(`
    INSERT INTO inventory_lots (
      id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
      import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  const member = connection.sqlite.prepare(
    "INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)",
  );
  for (const lot of lots) {
    insert.run(
      lot.id,
      ids.oracle,
      lot.printingId ?? ids.printing,
      lot.finish ?? "nonfoil",
      lot.condition ?? "near mint",
      lot.language ?? "en",
      lot.quantity,
      lot.importProvenance ? "import" : "manual",
      scope.namespace,
      lot.importProvenance ? "fixture-batch" : null,
      lot.importProvenance ? 1 : null,
      lot.price?.amount ?? null,
      lot.price?.currency ?? null,
      lot.acquiredAt ?? null,
      ts,
    );
    member.run(scope.snapshotId, lot.id);
  }
}

interface ActiveLotRow {
  id: string;
  oracle_id: string;
  printing_id: string;
  finish: string | null;
  condition: string;
  language: string | null;
  quantity: number;
  source_kind: string;
  source_namespace: string;
  import_batch_id: string | null;
  import_row_ordinal: number | null;
  purchase_price_amount: string | null;
  purchase_price_currency: string | null;
  acquired_at: string | null;
  created_at: string;
  merged_proxy_state?: string | null;
}

function activeLots(connection: DatabaseConnection, collectionId: string): ActiveLotRow[] {
  return connection.sqlite
    .prepare(`
      SELECT lot.* FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE collection.id = ?
      ORDER BY lot.id
    `)
    .all(collectionId) as ActiveLotRow[];
}

function lot(connection: DatabaseConnection, lotId: string): ActiveLotRow {
  return connection.sqlite.prepare("SELECT * FROM inventory_lots WHERE id = ?").get(lotId) as ActiveLotRow;
}

function facts(row: ActiveLotRow) {
  const { id: _id, quantity: _quantity, source_namespace: _sourceNamespace, ...rest } = row;
  return rest;
}

let connection: DatabaseConnection;

beforeEach(() => {
  connection = fixture();
});

afterEach(() => {
  connection.close();
});

describe("registered-deck data layer", () => {
  it("keeps a normalized proxy fact through a partial removal and transfer", () => {
    if (!hasMergedProxyState(connection.sqlite)) {
      connection.sqlite.exec("ALTER TABLE inventory_lots ADD COLUMN merged_proxy_state TEXT");
    }
    binder(connection, ids.binderA, "Binder A");
    const lotId = "90000000-0000-4000-8000-000000000001";
    addLots(connection, ids.binderA, [{ id: lotId, quantity: 4 }]);
    connection.sqlite.prepare("UPDATE inventory_lots SET merged_proxy_state = 'unknown' WHERE id = ?").run(lotId);
    const sourceNamespace = binderNamespace(ids.binderA);
    const successor = applyReviewedSnapshotSuccessor(connection, {
      sourceNamespace,
      expectedActiveSnapshotId: getCollectionHeadStatus(connection, sourceNamespace).activeSnapshotId!,
      removals: [{ lotId, quantity: 1 }],
      additions: [],
    });
    const remainderId = successor.replacementLots[0]!.newLotId;
    expect(lot(connection, remainderId)).toMatchObject({ quantity: 3, merged_proxy_state: "unknown" });

    const deck = document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 });
    createDeck(connection, deck);
    const options: BuildabilityOptions = {
      collectionIds: [ids.binderA],
      boards: ["mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: true,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    };
    expect(prepareStoredDeckBuildability(connection, deck.deckId, deck.version.versionId, options)).toMatchObject({
      state: "prepared",
      input: { lots: [expect.objectContaining({ proxy: { state: "unknown", reason: "not-in-source" } })] },
    });
    expect(
      planRegisteredDeckRegistration(connection, {
        deckId: deck.deckId,
        versionId: deck.version.versionId,
        mode: "build",
        options,
      }).plan.plannedQuantity,
    ).toBe(0);
    const registration = {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: remainderId, quantity: 2 }] }],
    };
    expect(() => registerDeck(connection, { ...registration, allowProxies: false })).toThrow(
      "Selected cards are not confirmed non-proxy",
    );
    const summary = registerDeck(connection, { ...registration, allowProxies: true });
    expect(activeLots(connection, ids.binderA)).toEqual([
      expect.objectContaining({ quantity: 1, merged_proxy_state: "unknown" }),
    ]);
    expect(activeLots(connection, summary.collectionId)).toEqual([
      expect.objectContaining({ quantity: 2, merged_proxy_state: "unknown" }),
    ]);
    expect(lot(connection, lotId)).toMatchObject({ quantity: 4, merged_proxy_state: "unknown" });
  });

  it("moves exact facts, splits the source remainder, and keeps ownership conserved", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [
      {
        id: "90000000-0000-4000-8000-000000000001",
        quantity: 3,
        condition: "near mint",
        language: "en",
        finish: "foil",
        price: { amount: "1.25", currency: "USD" },
        acquiredAt: "2026-01-01",
        importProvenance: true,
      },
      {
        id: "90000000-0000-4000-8000-000000000002",
        quantity: 2,
        condition: "lightly played",
        language: "jp",
        price: { amount: "4.50", currency: "EUR" },
      },
    ]);
    createDeck(
      connection,
      document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 5, finish: "any" }),
    );

    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 5, deckOwned: 0, binderOwned: 5 });
    const summary = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        {
          collectionId: ids.binderA,
          lots: [
            { lotId: "90000000-0000-4000-8000-000000000001", quantity: 2 },
            { lotId: "90000000-0000-4000-8000-000000000002", quantity: 1 },
          ],
        },
      ],
    });

    expect(summary.copyCount).toBe(3);
    const owned = readDeckOwnedCopies(connection, ids.deckA);
    expect(owned.map((copy) => copy.quantity).sort()).toEqual([1, 2]);
    const sourceFacts = [
      facts(lot(connection, "90000000-0000-4000-8000-000000000001")),
      facts(lot(connection, "90000000-0000-4000-8000-000000000002")),
    ];
    for (const copy of owned) {
      expect(sourceFacts).toContainEqual(facts(lot(connection, copy.lotId)));
    }

    const binderLots = activeLots(connection, ids.binderA);
    expect(binderLots.map((row) => row.quantity).sort()).toEqual([1, 1]);
    for (const row of binderLots) {
      expect(sourceFacts).toContainEqual(facts(row));
    }
    // The moved original rows stay in history; only current membership changed.
    expect(lot(connection, "90000000-0000-4000-8000-000000000001").quantity).toBe(3);
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 5, deckOwned: 3, binderOwned: 2 });
  });

  it("registers a deck with no owned copies and never creates lots for missing entries", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000011", quantity: 4 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 10 }));
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 6 }));

    const partial = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000011", quantity: 4 }] },
      ],
    });
    expect(partial.copyCount).toBe(4);
    expect(readDeckOwnedCopies(connection, ids.deckA)).toHaveLength(1);
    expect(
      connection.sqlite
        .prepare("SELECT SUM(quantity) FROM inventory_lots WHERE source_namespace = ?")
        .pluck()
        .get(`deck-owned-${ids.deckA}`),
    ).toBe(4);
    expect(
      connection.sqlite.prepare("SELECT quantity FROM deck_entries WHERE version_id = ?").pluck().get(ids.versionA),
    ).toBe(10);
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 4, deckOwned: 4, binderOwned: 0 });

    const empty = registerDeck(connection, { deckId: ids.deckB, builtVersionId: ids.versionB, registeredAt: ts });
    expect(empty.copyCount).toBe(0);
    expect(readDeckOwnedCopies(connection, ids.deckB)).toEqual([]);
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 4, deckOwned: 4, binderOwned: 0 });
  });

  it("takes from a registered deck and updates without removing existing own copies", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    binder(connection, ids.binderC, "Binder C");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000021", quantity: 2 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-000000000022", quantity: 2 }]);
    addLots(connection, ids.binderC, [{ id: "90000000-0000-4000-8000-000000000023", quantity: 2 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 3 }));
    appendDeckVersion(
      connection,
      document({
        deckId: ids.deckB,
        versionId: ids.deckB2,
        entryId: ids.entryB2,
        quantity: 5,
        revision: 2,
        previousVersionId: ids.versionB,
      }),
      ids.versionB,
    );
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000021", quantity: 2 }] },
      ],
    });
    registerDeck(connection, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-000000000022", quantity: 2 }] },
      ],
    });

    const taken = takeRegisteredDeckCards(connection, {
      sourceDeckId: ids.deckA,
      targetDeckId: ids.deckB,
      moves: [{ lotId: readDeckOwnedCopies(connection, ids.deckA)[0]!.lotId, quantity: 1 }],
      changedAt: ts,
    });
    expect(taken.source.copyCount).toBe(1);
    expect(taken.target.copyCount).toBe(3);
    expect(taken.source.builtVersionId).toBe(ids.versionA);
    expect(taken.movedQuantity).toBe(1);
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 6, deckOwned: 4, binderOwned: 2 });

    const updated = updateRegisteredDeck(connection, {
      deckId: ids.deckB,
      builtVersionId: ids.deckB2,
      changedAt: ts,
      selections: [
        { collectionId: ids.binderC, lots: [{ lotId: "90000000-0000-4000-8000-000000000023", quantity: 2 }] },
      ],
    });
    expect(updated.builtVersionId).toBe(ids.deckB2);
    expect(updated.copyCount).toBe(5);
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 6, deckOwned: 6, binderOwned: 0 });
  });

  it("moves between collections in one transaction and rolls back a mid-write failure", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000031", quantity: 3 }]);

    const moved = moveCollectionLots(connection, {
      sourceCollectionId: ids.binderA,
      destinationCollectionId: ids.binderB,
      moves: [{ lotId: "90000000-0000-4000-8000-000000000031", quantity: 2 }],
      changedAt: ts,
    });
    expect(moved.moved).toHaveLength(1);
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
    expect(activeLots(connection, ids.binderA)[0]!.quantity).toBe(1);
    expect(activeLots(connection, ids.binderB)[0]!.quantity).toBe(2);
    expect(facts(activeLots(connection, ids.binderB)[0]!)).toEqual(facts(activeLots(connection, ids.binderA)[0]!));

    const before = connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(binderNamespace(ids.binderA));
    connection.sqlite.exec(`
      CREATE TRIGGER injected_move_failure BEFORE INSERT ON inventory_lots
      WHEN NEW.source_namespace = '${binderNamespace(ids.binderB)}'
      BEGIN SELECT RAISE(ABORT, 'injected move failure'); END;
    `);
    expect(() =>
      moveCollectionLots(connection, {
        sourceCollectionId: ids.binderA,
        destinationCollectionId: ids.binderB,
        moves: [{ lotId: activeLots(connection, ids.binderA)[0]!.id, quantity: 1 }],
        changedAt: ts,
      }),
    ).toThrow(/injected move failure/u);
    connection.sqlite.exec("DROP TRIGGER injected_move_failure");
    expect(
      connection.sqlite
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
        .pluck()
        .get(binderNamespace(ids.binderA)),
    ).toBe(before);
    expect(activeLots(connection, ids.binderA)[0]!.quantity).toBe(1);
    expect(activeLots(connection, ids.binderB)[0]!.quantity).toBe(2);
  });

  it("rejects duplicate active membership and a copy whose source no longer matches", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000041", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000041", quantity: 1 }] },
      ],
    });
    const deckLot = readDeckOwnedCopies(connection, ids.deckA)[0]!;
    const binderHead = connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(binderNamespace(ids.binderA)) as string;
    connection.sqlite
      .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
      .run(binderHead, deckLot.lotId);

    expect(() => assertCollectionConservation(connection)).toThrow(CollectionConservationError);
    try {
      assertCollectionConservation(connection);
    } catch (error) {
      expect((error as CollectionConservationError).kind).toBe("duplicate-active-membership");
      expect((error as CollectionConservationError).lotIds).toContain(deckLot.lotId);
    }
    expect(() => readCollectionOwnedTotals(connection)).toThrow(/more than one active collection/u);

    connection.sqlite
      .prepare("DELETE FROM collection_snapshot_lots WHERE snapshot_id = ? AND inventory_lot_id = ?")
      .run(binderHead, deckLot.lotId);
    connection.sqlite
      .prepare("UPDATE inventory_lots SET source_namespace = 'elsewhere' WHERE id = ?")
      .run(deckLot.lotId);
    expect(() => assertCollectionConservation(connection)).toThrow(/does not belong/u);
    connection.sqlite
      .prepare("UPDATE inventory_lots SET source_namespace = ? WHERE id = ?")
      .run(`deck-owned-${ids.deckA}`, deckLot.lotId);
    expect(() => assertCollectionConservation(connection)).not.toThrow();
  });

  it("offers exactly move, build-a-new-deck and delete, and keeps the deck document", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    binder(connection, ids.binderC, "Binder C");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000051", quantity: 3 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-000000000052", quantity: 2 }]);
    addLots(connection, ids.binderC, [{ id: "90000000-0000-4000-8000-000000000053", quantity: 2 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 3 }));
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 2 }));
    createDeck(connection, document({ deckId: ids.deckC, versionId: ids.versionC, entryId: ids.entryC, quantity: 2 }));
    for (const [deckId, versionId, binderId, lotId, quantity] of [
      [ids.deckA, ids.versionA, ids.binderA, "90000000-0000-4000-8000-000000000051", 3],
      [ids.deckB, ids.versionB, ids.binderB, "90000000-0000-4000-8000-000000000052", 2],
      [ids.deckC, ids.versionC, ids.binderC, "90000000-0000-4000-8000-000000000053", 2],
    ] as const) {
      registerDeck(connection, {
        deckId,
        builtVersionId: versionId,
        registeredAt: ts,
        selections: [{ collectionId: binderId, lots: [{ lotId, quantity }] }],
      });
    }
    const before = readCollectionOwnedTotals(connection);

    const moved = disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: { mode: "move", collectionId: ids.binderB },
      changedAt: ts,
    });
    expect(moved.releasedQuantity).toBe(3);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(activeLots(connection, moved.collectionId)).toEqual([]);
    expect(
      activeLots(connection, ids.binderB)
        .map((row) => row.quantity)
        .sort(),
    ).toEqual([3]);
    expect(readCollectionOwnedTotals(connection).owned).toBe(before.owned);

    const deleted = disassembleRegisteredDeck(connection, {
      deckId: ids.deckB,
      destination: { mode: "delete" },
      changedAt: ts,
    });
    expect(deleted.releasedQuantity).toBe(2);
    expect(getRegisteredDeck(connection, ids.deckB)).toBeNull();
    expect(activeLots(connection, deleted.collectionId)).toEqual([]);
    const retained = connection.sqlite
      .prepare(
        "SELECT count(*) FROM collection_snapshot_lots member JOIN collection_snapshots snapshot ON snapshot.id = member.snapshot_id WHERE snapshot.source_namespace = ?",
      )
      .pluck()
      .get(`deck-owned-${ids.deckB}`);
    expect(Number(retained)).toBeGreaterThan(0);
    expect(readCollectionOwnedTotals(connection).owned).toBe(before.owned - 2);

    const rebuilt = disassembleRegisteredDeck(connection, {
      deckId: ids.deckC,
      destination: {
        mode: "new-deck",
        title: "Rebuilt deck",
        identity: { deckId: ids.deckD, versionId: ids.versionD, at: ts },
      },
      changedAt: ts,
    });
    expect(rebuilt.releasedQuantity).toBe(2);
    expect(rebuilt.newDeckId).toBe(ids.deckD);
    expect(getRegisteredDeck(connection, ids.deckC)).toBeNull();
    expect(getRegisteredDeck(connection, ids.deckD)?.copyCount).toBe(2);
    expect(activeLots(connection, rebuilt.destinationCollectionId!)).toHaveLength(1);
    expect(readCollectionOwnedTotals(connection).owned).toBe(before.owned - 2);
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckB)).toBeTruthy();
  });

  it("does not create Unfiled when a registered deck owns zero copies", () => {
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts });
    const collectionsBefore = connection.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get();

    const report = disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: { mode: "move-new", displayName: "Unfiled" },
      changedAt: ts,
      expectedCopyCount: 0,
    });
    expect(report.releasedQuantity).toBe(0);
    expect(report.destinationCollectionId).toBeUndefined();
    expect(connection.sqlite.prepare("SELECT count(*) FROM named_collections").pluck().get()).toBe(collectionsBefore);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
  });

  it("preserves each source board when splitting same-Oracle child entries", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000063", quantity: 6 }]);
    const source = document({
      deckId: ids.deckA,
      versionId: ids.versionA,
      entryId: ids.entryA,
      quantity: 2,
      printingUnlocked: true,
    });
    source.version.entries.push(
      { ...source.version.entries[0]!, entryId: ids.entryB },
      { ...source.version.entries[0]!, entryId: ids.entryC, board: "sideboard" },
    );
    createDeck(connection, source);
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000063", quantity: 6 }] },
      ],
    });

    const child = materializeRegisteredDeckChildDocument(connection, ids.deckA, "Split child", {
      deckId: ids.deckB,
      versionId: ids.versionB,
      at: ts,
    });
    expect(child.version.entries.map(({ board, quantity }) => ({ board, quantity }))).toEqual([
      { board: "mainboard", quantity: 4 },
      { board: "sideboard", quantity: 2 },
    ]);
  });

  it("reserves an exact entry's quantity from an unlocked same-Oracle group", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000064", quantity: 2 }]);
    addLots(connection, ids.binderB, [
      { id: "90000000-0000-4000-8000-000000000065", quantity: 1, printingId: ids.printing2 },
    ]);
    const source = document({
      deckId: ids.deckA,
      versionId: ids.versionA,
      entryId: ids.entryA,
      quantity: 2,
    });
    source.version.entries.push({
      ...source.version.entries[0]!,
      entryId: ids.entryB,
      board: "sideboard",
      quantity: 1,
      printing: { state: "unlocked" },
    });
    createDeck(connection, source);
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000064", quantity: 2 }] },
        { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-000000000065", quantity: 1 }] },
      ],
    });

    const child = materializeRegisteredDeckChildDocument(connection, ids.deckA, "Reserved child", {
      deckId: ids.deckD,
      versionId: ids.versionD,
      at: ts,
    });
    expect(
      child.version.entries
        .map(({ board, quantity }) => ({ board, quantity }))
        .sort((left, right) => left.board.localeCompare(right.board)),
    ).toEqual([
      { board: "mainboard", quantity: 2 },
      { board: "sideboard", quantity: 1 },
    ]);
  });

  it.each([false, true])("keeps surplus boards independent of lot ordering (%s)", (reverse) => {
    binder(connection, ids.binderA, "Binder A");
    const p = reverse ? "90000000-0000-4000-8000-000000000099" : "90000000-0000-4000-8000-000000000091";
    const q = reverse ? "90000000-0000-4000-8000-000000000091" : "90000000-0000-4000-8000-000000000099";
    addLots(connection, ids.binderA, [
      { id: p, quantity: 2 },
      { id: q, quantity: 1, printingId: ids.printing2 },
    ]);
    const source = document({
      deckId: ids.deckA,
      versionId: ids.versionA,
      entryId: ids.entryA,
      quantity: 3,
      printingUnlocked: true,
    });
    createDeck(connection, source);
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        {
          collectionId: ids.binderA,
          lots: [
            { lotId: p, quantity: 2 },
            { lotId: q, quantity: 1 },
          ],
        },
      ],
    });
    const changed = structuredClone(source);
    changed.version = { ...changed.version, versionId: ids.deckB2, previousVersionId: ids.versionA, revision: 2 };
    changed.version.entries = [
      {
        ...source.version.entries[0]!,
        quantity: 1,
        printing: { state: "printing", printingId: ids.printing, finish: { state: "exact", value: "nonfoil" } },
      },
      { ...source.version.entries[0]!, entryId: ids.entryB, board: "sideboard", quantity: 1 },
    ];
    appendDeckVersion(connection, changed, ids.versionA);
    const child = materializeRegisteredDeckChildDocument(connection, ids.deckA, "Surplus", {
      deckId: ids.deckD,
      versionId: ids.versionD,
      at: ts,
    });
    expect(
      child.version.entries.map((e) => [
        e.board,
        e.quantity,
        e.printing.state === "printing" ? e.printing.printingId : null,
      ]),
    ).toEqual([
      ["mainboard", 1, ids.printing],
      ["sideboard", 1, ids.printing],
      ["mainboard", 1, ids.printing2],
    ]);
    const sideOnly = structuredClone(changed);
    sideOnly.version = {
      ...sideOnly.version,
      versionId: ids.versionC,
      previousVersionId: ids.deckB2,
      revision: 3,
      entries: [{ ...changed.version.entries[0]!, board: "sideboard" }],
    };
    appendDeckVersion(connection, sideOnly, ids.deckB2);
    const sideChild = materializeRegisteredDeckChildDocument(connection, ids.deckA, "Side child", {
      deckId: ids.deckD,
      versionId: ids.versionD,
      at: ts,
    });
    expect(sideChild.version.entries.every((e) => e.board === "sideboard")).toBe(true);
    expect(sideChild.version.entries.reduce((n, e) => n + e.quantity, 0)).toBe(3);
  });

  it("keeps surplus commander printings on mainboard during full disassembly", () => {
    binder(connection, ids.binderA, "Binder A");
    const p = "90000000-0000-4000-8000-000000000081",
      q = "90000000-0000-4000-8000-000000000082";
    addLots(connection, ids.binderA, [
      { id: p, quantity: 1 },
      { id: q, quantity: 2, printingId: ids.printing2 },
    ]);
    const source = document({
      deckId: ids.deckA,
      versionId: ids.versionA,
      entryId: ids.entryA,
      quantity: 3,
      printingUnlocked: true,
    });
    createDeck(connection, source);
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        {
          collectionId: ids.binderA,
          lots: [
            { lotId: p, quantity: 1 },
            { lotId: q, quantity: 2 },
          ],
        },
      ],
    });
    const changed = structuredClone(source);
    changed.version = {
      ...changed.version,
      versionId: ids.deckB2,
      previousVersionId: ids.versionA,
      revision: 2,
      entries: [
        {
          ...source.version.entries[0]!,
          board: "commander",
          quantity: 1,
          printing: { state: "printing", printingId: ids.printing, finish: { state: "exact", value: "nonfoil" } },
        },
      ],
    };
    appendDeckVersion(connection, changed, ids.versionA);
    const result = disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: {
        mode: "new-deck",
        title: "Commander child",
        identity: { deckId: ids.deckD, versionId: ids.versionD, at: ts },
      },
      changedAt: ts,
      expectedCopyCount: 3,
    });
    expect(result.newDeckId).toBe(ids.deckD);
    expect(getRegisteredDeck(connection, ids.deckD)?.copyCount).toBe(3);
    const rows = connection.sqlite
      .prepare("SELECT board,quantity FROM deck_entries WHERE version_id=? ORDER BY board")
      .all(ids.versionD);
    expect(rows).toEqual([
      { board: "commander", quantity: 1 },
      { board: "mainboard", quantity: 2 },
    ]);
  });

  it.each([false, true])("uses separate catalog names and refuses a mismatched printing pair (%s)", (mismatch) => {
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    binder(connection, ids.binderA, "Binder A");
    const lot = "90000000-0000-4000-8000-000000000098";
    addLots(connection, ids.binderA, [{ id: lot, quantity: 1 }]);
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderA, lots: [{ lotId: lot, quantity: 1 }] }],
    });
    const catalogImage = new Database(connection.sqlite.serialize());
    catalogImage.pragma("foreign_keys=OFF");
    catalogImage.exec("DROP TABLE inventory_lots");
    if (mismatch)
      catalogImage.prepare("UPDATE printings SET oracle_id=? WHERE printing_id=?").run(ids.deckF, ids.printing);
    const catalogSqlite = new Database(catalogImage.serialize(), { readonly: true });
    catalogImage.close();
    const catalog = { ...connection, sqlite: catalogSqlite };
    try {
      connection.sqlite.pragma("foreign_keys=OFF");
      connection.sqlite.exec(`CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY);
        INSERT INTO catalog_oracle_identities SELECT oracle_id FROM oracle_cards;
        CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY,oracle_id TEXT,UNIQUE(printing_id,oracle_id));
        INSERT INTO catalog_printing_identities SELECT printing_id,oracle_id FROM printings;`);
      const tables = connection.sqlite
        .prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL")
        .all() as { name: string; sql: string }[];
      for (const table of tables.filter((t) => /REFERENCES\s+[`"]?(?:oracle_cards|printings)/iu.test(t.sql))) {
        const extra = connection.sqlite
          .prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type!='table' AND sql IS NOT NULL")
          .all(table.name) as { sql: string }[];
        connection.sqlite.exec(
          `CREATE TEMP TABLE saved_rows AS SELECT * FROM "${table.name}"; DROP TABLE "${table.name}";`,
        );
        connection.sqlite.exec(
          table.sql
            .replace(/REFERENCES\s+([`"]?)oracle_cards\1/giu, "REFERENCES catalog_oracle_identities")
            .replace(/REFERENCES\s+([`"]?)printings\1/giu, "REFERENCES catalog_printing_identities"),
        );
        connection.sqlite.exec(`INSERT INTO "${table.name}" SELECT * FROM saved_rows; DROP TABLE saved_rows;`);
        for (const object of extra) connection.sqlite.exec(object.sql);
      }
      connection.sqlite.exec("DROP TABLE printings; DROP TABLE oracle_cards");
      connection.sqlite.pragma("foreign_keys=ON");
      if (mismatch) {
        expect(() =>
          connection.sqlite
            .transaction(() =>
              runCatalogUserWrite(connection, catalog, () =>
                disassembleRegisteredDeck(connection, {
                  deckId: ids.deckA,
                  destination: {
                    mode: "new-deck",
                    title: "Mismatch",
                    identity: { deckId: ids.deckD, versionId: ids.versionD, at: ts },
                  },
                  changedAt: ts,
                }),
              ),
            )
            .immediate(),
        ).toThrow(expect.objectContaining({ code: "invalid-copy" }));
        expect(getRegisteredDeck(connection, ids.deckA)?.copyCount).toBe(1);
        expect(getRegisteredDeck(connection, ids.deckD)).toBeNull();
        return;
      }
      const result = connection.sqlite
        .transaction(() =>
          runCatalogUserWrite(connection, catalog, () =>
            disassembleRegisteredDeck(connection, {
              deckId: ids.deckA,
              destination: {
                mode: "new-deck",
                title: "Split child",
                identity: { deckId: ids.deckD, versionId: ids.versionD, at: ts },
              },
              changedAt: ts,
              expectedCopyCount: 1,
            }),
          ),
        )
        .immediate();
      expect(result.newDeckId).toBe(ids.deckD);
      expect(getRegisteredDeck(connection, ids.deckD)?.copyCount).toBe(1);
      expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    } finally {
      catalogSqlite.close();
    }
  });

  it("keeps the deck-owned collection for re-registration and deletes it with the deck", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [
      { id: "90000000-0000-4000-8000-000000000061", quantity: 1 },
      { id: "90000000-0000-4000-8000-000000000062", quantity: 1 },
    ]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    const first = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000061", quantity: 1 }] },
      ],
    });
    expect(() => deleteRegisteredDeckCollection(connection, ids.deckA)).toThrow(RegisteredDeckError);
    disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: { mode: "move", collectionId: ids.binderA },
      changedAt: ts,
    });
    const second = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000062", quantity: 1 }] },
      ],
    });
    expect(second.collectionId).toBe(first.collectionId);
    disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: { mode: "delete" },
      changedAt: ts,
    });
    expect(deleteDeck(connection, ids.deckA, ids.versionA)).toBe(true);
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();
    expect(
      connection.sqlite.prepare("SELECT 1 FROM collection_sources WHERE namespace = ?").get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();
    expect(
      connection.sqlite
        .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
        .pluck()
        .get(`deck-owned-${ids.deckA}`),
    ).toBe(0);
    expect(
      connection.sqlite
        .prepare("SELECT count(*) FROM inventory_lots WHERE source_namespace = ?")
        .pluck()
        .get(`deck-owned-${ids.deckA}`),
    ).toBe(0);
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeUndefined();
    expect(deleteRegisteredDeckCollection(connection, ids.deckA)).toBe(false);
  });

  it("refuses deleting a registered deck before any write", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000063", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000063", quantity: 1 }] },
      ],
    });

    let refusal: unknown;
    try {
      deleteDeck(connection, ids.deckA, ids.versionA);
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(DeckPhysicalHistoryError);
    expect((refusal as DeckPhysicalHistoryError).code).toBe("active-registration");
    expect((refusal as Error).message).toBe("This deck is in your collection. You need to disassemble it first.");
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT deleting FROM decks WHERE id = ?").pluck().get(ids.deckA)).toBe(0);
    expect(getRegisteredDeck(connection, ids.deckA)?.copyCount).toBe(1);
  });

  it("permanently deletes an ordinary deck in a registered-deck store", () => {
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));

    expect(deleteDeck(connection, ids.deckA, ids.versionA)).toBe(true);
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeUndefined();
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();
  });

  it("rolls the deck delete back when the owned-lot purge fails", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000064", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000064", quantity: 1 }] },
      ],
    });
    disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: { mode: "delete" },
      changedAt: ts,
    });
    connection.sqlite.exec(`CREATE TRIGGER fixture_refuse_owned_lot_purge
      BEFORE DELETE ON inventory_lots
      WHEN OLD.source_namespace = 'deck-owned-${ids.deckA}'
      BEGIN SELECT RAISE(ABORT, 'fixture owned-lot purge failure'); END;`);
    try {
      expect(() => deleteDeck(connection, ids.deckA, ids.versionA)).toThrow(/owned-lot purge/u);
    } finally {
      connection.sqlite.exec("DROP TRIGGER fixture_refuse_owned_lot_purge");
    }

    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT 1 FROM deck_heads WHERE deck_id = ?").get(ids.deckA)).toBeTruthy();
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckA}`),
    ).toBeTruthy();
    expect(
      connection.sqlite
        .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
        .pluck()
        .get(`deck-owned-${ids.deckA}`),
    ).toBeGreaterThan(0);
    expect(
      connection.sqlite
        .prepare("SELECT count(*) FROM inventory_lots WHERE source_namespace = ?")
        .pluck()
        .get(`deck-owned-${ids.deckA}`),
    ).toBeGreaterThan(0);
  });

  it("refuses a store without the registered-deck facet", () => {
    const plain = openDatabase(":memory:");
    try {
      migrateDatabase(plain);
      expect(() => registerDeck(plain, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts })).toThrow(
        RegisteredDeckSchemaError,
      );
      expect(() => readCollectionOwnedTotals(plain)).toThrow(RegisteredDeckSchemaError);
    } finally {
      plain.close();
    }
  });

  it("refuses a stale reviewed source head without writing", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000071", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    expect(() =>
      registerDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        registeredAt: ts,
        selections: [
          {
            collectionId: ids.binderA,
            expectedActiveSnapshotId: randomUUID(),
            lots: [{ lotId: "90000000-0000-4000-8000-000000000071", quantity: 1 }],
          },
        ],
      }),
    ).toThrow(/changed since it was read/u);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
  });

  it("rolls back every selection when a later selection is stale", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000104", quantity: 1 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-000000000105", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    expect(() =>
      registerDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        registeredAt: ts,
        selections: [
          {
            collectionId: ids.binderA,
            lots: [{ lotId: "90000000-0000-4000-8000-000000000104", quantity: 1 }],
          },
          {
            collectionId: ids.binderB,
            expectedActiveSnapshotId: randomUUID(),
            lots: [{ lotId: "90000000-0000-4000-8000-000000000105", quantity: 1 }],
          },
        ],
      }),
    ).toThrow(/changed since it was read/u);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
    expect(activeLots(connection, ids.binderB)).toHaveLength(1);
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();
    expect(
      connection.sqlite.prepare("SELECT 1 FROM collection_sources WHERE namespace = ?").get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();
  });

  it("refuses a lot whose printing differs from the built deck's locked printing", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [
      { id: "90000000-0000-4000-8000-000000000081", quantity: 1, printingId: ids.printing2 },
    ]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    expect(() =>
      registerDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        registeredAt: ts,
        selections: [
          {
            collectionId: ids.binderA,
            lots: [{ lotId: "90000000-0000-4000-8000-000000000081", quantity: 1 }],
          },
        ],
      }),
    ).toThrow(/not in the built deck version/u);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
  });

  it("caps a registration selection at the built deck's entry quantity", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000091", quantity: 5 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    expect(() =>
      registerDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        registeredAt: ts,
        selections: [
          { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000091", quantity: 5 }] },
        ],
      }),
    ).toThrow(/exceeds the built deck version requirement/u);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(activeLots(connection, ids.binderA)[0]!.quantity).toBe(5);
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckA}`),
    ).toBeUndefined();

    const partial = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000091", quantity: 1 }] },
      ],
    });
    expect(partial.copyCount).toBe(1);
    expect(readDeckOwnedCopies(connection, ids.deckA)[0]!.quantity).toBe(1);
    expect(activeLots(connection, ids.binderA)[0]!.quantity).toBe(4);
  });

  it("caps a take at the target deck's remaining entry quantity", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000a1", quantity: 2 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-0000000000a2", quantity: 2 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 2 }));
    createDeck(connection, document({ deckId: ids.deckC, versionId: ids.versionC, entryId: ids.entryC, quantity: 3 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000a1", quantity: 2 }] },
      ],
    });
    registerDeck(connection, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-0000000000a2", quantity: 2 }] },
      ],
    });
    registerDeck(connection, { deckId: ids.deckC, builtVersionId: ids.versionC, registeredAt: ts });
    const sourceLot = readDeckOwnedCopies(connection, ids.deckA)[0]!.lotId;

    expect(() =>
      takeRegisteredDeckCards(connection, {
        sourceDeckId: ids.deckA,
        targetDeckId: ids.deckB,
        moves: [{ lotId: sourceLot, quantity: 1 }],
        changedAt: ts,
      }),
    ).toThrow(/exceeds the target deck version requirement/u);
    expect(readDeckOwnedCopies(connection, ids.deckA)[0]!.quantity).toBe(2);
    expect(readDeckOwnedCopies(connection, ids.deckB)[0]!.quantity).toBe(2);

    const partial = takeRegisteredDeckCards(connection, {
      sourceDeckId: ids.deckA,
      targetDeckId: ids.deckC,
      moves: [{ lotId: sourceLot, quantity: 1 }],
      changedAt: ts,
    });
    expect(partial.source.copyCount).toBe(1);
    expect(partial.target.copyCount).toBe(1);
  });

  it("refuses an update selection that over-fills an entry already owned", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000a3", quantity: 2 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-0000000000a4", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000a3", quantity: 2 }] },
      ],
    });

    expect(() =>
      updateRegisteredDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        changedAt: ts,
        selections: [
          { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-0000000000a4", quantity: 1 }] },
        ],
      }),
    ).toThrow(/exceeds the built deck version requirement/u);
    expect(readDeckOwnedCopies(connection, ids.deckA)).toHaveLength(1);
    expect(readDeckOwnedCopies(connection, ids.deckA)[0]!.quantity).toBe(2);
    expect(activeLots(connection, ids.binderB)).toHaveLength(1);
  });

  it("refuses stale reviewed heads on update and take without writing", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    binder(connection, ids.binderC, "Binder C");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000b1", quantity: 2 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-0000000000b2", quantity: 2 }]);
    addLots(connection, ids.binderC, [{ id: "90000000-0000-4000-8000-0000000000b3", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 3 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000b1", quantity: 2 }] },
      ],
    });
    registerDeck(connection, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-0000000000b2", quantity: 2 }] },
      ],
    });

    expect(() =>
      updateRegisteredDeck(connection, {
        deckId: ids.deckB,
        builtVersionId: ids.versionB,
        changedAt: ts,
        selections: [
          {
            collectionId: ids.binderC,
            expectedActiveSnapshotId: randomUUID(),
            lots: [{ lotId: "90000000-0000-4000-8000-0000000000b3", quantity: 1 }],
          },
        ],
      }),
    ).toThrow(/changed since it was read/u);
    expect(readDeckOwnedCopies(connection, ids.deckB)).toHaveLength(1);
    expect(activeLots(connection, ids.binderC)).toHaveLength(1);

    expect(() =>
      updateRegisteredDeck(connection, {
        deckId: ids.deckB,
        builtVersionId: ids.versionB,
        changedAt: ts,
        expectedDestinationActiveSnapshotId: randomUUID(),
        selections: [
          { collectionId: ids.binderC, lots: [{ lotId: "90000000-0000-4000-8000-0000000000b3", quantity: 1 }] },
        ],
      }),
    ).toThrow(/changed since it was read/u);
    expect(readDeckOwnedCopies(connection, ids.deckB)).toHaveLength(1);
    expect(activeLots(connection, ids.binderC)).toHaveLength(1);

    expect(() =>
      takeRegisteredDeckCards(connection, {
        sourceDeckId: ids.deckA,
        targetDeckId: ids.deckB,
        moves: [{ lotId: readDeckOwnedCopies(connection, ids.deckA)[0]!.lotId, quantity: 1 }],
        changedAt: ts,
        expectedSourceActiveSnapshotId: randomUUID(),
      }),
    ).toThrow(/changed since it was read/u);
    expect(readDeckOwnedCopies(connection, ids.deckA)[0]!.quantity).toBe(2);
    expect(readDeckOwnedCopies(connection, ids.deckB)[0]!.quantity).toBe(2);
  });

  it("accepts two source binders against one reviewed destination head and refuses a stale one", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    binder(connection, ids.binderC, "Binder C");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000b4", quantity: 1 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-0000000000b5", quantity: 1 }]);
    addLots(connection, ids.binderC, [{ id: "90000000-0000-4000-8000-0000000000b6", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 3 }));
    registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts });

    const destinationHead = connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(`deck-owned-${ids.deckA}`) as string;
    const updated = updateRegisteredDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      changedAt: ts,
      expectedDestinationActiveSnapshotId: destinationHead,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000b4", quantity: 1 }] },
        { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-0000000000b5", quantity: 1 }] },
      ],
    });
    expect(updated.copyCount).toBe(2);
    expect(activeLots(connection, ids.binderA)).toEqual([]);
    expect(activeLots(connection, ids.binderB)).toEqual([]);

    expect(() =>
      updateRegisteredDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        changedAt: ts,
        expectedDestinationActiveSnapshotId: destinationHead,
        selections: [
          { collectionId: ids.binderC, lots: [{ lotId: "90000000-0000-4000-8000-0000000000b6", quantity: 1 }] },
        ],
      }),
    ).toThrow(/changed since it was read/u);
    expect(readDeckOwnedCopies(connection, ids.deckA)).toHaveLength(2);
    expect(activeLots(connection, ids.binderC)).toHaveLength(1);
  });

  it("materializes the new deck from owned copies inside the transaction, not a short source entry", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000c1", quantity: 2 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000c1", quantity: 2 }] },
      ],
    });
    // The planned decklist is shorter than the two copies the registration owns.
    appendDeckVersion(
      connection,
      document({
        deckId: ids.deckA,
        versionId: ids.versionB,
        entryId: ids.entryA,
        quantity: 1,
        revision: 2,
        previousVersionId: ids.versionA,
      }),
      ids.versionA,
    );

    const rebuilt = disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: {
        mode: "new-deck",
        title: "Owned-copy rebuild",
        identity: { deckId: ids.deckD, versionId: ids.versionD, at: ts },
      },
      changedAt: ts,
    });
    expect(rebuilt.releasedQuantity).toBe(2);
    expect(getRegisteredDeck(connection, ids.deckD)?.copyCount).toBe(2);
    expect(
      connection.sqlite.prepare("SELECT board, quantity FROM deck_entries WHERE version_id = ?").all(ids.versionD),
    ).toEqual([{ board: "mainboard", quantity: 2 }]);
  });

  it("rolls back a new deck created before a disassemble write fails", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000c3", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000c3", quantity: 1 }] },
      ],
    });
    const target = { deckId: ids.deckD, versionId: ids.versionD, at: ts };
    connection.sqlite.exec(`
      CREATE TRIGGER injected_new_deck_failure BEFORE INSERT ON inventory_lots
      WHEN NEW.source_namespace = 'deck-owned-${ids.deckD}'
      BEGIN SELECT RAISE(ABORT, 'injected new deck failure'); END;
    `);
    expect(() =>
      disassembleRegisteredDeck(connection, {
        deckId: ids.deckA,
        destination: { mode: "new-deck", title: "Rebuilt deck", identity: target },
        changedAt: ts,
      }),
    ).toThrow(/injected new deck failure/u);
    connection.sqlite.exec("DROP TRIGGER injected_new_deck_failure");
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckD)).toBeUndefined();
    expect(getRegisteredDeck(connection, ids.deckA)).not.toBeNull();
    expect(readDeckOwnedCopies(connection, ids.deckA)).toHaveLength(1);
    expect(
      connection.sqlite
        .prepare("SELECT 1 FROM named_collections WHERE source_namespace = ?")
        .get(`deck-owned-${ids.deckD}`),
    ).toBeUndefined();
  });

  it("rolls back a disassemble move when the destination write fails", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000d1", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000d1", quantity: 1 }] },
      ],
    });
    connection.sqlite.exec(`
      CREATE TRIGGER injected_disassemble_failure BEFORE INSERT ON inventory_lots
      WHEN NEW.source_namespace = '${binderNamespace(ids.binderB)}'
      BEGIN SELECT RAISE(ABORT, 'injected disassemble failure'); END;
    `);
    expect(() =>
      disassembleRegisteredDeck(connection, {
        deckId: ids.deckA,
        destination: { mode: "move", collectionId: ids.binderB },
        changedAt: ts,
      }),
    ).toThrow(/injected disassemble failure/u);
    connection.sqlite.exec("DROP TRIGGER injected_disassemble_failure");
    expect(getRegisteredDeck(connection, ids.deckA)).not.toBeNull();
    expect(readDeckOwnedCopies(connection, ids.deckA)).toHaveLength(1);
    expect(activeLots(connection, ids.binderB)).toEqual([]);
  });

  it("refuses to delete a deck whose internal collection still has cards and rolls the deck delete back", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000e1", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    const summary = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000e1", quantity: 1 }] },
      ],
    });
    connection.sqlite.prepare("DELETE FROM registered_decks WHERE deck_id = ?").run(ids.deckA);
    expect(() => deleteDeck(connection, ids.deckA, ids.versionA)).toThrow(/still has cards/u);
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT 1 FROM deck_heads WHERE deck_id = ?").get(ids.deckA)).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT 1 FROM deck_versions WHERE id = ?").get(ids.versionA)).toBeTruthy();
    expect(
      connection.sqlite.prepare("SELECT 1 FROM named_collections WHERE id = ?").get(summary.collectionId),
    ).toBeTruthy();
    expect(activeLots(connection, summary.collectionId)).toHaveLength(1);
  });

  it("rolls the deck and its collection back when the collection delete fails", () => {
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    const summary = registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts });
    disassembleRegisteredDeck(connection, { deckId: ids.deckA, destination: { mode: "delete" }, changedAt: ts });
    connection.sqlite.exec(`
      CREATE TRIGGER injected_collection_delete_failure BEFORE DELETE ON named_collections
      WHEN OLD.id = '${summary.collectionId}'
      BEGIN SELECT RAISE(ABORT, 'injected collection delete failure'); END;
    `);
    expect(() => deleteDeck(connection, ids.deckA, ids.versionA)).toThrow(/injected collection delete failure/u);
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeTruthy();
    expect(connection.sqlite.prepare("SELECT 1 FROM deck_versions WHERE id = ?").get(ids.versionA)).toBeTruthy();
    expect(
      connection.sqlite.prepare("SELECT 1 FROM named_collections WHERE id = ?").get(summary.collectionId),
    ).toBeTruthy();
  });

  it("deletes an empty registered deck and its collection", () => {
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    const summary = registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts });
    const deleted = disassembleRegisteredDeck(connection, {
      deckId: ids.deckA,
      destination: { mode: "delete" },
      changedAt: ts,
    });
    expect(deleted.releasedQuantity).toBe(0);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(activeLots(connection, summary.collectionId)).toEqual([]);
    expect(deleteDeck(connection, ids.deckA, ids.versionA)).toBe(true);
    expect(
      connection.sqlite.prepare("SELECT 1 FROM named_collections WHERE id = ?").get(summary.collectionId),
    ).toBeUndefined();
  });

  it("rolls the deck delete back when the collection has no active head", () => {
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    const summary = registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts });
    disassembleRegisteredDeck(connection, { deckId: ids.deckA, destination: { mode: "delete" }, changedAt: ts });
    connection.sqlite
      .prepare("DELETE FROM collection_source_heads WHERE source_namespace = ?")
      .run(`deck-owned-${ids.deckA}`);
    expect(() => deleteDeck(connection, ids.deckA, ids.versionA)).toThrow(/unavailable/u);
    expect(connection.sqlite.prepare("SELECT 1 FROM decks WHERE id = ?").get(ids.deckA)).toBeTruthy();
    expect(
      connection.sqlite.prepare("SELECT 1 FROM named_collections WHERE id = ?").get(summary.collectionId),
    ).toBeTruthy();
  });

  it("refuses a second registration without changing the first", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000f1", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000f1", quantity: 1 }] },
      ],
    });
    expect(() =>
      registerDeck(connection, {
        deckId: ids.deckA,
        builtVersionId: ids.versionA,
        registeredAt: ts,
      }),
    ).toThrow(/already registered/u);
    expect(readDeckOwnedCopies(connection, ids.deckA)).toHaveLength(1);
  });

  it("refuses to register over a retained collection that still has cards", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-0000000000f2", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    const summary = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-0000000000f2", quantity: 1 }] },
      ],
    });
    connection.sqlite.prepare("DELETE FROM registered_decks WHERE deck_id = ?").run(ids.deckA);
    expect(() =>
      registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts }),
    ).toThrow(/collection still has cards/u);
    expect(getRegisteredDeck(connection, ids.deckA)).toBeNull();
    expect(activeLots(connection, summary.collectionId)).toHaveLength(1);
    expect(
      connection.sqlite
        .prepare("SELECT count(*) FROM named_collections WHERE source_namespace = ?")
        .pluck()
        .get(`deck-owned-${ids.deckA}`),
    ).toBe(1);
  });

  it("takes a registered deck's collection through the reviewed take path", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000101", quantity: 1 }]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-000000000102", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 1 }));
    const deckB = registerDeck(connection, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderB, lots: [{ lotId: "90000000-0000-4000-8000-000000000102", quantity: 1 }] },
      ],
    });
    const deckA = registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        {
          collectionId: deckB.collectionId,
          lots: [{ lotId: readDeckOwnedCopies(connection, ids.deckB)[0]!.lotId, quantity: 1 }],
        },
      ],
    });
    expect(deckA.copyCount).toBe(1);
    expect(getRegisteredDeck(connection, ids.deckB)?.copyCount).toBe(0);
    expect(getRegisteredDeck(connection, ids.deckB)).not.toBeNull();
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
  });

  it("refuses a public move into a registered deck's internal collection", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000103", quantity: 1 }]);
    createDeck(connection, document({ deckId: ids.deckB, versionId: ids.versionB, entryId: ids.entryB, quantity: 1 }));
    const deckB = registerDeck(connection, { deckId: ids.deckB, builtVersionId: ids.versionB, registeredAt: ts });
    expect(() =>
      moveCollectionLots(connection, {
        sourceCollectionId: ids.binderA,
        destinationCollectionId: deckB.collectionId,
        moves: [{ lotId: "90000000-0000-4000-8000-000000000103", quantity: 1 }],
        changedAt: ts,
      }),
    ).toThrow(/unavailable/u);
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
    expect(activeLots(connection, deckB.collectionId)).toEqual([]);
  });

  it("validates a disassemble destination even with zero own copies", () => {
    binder(connection, ids.binderB, "Binder B");
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 1 }));
    registerDeck(connection, { deckId: ids.deckA, builtVersionId: ids.versionA, registeredAt: ts });
    expect(() =>
      disassembleRegisteredDeck(connection, {
        deckId: ids.deckA,
        destination: {
          mode: "move",
          collectionId: ids.binderB,
          expectedActiveSnapshotId: randomUUID(),
        },
        changedAt: ts,
      }),
    ).toThrow(/changed since it was read/u);
    expect(getRegisteredDeck(connection, ids.deckA)).not.toBeNull();
    connection.sqlite.prepare("DELETE FROM named_collections WHERE id = ?").run(ids.binderB);
    expect(() =>
      disassembleRegisteredDeck(connection, {
        deckId: ids.deckA,
        destination: { mode: "move", collectionId: ids.binderB },
        changedAt: ts,
      }),
    ).toThrow(/unavailable/u);
    expect(getRegisteredDeck(connection, ids.deckA)).not.toBeNull();
  });

  it("excludes retired collections from owned totals", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000121", quantity: 3 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000121", quantity: 2 }] },
      ],
    });
    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 3, deckOwned: 2, binderOwned: 1 });

    connection.sqlite.exec("ALTER TABLE named_collections ADD COLUMN retired_at TEXT");
    connection.sqlite
      .prepare("UPDATE named_collections SET retired_at = ?, updated_at = ? WHERE id = ?")
      .run(ts, ts, ids.binderA);

    expect(readCollectionOwnedTotals(connection)).toEqual({ owned: 2, deckOwned: 2, binderOwned: 0 });
    expect(activeLots(connection, ids.binderA)).toHaveLength(1);
  });

  it("sums exact owned counts by Oracle ID for one binder or every active binder", () => {
    binder(connection, ids.binderA, "Binder A");
    binder(connection, ids.binderB, "Binder B");
    addLots(connection, ids.binderA, [
      { id: "90000000-0000-4000-8000-000000000131", quantity: 3 },
      { id: "90000000-0000-4000-8000-000000000132", quantity: 2, finish: "foil" },
    ]);
    addLots(connection, ids.binderB, [{ id: "90000000-0000-4000-8000-000000000133", quantity: 4 }]);

    expect(readOwnedCountsByOracle(connection, [ids.oracle], binderNamespace(ids.binderA))).toEqual(
      new Map([[ids.oracle, 5]]),
    );
    expect(readOwnedCountsByOracle(connection, [ids.oracle])).toEqual(new Map([[ids.oracle, 9]]));
    expect(readOwnedCountsByOracle(connection, [ids.oracle, "40000000-0000-4000-8000-000000000002"])).toEqual(
      new Map([
        [ids.oracle, 9],
        ["40000000-0000-4000-8000-000000000002", 0],
      ]),
    );
    expect(readOwnedCountsByOracle(connection, [])).toEqual(new Map());

    connection.sqlite.exec("ALTER TABLE named_collections ADD COLUMN retired_at TEXT");
    connection.sqlite
      .prepare("UPDATE named_collections SET retired_at = ?, updated_at = ? WHERE id = ?")
      .run(ts, ts, ids.binderB);
    expect(readOwnedCountsByOracle(connection, [ids.oracle])).toEqual(new Map([[ids.oracle, 5]]));
  });

  it("reports the authored 100-copy budgets", () => {
    const seeded = (prefix: number, count: number) =>
      Array.from({ length: count }, (_, index) => {
        const id = `a0000000-0000-4000-8000-${String(prefix * 1000 + index).padStart(12, "0")}`;
        return { id, lotId: id, quantity: 1 };
      });
    for (const [collectionId, name, prefix] of [
      [ids.binderA, "Binder A", 1],
      [ids.binderB, "Binder B", 2],
      [ids.binderC, "Binder C", 3],
      [ids.binderD, "Binder D", 4],
      [ids.binderE, "Binder E", 5],
    ] as const) {
      binder(connection, collectionId, name);
      addLots(connection, collectionId, seeded(prefix, 100));
    }
    for (const [deckId, versionId, entryId, title] of [
      [ids.deckA, ids.versionA, ids.entryA, "Deck A"],
      [ids.deckB, ids.versionB, ids.entryB, "Deck B"],
      [ids.deckC, ids.versionC, ids.entryC, "Deck C"],
      [ids.deckD, ids.versionD, ids.entryD, "Deck D"],
      [ids.deckE, ids.versionE, ids.entryE, "Deck E"],
    ] as const) {
      createDeck(connection, document({ deckId, versionId, entryId, quantity: 100, title }));
    }
    const selectFrom = (binderId: string, prefix: number) => [
      {
        collectionId: binderId,
        lots: seeded(prefix, 100),
      },
    ];
    const activeSelection = (binderId: string, limit = 100) => [
      {
        collectionId: binderId,
        lots: activeLots(connection, binderId)
          .slice(0, limit)
          .map((row) => ({ lotId: row.id, quantity: row.quantity })),
      },
    ];

    let started = performance.now();
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: selectFrom(ids.binderA, 1),
    });
    const registerMs = performance.now() - started;

    registerDeck(connection, { deckId: ids.deckB, builtVersionId: ids.versionB, registeredAt: ts });
    started = performance.now();
    takeRegisteredDeckCards(connection, {
      sourceDeckId: ids.deckA,
      targetDeckId: ids.deckB,
      moves: readDeckOwnedCopies(connection, ids.deckA).map((copy) => ({ lotId: copy.lotId, quantity: copy.quantity })),
      changedAt: ts,
    });
    const takeMs = performance.now() - started;

    started = performance.now();
    moveCollectionLots(connection, {
      sourceCollectionId: ids.binderC,
      destinationCollectionId: ids.binderD,
      moves: seeded(3, 100),
      changedAt: ts,
    });
    const moveMs = performance.now() - started;

    registerDeck(connection, {
      deckId: ids.deckC,
      builtVersionId: ids.versionC,
      registeredAt: ts,
      selections: activeSelection(ids.binderD),
    });
    started = performance.now();
    disassembleRegisteredDeck(connection, {
      deckId: ids.deckC,
      destination: { mode: "move", collectionId: ids.binderE },
      changedAt: ts,
    });
    const disassembleMoveMs = performance.now() - started;

    registerDeck(connection, {
      deckId: ids.deckD,
      builtVersionId: ids.versionD,
      registeredAt: ts,
      selections: activeSelection(ids.binderE),
    });
    started = performance.now();
    disassembleRegisteredDeck(connection, { deckId: ids.deckD, destination: { mode: "delete" }, changedAt: ts });
    const disassembleDeleteMs = performance.now() - started;

    registerDeck(connection, {
      deckId: ids.deckE,
      builtVersionId: ids.versionE,
      registeredAt: ts,
      selections: activeSelection(ids.binderD),
    });
    started = performance.now();
    disassembleRegisteredDeck(connection, {
      deckId: ids.deckE,
      destination: {
        mode: "new-deck",
        title: "Rebuilt timing deck",
        identity: { deckId: ids.deckF, versionId: ids.versionF, at: ts },
      },
      changedAt: ts,
    });
    const disassembleNewDeckMs = performance.now() - started;
    expect(getRegisteredDeck(connection, ids.deckF)?.copyCount).toBe(100);

    console.info(
      `registered-deck budgets: register ${registerMs.toFixed(1)}ms, take ${takeMs.toFixed(1)}ms, move ${moveMs.toFixed(1)}ms, disassemble-move ${disassembleMoveMs.toFixed(1)}ms, disassemble-delete ${disassembleDeleteMs.toFixed(1)}ms, disassemble-new-deck ${disassembleNewDeckMs.toFixed(1)}ms`,
    );
  });

  it("keeps a commander's board when the source entry's printing is unlocked", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000070", quantity: 1 }]);
    const source = document({
      deckId: ids.deckA,
      versionId: ids.versionA,
      entryId: ids.entryA,
      quantity: 1,
      board: "commander",
      printingUnlocked: true,
    });
    // Same oracle on two boards: the board-rank then entry-ID tie-break is stable.
    createDeck(
      connection,
      deckDocumentSchema.parse({
        ...source,
        version: {
          ...source.version,
          entries: [
            ...source.version.entries,
            { ...source.version.entries[0]!, entryId: ids.entryB, board: "sideboard" },
          ],
        },
      }),
    );
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000070", quantity: 1 }] },
      ],
    });

    const child = materializeRegisteredDeckChildDocument(connection, ids.deckA, "Child deck", {
      deckId: ids.deckB,
      versionId: ids.versionB,
      at: ts,
    });
    expect(child.version.entries.map((entry) => entry.board)).toEqual(["commander"]);
    expect(child.version.entries[0]?.printing).toMatchObject({ state: "printing", printingId: ids.printing });
  });

  it("keeps a sideboard entry's board when its printing is unlocked", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000071", quantity: 1 }]);
    createDeck(
      connection,
      document({
        deckId: ids.deckA,
        versionId: ids.versionA,
        entryId: ids.entryA,
        quantity: 1,
        board: "sideboard",
        printingUnlocked: true,
      }),
    );
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000071", quantity: 1 }] },
      ],
    });

    const child = materializeRegisteredDeckChildDocument(connection, ids.deckA, "Child deck", {
      deckId: ids.deckB,
      versionId: ids.versionB,
      at: ts,
    });
    expect(child.version.entries.map((entry) => entry.board)).toEqual(["sideboard"]);
  });

  it("refuses a disassemble when the card count the dialog showed is stale", () => {
    binder(connection, ids.binderA, "Binder A");
    addLots(connection, ids.binderA, [{ id: "90000000-0000-4000-8000-000000000072", quantity: 2 }]);
    createDeck(connection, document({ deckId: ids.deckA, versionId: ids.versionA, entryId: ids.entryA, quantity: 2 }));
    registerDeck(connection, {
      deckId: ids.deckA,
      builtVersionId: ids.versionA,
      registeredAt: ts,
      selections: [
        { collectionId: ids.binderA, lots: [{ lotId: "90000000-0000-4000-8000-000000000072", quantity: 2 }] },
      ],
    });

    let refusal: unknown;
    try {
      disassembleRegisteredDeck(connection, {
        deckId: ids.deckA,
        destination: { mode: "delete" },
        changedAt: ts,
        expectedCopyCount: 3,
      });
    } catch (error) {
      refusal = error;
    }
    expect(refusal).toBeInstanceOf(RegisteredDeckError);
    expect((refusal as RegisteredDeckError).code).toBe("stale-copy-count");
    expect(getRegisteredDeck(connection, ids.deckA)?.copyCount).toBe(2);
  });
});
