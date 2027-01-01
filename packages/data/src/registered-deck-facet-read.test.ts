import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type DeckDocument,
  type DeckEntry,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
  oracleIdSchema,
  printingIdSchema,
} from "@mtg-tool/shared";
import { afterEach, describe, expect, it } from "vitest";
import { createCatalogReadView } from "./catalog-read-view.js";
import { runCatalogUserWrite } from "./catalog-user-write-context.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { getStoredDeckBuildability } from "./deck-buildability.js";
import { createDeck } from "./deck-store.js";
import { migrateDatabase } from "./migrations.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import {
  getRegisteredDeckLocationCards,
  getRegisteredDeckLocationOverview,
  RegisteredDeckLocationIntegrityError,
} from "./registered-deck-facet-read.js";
import { CollectionConservationError } from "./registered-deck-read.js";
import { registerDeck } from "./registered-deck-store.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const ts = "2026-11-03T00:00:00.000Z";
const ids = {
  snapshot: "60000000-0000-4000-8000-000000000001",
  deck: "10000000-0000-4000-8000-000000000001",
  version: "20000000-0000-4000-8000-000000000001",
  entryFull: "30000000-0000-4000-8000-000000000001",
  entryPartial: "30000000-0000-4000-8000-000000000002",
  entryMissing: "30000000-0000-4000-8000-000000000003",
  oracleFull: "40000000-0000-4000-8000-000000000001",
  oraclePartial: "40000000-0000-4000-8000-000000000002",
  oracleMissing: "40000000-0000-4000-8000-000000000003",
  printingFull: "50000000-0000-4000-8000-000000000001",
  printingFullAlt: "50000000-0000-4000-8000-000000000011",
  printingPartial: "50000000-0000-4000-8000-000000000002",
  printingMissing: "50000000-0000-4000-8000-000000000003",
  binder: "70000000-0000-4000-8000-000000000001",
  binderSnapshot: "60000000-0000-4000-8000-000000000002",
  binderHistorySnapshot: "60000000-0000-4000-8000-000000000003",
  binderLot: "90000000-0000-4000-8000-000000000001",
  binderHistoryLot: "90000000-0000-4000-8000-000000000002",
  deckLotFull: "90000000-0000-4000-8000-000000000003",
  deckLotPartial: "90000000-0000-4000-8000-000000000004",
  deckLotAlternate: "90000000-0000-4000-8000-000000000005",
  deckLotFoil: "90000000-0000-4000-8000-000000000006",
  deckLotUnknownFinish: "90000000-0000-4000-8000-000000000007",
  deckLotJapanese: "90000000-0000-4000-8000-000000000008",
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
function entry(entryId: string, quantity: number, oracleId: string, printingId: string): DeckEntry {
  return {
    entryId: deckEntryIdSchema.parse(entryId),
    board: "mainboard" satisfies DeckEntry["board"],
    quantity,
    name: "Fixture Card",
    identity: { state: "known", oracleId: oracleIdSchema.parse(oracleId) },
    printing: {
      state: "printing",
      printingId: printingIdSchema.parse(printingId),
      finish: { state: "exact", value: "nonfoil" },
    },
  };
}
function document(): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: ids.deck,
    createdAt: ts,
    version: {
      versionId: ids.version,
      revision: 1,
      previousVersionId: null,
      createdAt: ts,
      title: "Facet read deck",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        entry(ids.entryFull, 3, ids.oracleFull, ids.printingFull),
        entry(ids.entryPartial, 2, ids.oraclePartial, ids.printingPartial),
        entry(ids.entryMissing, 1, ids.oracleMissing, ids.printingMissing),
      ],
    },
  });
}

const directories: string[] = [];
const connections: DatabaseConnection[] = [];
afterEach(async () => {
  for (const connection of connections.splice(0)) {
    try {
      connection.close();
    } catch {
      // A read view may already have closed its native handle with the test.
    }
  }
  for (const directory of directories.splice(0)) await rm(directory, { recursive: true, force: true });
});

function seedCatalog(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      '${ids.snapshot}', 'fixture', 'all-cards', '${ts}', 'known',
      NULL, '${ts}', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );
  `);
  for (const [oracleId, printingId, name, collector] of [
    [ids.oracleFull, ids.printingFull, "Full Card", "1"],
    [ids.oracleFull, ids.printingFullAlt, "Full Card", "11"],
    [ids.oraclePartial, ids.printingPartial, "Partial Card", "2"],
    [ids.oracleMissing, ids.printingMissing, "Missing Card", "3"],
  ] as const) {
    connection.sqlite
      .prepare(`
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES (?, ?, 'normal', '[]', 1, ?)
        ON CONFLICT(oracle_id) DO NOTHING
      `)
      .run(oracleId, name, ids.snapshot);
    connection.sqlite
      .prepare(`
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
          set_name, collector_number, language, released_at, released_at_state,
          released_at_reason, rarity, rarity_state, rarity_reason, games_json,
          schema_version, source_snapshot_id
        ) VALUES (?, ?, 'known', NULL, ?, 'tst', 'Test Set', ?, 'en', '2026-01-01',
          'known', NULL, 'common', 'known', NULL, '["paper"]', 1, ?)
      `)
      .run(printingId, oracleId, name, collector, ids.snapshot);
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
      .run(printingId);
    if (printingId === ids.printingFull)
      connection.sqlite
        .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
        .run(printingId);
  }
}

function addLot(
  connection: DatabaseConnection,
  snapshotId: string,
  lot: {
    id: string;
    oracleId: string;
    printingId: string;
    namespace: string;
    quantity: number;
    finish?: "nonfoil" | "foil" | null;
    language?: string | null;
  },
): void {
  connection.sqlite
    .prepare(`
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, created_at)
      VALUES (?, ?, ?, ?, 'near mint', ?, ?, 'manual', ?, ?)
    `)
    .run(
      lot.id,
      lot.oracleId,
      lot.printingId,
      lot.finish === undefined ? "nonfoil" : lot.finish,
      lot.language === undefined ? "en" : lot.language,
      lot.quantity,
      lot.namespace,
      ts,
    );
  connection.sqlite
    .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
    .run(snapshotId, lot.id);
}

interface Fixture {
  read: DatabaseConnection;
  directory: string;
  userPath: string;
  duplicate?: boolean;
}

interface FixtureOptions {
  empty?: boolean;
  duplicate?: boolean;
  /** "none" exercises a registered deck that owns zero copies. */
  ownLots?: "default" | "none" | "surplus" | "language";
  binderLots?: boolean;
  binderLotCount?: number;
  register?: boolean;
  headlessDeck?: boolean;
  /** A valid empty registered-deck collection with no source head or snapshots. */
  headlessOwnCollection?: boolean;
}

/**
 * Convert the authored setup database into the split user shape: catalog rows
 * live only in the attached component, while the user tables keep identity
 * registries for their foreign keys.
 */
function convertUserToSplit(user: DatabaseConnection): void {
  const db = user.sqlite;
  db.pragma("foreign_keys=OFF");
  try {
    db.exec(`
      CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY);
      INSERT INTO catalog_oracle_identities SELECT oracle_id FROM oracle_cards;
      CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY,oracle_id TEXT,UNIQUE(printing_id,oracle_id));
      INSERT INTO catalog_printing_identities SELECT printing_id,oracle_id FROM printings;
      CREATE TABLE catalog_finish_identities(printing_id TEXT,finish TEXT,PRIMARY KEY(printing_id,finish));
      INSERT INTO catalog_finish_identities SELECT printing_id,finish FROM printing_finishes;
    `);
    const tables = db.prepare("SELECT name,sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL").all() as {
      name: string;
      sql: string;
    }[];
    for (const table of tables.filter((row) =>
      /REFERENCES\s+[`"]?(?:oracle_cards|printings|printing_finishes)/iu.test(row.sql),
    )) {
      const extra = db
        .prepare("SELECT sql FROM sqlite_master WHERE tbl_name=? AND type!='table' AND sql IS NOT NULL")
        .all(table.name) as { sql: string }[];
      db.exec(`CREATE TEMP TABLE saved_rows AS SELECT * FROM "${table.name}"; DROP TABLE "${table.name}";`);
      db.exec(
        table.sql
          .replace(/REFERENCES\s+([`"]?)oracle_cards\1/giu, "REFERENCES catalog_oracle_identities")
          .replace(/REFERENCES\s+([`"]?)printings\1/giu, "REFERENCES catalog_printing_identities")
          .replace(/REFERENCES\s+([`"]?)printing_finishes\1/giu, "REFERENCES catalog_finish_identities"),
      );
      db.exec(`INSERT INTO "${table.name}" SELECT * FROM saved_rows; DROP TABLE saved_rows;`);
      for (const object of extra) db.exec(object.sql);
    }
    db.exec("DROP TABLE printing_finishes; DROP TABLE printings; DROP TABLE oracle_cards");
  } finally {
    db.pragma("foreign_keys=ON");
  }
}

async function fixture(options: FixtureOptions = {}): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-facet-read-"));
  directories.push(directory);
  const catalogPath = join(directory, "catalog.sqlite");
  const catalog = openDatabase(catalogPath);
  migrateDatabase(catalog);
  seedCatalog(catalog);
  catalog.close();

  const userPath = join(directory, "user.sqlite");
  const catalogRead = openDatabase(catalogPath, { readonly: true, fileMustExist: true });
  const user = openDatabase(userPath);
  try {
    migrateDatabase(user);
    // Setup writes need the same identity rows the production writer validates;
    // the conversion below removes them from the user file before reads.
    seedCatalog(user);
    user.sqlite.pragma("foreign_keys=ON");
    user.sqlite.pragma("recursive_triggers=ON");
    user.sqlite.transaction(() => {
      user.sqlite.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(user.sqlite);
      installRegisteredDeckSchema(user.sqlite);
    })();
    if (!options.empty) {
      const registered = options.register !== false;
      user.sqlite.transaction(() =>
        runCatalogUserWrite(user, catalogRead, () => {
          createDeck(user, document());
          const other = document();
          other.deckId = deckIdSchema.parse("10000000-0000-4000-8000-000000000002");
          other.version.versionId = deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002");
          createDeck(user, other);
          if (registered)
            registerDeck(user, {
              deckId: deckIdSchema.parse(ids.deck),
              builtVersionId: deckVersionIdSchema.parse(ids.version),
              registeredAt: ts,
            });
        }),
      )();
      const binderNamespace = `collection-${ids.binder}`;
      user.sqlite.transaction(() =>
        createEmptyNamedCollection(user.sqlite, {
          collectionId: ids.binder,
          sourceNamespace: binderNamespace,
          snapshotId: ids.binderSnapshot,
          displayName: "Binder",
          createdAt: ts,
        }),
      )();
      if (options.binderLotCount !== undefined) {
        const insertLot = user.sqlite.prepare(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
            source_kind, source_namespace, created_at)
          VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', 1, 'manual', ?, ?)
        `);
        const insertMember = user.sqlite.prepare(
          "INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)",
        );
        const insertMany = user.sqlite.transaction(() => {
          for (let index = 0; index < options.binderLotCount!; index += 1) {
            const lotId = randomUUID();
            insertLot.run(lotId, ids.oracleFull, ids.printingFullAlt, binderNamespace, ts);
            insertMember.run(ids.binderSnapshot, lotId);
          }
        });
        insertMany();
      } else if (options.binderLots !== false) {
        addLot(user, ids.binderSnapshot, {
          id: ids.binderLot,
          oracleId: ids.oracleFull,
          printingId: ids.printingFullAlt,
          namespace: binderNamespace,
          quantity: 1,
        });
        // Historical rows stay in their own snapshot and never become current.
        user.sqlite
          .prepare(
            `INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
             VALUES (?, ?, ?, NULL, 'manual-edit', ?)`,
          )
          .run(ids.binderHistorySnapshot, binderNamespace, ids.binderSnapshot, ts);
        addLot(user, ids.binderHistorySnapshot, {
          id: ids.binderHistoryLot,
          oracleId: ids.oraclePartial,
          printingId: ids.printingPartial,
          namespace: binderNamespace,
          quantity: 5,
        });
      }
      if (registered) {
        const collectionId = user.sqlite
          .prepare("SELECT collection_id FROM registered_decks WHERE deck_id = ?")
          .pluck()
          .get(ids.deck) as string;
        const namespace = user.sqlite
          .prepare("SELECT source_namespace FROM named_collections WHERE id = ?")
          .pluck()
          .get(collectionId) as string;
        const snapshotId = user.sqlite
          .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
          .pluck()
          .get(namespace) as string;
        if (options.ownLots !== "none") {
          addLot(user, snapshotId, {
            id: ids.deckLotFull,
            oracleId: ids.oracleFull,
            printingId: ids.printingFull,
            namespace,
            quantity: 2,
          });
          addLot(user, snapshotId, {
            id: ids.deckLotPartial,
            oracleId: ids.oraclePartial,
            printingId: ids.printingPartial,
            namespace,
            quantity: 1,
          });
        }
        if (options.ownLots === "surplus") {
          // Owned but not covered by the strict entry printing/finish locks.
          addLot(user, snapshotId, {
            id: ids.deckLotAlternate,
            oracleId: ids.oracleFull,
            printingId: ids.printingFullAlt,
            namespace,
            quantity: 2,
          });
          addLot(user, snapshotId, {
            id: ids.deckLotFoil,
            oracleId: ids.oracleFull,
            printingId: ids.printingFull,
            namespace,
            quantity: 1,
            finish: "foil",
          });
          addLot(user, snapshotId, {
            id: ids.deckLotUnknownFinish,
            oracleId: ids.oracleFull,
            printingId: ids.printingFull,
            namespace,
            quantity: 1,
            finish: null,
          });
        }
        if (options.ownLots === "language")
          addLot(user, snapshotId, {
            id: ids.deckLotJapanese,
            oracleId: ids.oracleFull,
            printingId: ids.printingFull,
            namespace,
            quantity: 1,
            language: "ja",
          });
        if (options.headlessOwnCollection) {
          user.sqlite.prepare("DELETE FROM collection_source_heads WHERE source_namespace = ?").run(namespace);
          user.sqlite.prepare("DELETE FROM collection_snapshots WHERE source_namespace = ?").run(namespace);
        }
        if (options.headlessDeck) user.sqlite.prepare("DELETE FROM deck_heads WHERE deck_id = ?").run(ids.deck);
      }
      if (options.duplicate) {
        // The same lot under two active heads is the conservation failure the
        // overview and detail must refuse.
        user.sqlite
          .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
          .run(ids.binderSnapshot, ids.deckLotFull);
      }
    }
    convertUserToSplit(user);
  } finally {
    catalogRead.close();
    user.close();
  }

  const readonly = openDatabase(userPath, { readonly: true, fileMustExist: true });
  const read = createCatalogReadView(
    readonly.sqlite,
    [{ generationId: "authored-catalog", path: catalogPath }],
    ids.snapshot,
  );
  connections.push(read);
  return { read, directory, userPath, duplicate: options.duplicate };
}

const options = {
  collectionIds: [ids.binder],
  boards: ["commander", "companion", "mainboard"] as const,
  includeBasicLands: true,
  useSpecifiedVersions: true,
  lookInOtherDecks: false,
  allowProxies: false,
  languages: null,
};

describe("registered-deck facet reads", () => {
  it("refuses a registration rebound to another collection", async () => {
    const { read, userPath } = await fixture();
    const writer = openDatabase(userPath);
    try {
      writer.sqlite
        .prepare("UPDATE registered_decks SET collection_id = ? WHERE deck_id = ?")
        .run(ids.binder, ids.deck);
    } finally {
      writer.close();
    }
    expect(() => getRegisteredDeckLocationOverview(read)).toThrow(RegisteredDeckLocationIntegrityError);
    expect(() =>
      getRegisteredDeckLocationCards(read, "registered-deck", ids.deck, { offset: 0, limit: 60, query: "" }),
    ).toThrow(RegisteredDeckLocationIntegrityError);
  });

  it("enforces the other-decks toggle even for caller-supplied deck ids", async () => {
    const { read } = await fixture();
    const target = deckIdSchema.parse("10000000-0000-4000-8000-000000000002");
    const version = deckVersionIdSchema.parse("20000000-0000-4000-8000-000000000002");
    const excluded = getStoredDeckBuildability(read, target, version, { ...options, collectionIds: [ids.deck] });
    const included = getStoredDeckBuildability(read, target, version, {
      ...options,
      collectionIds: [ids.deck],
      lookInOtherDecks: true,
    });
    expect(excluded).toMatchObject({
      state: "compared",
      matchedQuantity: 0,
      options: { collectionIds: [] },
      sourceHeads: [],
    });
    expect(included).toMatchObject({
      state: "compared",
      matchedQuantity: 3,
      options: { collectionIds: [ids.deck] },
      sourceHeads: [{ collectionId: ids.deck }],
    });
  });

  it("lists binders and registered decks from active membership only", async () => {
    const { read } = await fixture();
    const overview = getRegisteredDeckLocationOverview(read);
    expect(overview).toMatchObject({
      state: "available",
      ownedQuantity: 4,
      binderQuantity: 1,
      registeredQuantity: 3,
    });
    if (overview.state !== "available") throw new Error("overview unavailable");
    expect(overview.locations).toEqual([
      {
        kind: "binder",
        id: ids.binder,
        displayName: "Binder",
        quantity: 1,
        activeSnapshotId: ids.binderSnapshot,
      },
      {
        kind: "registered-deck",
        id: ids.deck,
        displayName: "Facet read deck",
        quantity: 3,
        builtVersionId: ids.version,
        currentVersionId: ids.version,
      },
    ]);
    expect(overview.sourceHeads).toEqual([{ collectionId: ids.binder, activeSnapshotId: ids.binderSnapshot }]);
  });

  it("reads binder and deck location cards without history or detached identities", async () => {
    const { read } = await fixture();
    const binder = getRegisteredDeckLocationCards(read, "binder", ids.binder, {
      offset: 0,
      limit: 60,
      query: "",
    });
    expect(binder).toMatchObject({
      state: "available",
      kind: "binder",
      locationId: ids.binder,
      totalLots: 1,
      locationQuantity: 1,
      registration: null,
    });
    if (binder.state !== "available") throw new Error("binder unavailable");
    expect(binder.items.map((item) => [item.lotId, item.locationQuantity, item.assignments])).toEqual([
      [ids.binderLot, 1, []],
    ]);
    const deck = getRegisteredDeckLocationCards(read, "registered-deck", ids.deck, {
      offset: 0,
      limit: 60,
      query: "",
    });
    expect(deck).toMatchObject({
      state: "available",
      kind: "registered-deck",
      locationId: ids.deck,
      totalLots: 2,
      locationQuantity: 3,
      registration: { builtVersionId: ids.version, currentVersionId: ids.version },
    });
    if (deck.state !== "available") throw new Error("deck unavailable");
    expect(deck.sourceHeads).toEqual([{ collectionId: ids.deck, activeSnapshotId: deck.items[0]!.originSnapshotId }]);
    expect(deck.items.every((item) => item.originCollectionId === ids.deck)).toBe(true);
    expect(deck.items.every((item) => item.originSnapshotId === deck.sourceHeads[0]!.activeSnapshotId)).toBe(true);
    const internalCollectionId = read.sqlite
      .prepare("SELECT collection_id FROM registered_decks WHERE deck_id = ?")
      .pluck()
      .get(ids.deck) as string;
    expect(JSON.stringify(deck)).not.toContain(internalCollectionId);
    expect(deck.items.reduce((sum, item) => sum + item.assignments.reduce((part, a) => part + a.quantity, 0), 0)).toBe(
      3,
    );
    expect(deck.items.some((item) => item.surplusQuantity !== undefined)).toBe(false);
    expect(
      getRegisteredDeckLocationCards(read, "registered-deck", randomUUID(), { offset: 0, limit: 60, query: "" }),
    ).toEqual({ state: "not-found" });
    expect(
      getRegisteredDeckLocationCards(read, "registered-deck", ids.deck, {
        offset: 0,
        limit: 60,
        query: "",
        expectedSourceHeadsSha256: "0".repeat(64),
      }),
    ).toEqual({ state: "stale" });
  });

  it("compares own copies and binders with exact printing constraints", async () => {
    const { read } = await fixture();
    const exact = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards] },
    );
    expect(exact.state).toBe("compared");
    if (exact.state !== "compared") throw new Error("comparison unavailable");
    expect(exact.options.collectionIds).toEqual([ids.binder, ids.deck].sort());
    const row = (entryId: string) => exact.rows.find((item) => item.entryId === entryId)!;
    expect(row(ids.entryFull).matchedQuantity).toBe(2);
    expect(row(ids.entryFull).missingQuantity).toBe(1);
    expect(
      row(ids.entryFull).candidates.some(
        (candidate) => candidate.lot.lotId === ids.binderLot && candidate.reasons.includes("different-printing"),
      ),
    ).toBe(true);
    expect(row(ids.entryPartial).matchedQuantity).toBe(1);
    expect(row(ids.entryPartial).missingQuantity).toBe(1);
    expect(row(ids.entryMissing).matchedQuantity).toBe(0);
    expect(row(ids.entryMissing).missingQuantity).toBe(1);
    expect(exact.matchedQuantity).toBe(3);
    expect(exact.missingQuantity).toBe(3);
    expect(exact.sourceHeads).toEqual(
      expect.arrayContaining([
        { collectionId: ids.binder, activeSnapshotId: ids.binderSnapshot },
        { collectionId: ids.deck, activeSnapshotId: expect.any(String) },
      ]),
    );
    const detail = getRegisteredDeckLocationCards(read, "registered-deck", ids.deck, {
      offset: 0,
      limit: 60,
      query: "",
    });
    if (detail.state !== "available") throw new Error("detail unavailable");
    expect(detail.locationQuantity).toBe(exact.matchedQuantity);
    expect(
      detail.items.reduce((sum, item) => sum + item.assignments.reduce((part, a) => part + a.quantity, 0), 0),
    ).toBe(exact.matchedQuantity);
    expect(detail.sourceHeads[0]!.collectionId).toBe(ids.deck);
    expect(exact.sourceHeads?.find((head) => head.collectionId === ids.deck)).toBeDefined();

    const relaxed = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards], useSpecifiedVersions: false },
    );
    if (relaxed.state !== "compared") throw new Error("relaxed comparison unavailable");
    expect(relaxed.matchedQuantity).toBe(4);
    expect(relaxed.rows.find((item) => item.entryId === ids.entryFull)!.matchedQuantity).toBe(3);
  });

  it("keeps a zero-owned registered deck and an empty binder readable", async () => {
    const zero = await fixture({ ownLots: "none" });
    const overview = getRegisteredDeckLocationOverview(zero.read);
    expect(overview).toMatchObject({
      state: "available",
      ownedQuantity: 1,
      binderQuantity: 1,
      registeredQuantity: 0,
      locations: expect.arrayContaining([
        expect.objectContaining({ kind: "registered-deck", id: ids.deck, quantity: 0 }),
        expect.objectContaining({ kind: "binder", id: ids.binder, quantity: 1 }),
      ]),
    });
    expect(overview).not.toHaveProperty("deckOwnedQuantity");
    const deck = getRegisteredDeckLocationCards(zero.read, "registered-deck", ids.deck, {
      offset: 0,
      limit: 60,
      query: "",
    });
    expect(deck).toMatchObject({ state: "available", totalLots: 0, locationQuantity: 0, items: [] });
    const build = getStoredDeckBuildability(
      zero.read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards] },
    );
    expect(build).toMatchObject({ state: "compared", matchedQuantity: 0, missingQuantity: 6 });
    if (build.state !== "compared") throw new Error("comparison unavailable");
    expect(build.options.collectionIds).toContain(ids.deck);

    const empty = await fixture({ binderLots: false });
    const emptyOverview = getRegisteredDeckLocationOverview(empty.read);
    expect(emptyOverview).toMatchObject({
      state: "available",
      ownedQuantity: 3,
      binderQuantity: 0,
      registeredQuantity: 3,
      locations: expect.arrayContaining([expect.objectContaining({ kind: "binder", id: ids.binder, quantity: 0 })]),
    });
    const binder = getRegisteredDeckLocationCards(empty.read, "binder", ids.binder, {
      offset: 0,
      limit: 60,
      query: "",
    });
    expect(binder).toMatchObject({ state: "available", totalLots: 0, locationQuantity: 0, items: [] });
    if (binder.state !== "available") throw new Error("empty binder unavailable");
    expect(binder.sourceHeads).toEqual([{ collectionId: ids.binder, activeSnapshotId: ids.binderSnapshot }]);
  });

  it("reads a headless empty registered-deck identity as zero, not as a repair", async () => {
    const headless = await fixture({ ownLots: "none", headlessOwnCollection: true });
    expect(getRegisteredDeckLocationOverview(headless.read)).toMatchObject({
      state: "available",
      ownedQuantity: 1,
      registeredQuantity: 0,
      locations: expect.arrayContaining([
        expect.objectContaining({ kind: "registered-deck", id: ids.deck, quantity: 0 }),
      ]),
    });
    const detail = getRegisteredDeckLocationCards(headless.read, "registered-deck", ids.deck, {
      offset: 0,
      limit: 60,
      query: "",
    });
    expect(detail).toMatchObject({ state: "available", totalLots: 0, locationQuantity: 0, items: [] });
    if (detail.state !== "available") throw new Error("detail unavailable");
    expect(detail.sourceHeads).toEqual([{ collectionId: ids.deck, activeSnapshotId: null }]);
    const build = getStoredDeckBuildability(
      headless.read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards] },
    );
    expect(build).toMatchObject({ state: "compared", matchedQuantity: 0, missingQuantity: 6 });
  });

  it("refuses a registration whose current deck head is absent", async () => {
    const headless = await fixture({ headlessDeck: true });
    expect(() => getRegisteredDeckLocationOverview(headless.read)).toThrow(RegisteredDeckLocationIntegrityError);
    expect(() =>
      getRegisteredDeckLocationCards(headless.read, "registered-deck", ids.deck, {
        offset: 0,
        limit: 60,
        query: "",
      }),
    ).toThrow(RegisteredDeckLocationIntegrityError);
    expect(() =>
      getStoredDeckBuildability(headless.read, deckIdSchema.parse(ids.deck), deckVersionIdSchema.parse(ids.version), {
        ...options,
        boards: [...options.boards],
      }),
    ).toThrow(RegisteredDeckLocationIntegrityError);
  });

  it("groups only strict exact-printing/finish coverage and keeps alternate own copies as surplus", async () => {
    const { read } = await fixture({ ownLots: "surplus" });
    const detail = getRegisteredDeckLocationCards(read, "registered-deck", ids.deck, {
      offset: 0,
      limit: 60,
      query: "",
    });
    if (detail.state !== "available") throw new Error("detail unavailable");
    expect(detail).toMatchObject({ totalLots: 5, locationQuantity: 7 });
    const item = (lotId: string) => detail.items.find((row) => row.lotId === lotId)!;
    expect(item(ids.deckLotFull).assignments.reduce((sum, part) => sum + part.quantity, 0)).toBe(2);
    expect(item(ids.deckLotPartial).assignments.reduce((sum, part) => sum + part.quantity, 0)).toBe(1);
    expect(item(ids.deckLotAlternate)).toMatchObject({ assignments: [], surplusQuantity: 2 });
    expect(item(ids.deckLotFoil)).toMatchObject({ assignments: [], surplusQuantity: 1 });
    expect(item(ids.deckLotUnknownFinish)).toMatchObject({ assignments: [], surplusQuantity: 1 });
    expect(detail.items.reduce((sum, row) => sum + row.assignments.reduce((part, a) => part + a.quantity, 0), 0)).toBe(
      3,
    );
    expect(detail.items.reduce((sum, row) => sum + (row.surplusQuantity ?? 0), 0)).toBe(4);

    const build = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards] },
    );
    if (build.state !== "compared") throw new Error("comparison unavailable");
    expect(build.matchedQuantity).toBe(3);
    expect(build.unknownQuantity).toBe(1);
    expect(build.missingQuantity).toBeNull();
    const full = build.rows.find((row) => row.entryId === ids.entryFull)!;
    expect(full.matchedQuantity).toBe(2);
    expect(full.state).toBe("unknown");
    expect(full.candidates.find((candidate) => candidate.lot.lotId === ids.deckLotFoil)?.reasons).toContain(
      "different-finish",
    );
    expect(full.candidates.find((candidate) => candidate.lot.lotId === ids.deckLotUnknownFinish)?.reasons).toContain(
      "finish-unknown",
    );
  });

  it("honors an explicit language filter without inventing coverage", async () => {
    const { read } = await fixture({ ownLots: "language" });
    const unfiltered = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards] },
    );
    if (unfiltered.state !== "compared") throw new Error("comparison unavailable");
    expect(unfiltered.matchedQuantity).toBe(4);
    expect(unfiltered.missingQuantity).toBe(2);
    expect(
      unfiltered.rows
        .find((row) => row.entryId === ids.entryFull)!
        .candidates.find((candidate) => candidate.lot.lotId === ids.deckLotJapanese)?.matchedQuantity,
    ).toBe(1);

    const filtered = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards], languages: ["en"] },
    );
    if (filtered.state !== "compared") throw new Error("filtered comparison unavailable");
    expect(filtered.matchedQuantity).toBe(3);
    expect(filtered.missingQuantity).toBe(3);
    const full = filtered.rows.find((row) => row.entryId === ids.entryFull)!;
    expect(full.matchedQuantity).toBe(2);
    expect(full.candidates.find((candidate) => candidate.lot.lotId === ids.deckLotJapanese)?.reasons).toContain(
      "different-language",
    );
  });

  it("holds one WAL snapshot for the complete overview while another connection changes a lot", async () => {
    const { read, userPath } = await fixture();
    const writer = openDatabase(userPath);
    try {
      read.sqlite.exec("BEGIN DEFERRED");
      read.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get();
      writer.sqlite.prepare("UPDATE inventory_lots SET quantity = 5 WHERE id = ?").run(ids.binderLot);
      const held = getRegisteredDeckLocationOverview(read);
      expect(held).toMatchObject({ state: "available", ownedQuantity: 4, binderQuantity: 1 });
      read.sqlite.exec("COMMIT");
    } finally {
      if (read.sqlite.inTransaction) read.sqlite.exec("ROLLBACK");
      writer.close();
    }
    expect(getRegisteredDeckLocationOverview(read)).toMatchObject({ ownedQuantity: 8, binderQuantity: 5 });
  });

  it("reports a valid over-limit location as too large, not as an integrity repair", async () => {
    const { read, userPath } = await fixture({ register: false, binderLotCount: 20_001 });
    expect(getRegisteredDeckLocationOverview(read)).toMatchObject({
      state: "available",
      ownedQuantity: 20_001,
      binderQuantity: 20_001,
    });
    expect(getRegisteredDeckLocationCards(read, "binder", ids.binder, { offset: 0, limit: 60, query: "" })).toEqual({
      state: "unavailable",
      reason: "inventory-too-large",
    });
    expect(
      getStoredDeckBuildability(read, deckIdSchema.parse(ids.deck), deckVersionIdSchema.parse(ids.version), {
        ...options,
        boards: [...options.boards],
        collectionIds: [ids.binder],
      }),
    ).toEqual({
      state: "unavailable",
      reason: "comparison-too-large",
      deckId: ids.deck,
      versionId: ids.version,
    });

    const writer = openDatabase(userPath);
    try {
      const lotId = writer.sqlite
        .prepare("SELECT inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ? LIMIT 1")
        .pluck()
        .get(ids.binderSnapshot) as string;
      writer.sqlite
        .prepare("DELETE FROM collection_snapshot_lots WHERE snapshot_id = ? AND inventory_lot_id = ?")
        .run(ids.binderSnapshot, lotId);
    } finally {
      writer.close();
    }
    const capped = getRegisteredDeckLocationCards(read, "binder", ids.binder, { offset: 0, limit: 60, query: "" });
    expect(capped).toMatchObject({ state: "available", totalLots: 20_000, locationQuantity: 20_000 });
    const cappedBuild = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards], collectionIds: [ids.binder] },
    );
    expect(cappedBuild.state).toBe("compared");
  });

  it("refuses duplicate active membership and keeps an empty facet readable", async () => {
    const duplicate = await fixture({ duplicate: true });
    expect(() => getRegisteredDeckLocationOverview(duplicate.read)).toThrow(CollectionConservationError);
    expect(() =>
      getRegisteredDeckLocationCards(duplicate.read, "binder", ids.binder, { offset: 0, limit: 60, query: "" }),
    ).toThrow(CollectionConservationError);
    expect(() =>
      getStoredDeckBuildability(duplicate.read, deckIdSchema.parse(ids.deck), deckVersionIdSchema.parse(ids.version), {
        ...options,
        boards: [...options.boards],
      }),
    ).toThrow(CollectionConservationError);
    const empty = await fixture({ empty: true });
    expect(getRegisteredDeckLocationOverview(empty.read)).toEqual({
      state: "available",
      sourceHeads: [],
      ownedQuantity: 0,
      binderQuantity: 0,
      registeredQuantity: 0,
      locations: [],
    });
    expect(() =>
      getRegisteredDeckLocationCards(empty.read, "binder", randomUUID(), { offset: 0, limit: 60, query: "" }),
    ).not.toThrow();
  });

  it("refuses a collection that is not a public binder or a registration", async () => {
    const { read } = await fixture();
    const build = getStoredDeckBuildability(
      read,
      deckIdSchema.parse(ids.deck),
      deckVersionIdSchema.parse(ids.version),
      { ...options, boards: [...options.boards], collectionIds: [randomUUID()] },
    );
    expect(build).toEqual({ state: "not-found", reason: "collection" });
    expect(() => getRegisteredDeckLocationOverview(read)).not.toThrow(RegisteredDeckLocationIntegrityError);
  });
});
