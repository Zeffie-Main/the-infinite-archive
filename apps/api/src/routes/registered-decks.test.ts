import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendDeckVersion,
  type CatalogReadLease,
  createDeck,
  createEmptyNamedCollection,
  type DatabaseConnection,
  getRegisteredDeck,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  migrateDatabase,
  moveCollectionLots,
  openDatabase,
  readDeckOwnedCopies,
  registerDeck,
  requireCatalogReview,
} from "@mtg-tool/data";
import {
  compareDeckBuildability,
  type DeckDocument,
  collectionPrintingCountsSchema,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it, vi } from "vitest";
import { installWishlistSchema } from "../../../../packages/data/src/wishlist-schema.js";
import { buildApp } from "../app.js";
import type { ComparisonRunner } from "../comparison-runner.js";
import { registerCollectionRoutes } from "./collection.js";
import type { DecksDeps } from "./decks.js";
import { registerDecksRoutes } from "./decks.js";

const comparisonRunner = {
  busy: false,
  async run(input: unknown) {
    return compareDeckBuildability(input);
  },
  cancel() {},
} as unknown as ComparisonRunner;

const ts = "2026-11-01T12:00:00.000Z";
const ids = {
  deck: "10000000-0000-4000-8000-000000000001",
  version: "20000000-0000-4000-8000-000000000001",
  version2: "20000000-0000-4000-8000-000000000003",
  entry: "30000000-0000-4000-8000-000000000001",
  entryMissing: "30000000-0000-4000-8000-000000000003",
  deckB: "10000000-0000-4000-8000-000000000002",
  versionB: "20000000-0000-4000-8000-000000000002",
  entryB: "30000000-0000-4000-8000-000000000002",
  binder: "70000000-0000-4000-8000-000000000001",
  binderB: "70000000-0000-4000-8000-000000000002",
  lot: "90000000-0000-4000-8000-000000000001",
  lotB: "90000000-0000-4000-8000-000000000002",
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

function document(deckId: string, versionId: string, entryId: string, quantity: number, revision = 1): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: ts,
    version: {
      versionId,
      revision,
      previousVersionId: revision === 1 ? null : ids.version,
      createdAt: ts,
      title: "Fixture deck",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        {
          entryId,
          board: "mainboard",
          quantity,
          name: "Fixture Card",
          identity: { state: "known", oracleId: ids.oracle },
          printing: { state: "printing", printingId: ids.printing, finish: { state: "exact", value: "nonfoil" } },
        },
      ],
    },
  });
}

const apps: FastifyInstance[] = [];
const guardedConnections: DatabaseConnection[] = [];
const guardedDirectories: string[] = [];
afterEach(async () => {
  while (apps.length) await apps.pop()!.close();
  while (guardedConnections.length) guardedConnections.pop()!.close();
  while (guardedDirectories.length) {
    await rm(guardedDirectories.pop()!, { recursive: true, force: true });
  }
});

/** Authored new-format store: no allocation tables, only the registered-deck facet. */
async function fixture(options: {
  facet: boolean;
  register?: boolean;
  registerCopies?: number;
  partialGuard?: "writer" | "review";
}) {
  const connection = openDatabase(":memory:");
  apps.push(
    await (async () => {
      migrateDatabase(connection);
      connection.sqlite.pragma("recursive_triggers=ON");
      connection.sqlite.transaction(() => {
        connection.sqlite.exec(`
          CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
          INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        `);
        installNamedCollectionSchema(connection.sqlite);
        if (options.facet) {
          installRegisteredDeckSchema(connection.sqlite);
          connection.sqlite.exec(`
            DROP TABLE wishlist_items;
            DROP TABLE wishlists;
            CREATE TABLE catalog_oracle_identities(oracle_id TEXT PRIMARY KEY NOT NULL);
            INSERT INTO catalog_oracle_identities SELECT oracle_id FROM oracle_cards;
            CREATE TABLE catalog_finish_identities(printing_id TEXT NOT NULL, finish TEXT NOT NULL,
              PRIMARY KEY(printing_id, finish));
            INSERT INTO catalog_finish_identities SELECT printing_id, finish FROM printing_finishes;
          `);
          installWishlistSchema(connection.sqlite);
          connection.sqlite.exec(`
            INSERT INTO wishlists(id,name,name_key,revision,created_at)
            VALUES('00000000-0000-4000-8000-000000000001','Wishlist','wishlist',0,'${ts}')
          `);
        }
        connection.sqlite.exec(`
          CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT,
            oracle_id_state TEXT NOT NULL, oracle_id_reason TEXT, UNIQUE(printing_id, oracle_id));
        `);
      })();
      connection.sqlite.exec(`
        INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
        VALUES ('fixture-snapshot', 'fixture', 'all-cards', '2026-11-01T12:00:00.000Z', 'known',
          NULL, '2026-11-01T12:00:01.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES ('${ids.oracle}', 'Fixture Card', 'normal', '[]', 1, 'fixture-snapshot');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
          set_name, collector_number, language, released_at, released_at_state, released_at_reason, rarity,
          rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id)
          VALUES ('${ids.printing}', '${ids.oracle}', 'known', NULL, 'Fixture Card', 'tst', 'Test Set', '1',
            'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, 'fixture-snapshot');
        INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ids.printing}', 'nonfoil');
        INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at)
          VALUES ('fixture-batch', 'fixture', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${ts}');
      `);
      createDeck(connection, document(ids.deck, ids.version, ids.entry, 2));
      createDeck(connection, document(ids.deckB, ids.versionB, ids.entryB, 2));
      for (const [collectionId, name, lotId, quantity] of [
        [ids.binder, "Binder A", ids.lot, 2],
        [ids.binderB, "Binder B", ids.lotB, 2],
      ] as const) {
        const snapshotId = randomUUID();
        connection.sqlite.transaction(() =>
          createEmptyNamedCollection(connection.sqlite, {
            collectionId,
            sourceNamespace: `collection-${collectionId}`,
            snapshotId,
            displayName: name,
            createdAt: ts,
          }),
        )();
        connection.sqlite
          .prepare(`
            INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
              source_kind, source_namespace, created_at)
            VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', ?, 'manual', ?, ?)
          `)
          .run(lotId, ids.oracle, ids.printing, quantity, `collection-${collectionId}`, ts);
        connection.sqlite
          .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
          .run(snapshotId, lotId);
      }
      if (options.register) {
        const quantity = options.registerCopies ?? 2;
        registerDeck(connection, {
          deckId: ids.deck,
          builtVersionId: ids.version,
          registeredAt: ts,
          ...(quantity > 0 ? { selections: [{ collectionId: ids.binder, lots: [{ lotId: ids.lot, quantity }] }] } : {}),
        });
      }
      const app = Fastify({ logger: false });
      registerDecksRoutes(app, {
        catalog: connection,
        catalogForRequest: () => connection,
        comparisonRunner,
        now: () => new Date(ts),
        applyCatalogUserWrite:
          options.partialGuard === "writer"
            ? async () => {
                throw new Error("Writer must not run");
              }
            : undefined,
        catalogReviewForRequest: options.partialGuard === "review" ? () => catalogBinding() : undefined,
      } as unknown as DecksDeps);
      await app.ready();
      return app;
    })(),
  );
  return { app: apps[apps.length - 1]!, connection };
}

const unknownFact = { state: "unknown", reason: "not-provided" } as const;
it("reuses facts statements across entries without changing their results", async () => {
  const fx = await fixture({ facet: true });
  const secondEntry = randomUUID();
  fx.connection.sqlite
    .prepare(`INSERT INTO deck_entries (
      version_id, entry_id, board, quantity, name, identity_state, oracle_id, unresolved_id, unknown_reason,
      unknown_detail, printing_state, printing_id, finish_state, finish, category
    )
    SELECT version_id, ?, board, quantity, name, identity_state, oracle_id, unresolved_id, unknown_reason,
      unknown_detail, printing_state, printing_id, finish_state, finish, category
    FROM deck_entries WHERE version_id = ? AND entry_id = ?`)
    .run(secondEntry, ids.version, ids.entry);
  const prepare = vi.spyOn(fx.connection.sqlite, "prepare");
  try {
    const response = await fx.app.inject({ url: `/api/decks/${ids.deck}/versions/${ids.version}/facts` });
    expect(response.statusCode, response.body).toBe(200);
    const facts = response.json().facts;
    expect(facts).toHaveLength(2);
    expect(new Set(facts.map((fact: { entryId: string }) => fact.entryId))).toEqual(new Set([ids.entry, secondEntry]));
    expect({ ...facts[0], entryId: facts[1].entryId }).toEqual(facts[1]);
    const statements = prepare.mock.calls.map(([sql]) => sql);
    expect(statements.filter((sql) => sql.includes("WITH selected_faces AS MATERIALIZED"))).toHaveLength(1);
    const artStatements = statements.filter(
      (sql) =>
        sql.includes("WITH selected_printings AS MATERIALIZED") && sql.includes("selected_images AS MATERIALIZED"),
    );
    // Art is one batched read per kind for the whole deck (#810): both entries are exact, so exactly one statement.
    expect(artStatements).toHaveLength(1);
    expect(artStatements[0]).toContain("p.printing_id IN (SELECT value FROM json_each(?))");
  } finally {
    prepare.mockRestore();
  }
});
function faceFacts() {
  return {
    faceIndex: 0,
    name: "Fixture Card",
    manaCost: unknownFact,
    typeLine: { state: "known", value: "Creature — Test" },
    oracleText: unknownFact,
    colors: unknownFact,
    power: unknownFact,
    toughness: unknownFact,
    loyalty: unknownFact,
    defense: unknownFact,
  };
}

interface GuardedFixture {
  app: FastifyInstance;
  user: DatabaseConnection;
  catalog: DatabaseConnection;
  binding: ReturnType<typeof catalogBinding>;
  writes: () => number;
  setBinding(next: ReturnType<typeof catalogBinding>): void;
  setRace(race?: (user: DatabaseConnection) => void): void;
}

function catalogBinding() {
  return {
    version: 1 as const,
    storeId: randomUUID(),
    generationId: randomUUID(),
    dependencySetId: "c".repeat(64),
    activationSequence: "1",
    referenceEpoch: "2",
    gateRevision: "0",
    sourceSnapshotId: randomUUID(),
  };
}

/** The production branch: verified readonly lease plus one IMMEDIATE writer transaction. */
async function guardedFixture(): Promise<GuardedFixture> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-registered-guard-"));
  guardedDirectories.push(directory);
  const user = openDatabase(join(directory, "store.sqlite"));
  guardedConnections.push(user);
  migrateDatabase(user);
  user.sqlite.pragma("recursive_triggers=ON");
  user.sqlite.transaction(() => {
    user.sqlite.exec(`
      CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
      INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
    `);
    installNamedCollectionSchema(user.sqlite);
    installRegisteredDeckSchema(user.sqlite);
    user.sqlite.exec(`
      CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY NOT NULL, oracle_id TEXT,
        oracle_id_state TEXT NOT NULL, oracle_id_reason TEXT, UNIQUE(printing_id, oracle_id));
    `);
  })();
  user.sqlite.exec(`
    INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
    VALUES ('fixture-snapshot', 'fixture', 'all-cards', '2026-11-01T12:00:00.000Z', 'known',
      NULL, '2026-11-01T12:00:01.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active');
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${ids.oracle}', 'Fixture Card', 'normal', '[]', 1, 'fixture-snapshot');
    INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      set_name, collector_number, language, released_at, released_at_state, released_at_reason, rarity,
      rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${ids.printing}', '${ids.oracle}', 'known', NULL, 'Fixture Card', 'tst', 'Test Set', '1',
        'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, 'fixture-snapshot');
    INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ids.printing}', 'nonfoil');
    INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at)
      VALUES ('fixture-batch', 'fixture', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${ts}');
  `);
  user.sqlite
    .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, 0, 'Fixture Card', ?)")
    .run(ids.oracle, JSON.stringify(faceFacts()));
  createDeck(user, document(ids.deck, ids.version, ids.entry, 2));
  createDeck(user, document(ids.deckB, ids.versionB, ids.entryB, 2));
  for (const [collectionId, name, lotId, quantity] of [
    [ids.binder, "Binder A", ids.lot, 2],
    [ids.binderB, "Binder B", ids.lotB, 0],
  ] as const) {
    const snapshotId = randomUUID();
    user.sqlite.transaction(() =>
      createEmptyNamedCollection(user.sqlite, {
        collectionId,
        sourceNamespace: `collection-${collectionId}`,
        snapshotId,
        displayName: name,
        createdAt: ts,
      }),
    )();
    if (quantity === 0) continue;
    user.sqlite
      .prepare(`
        INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, created_at)
        VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', ?, 'manual', ?, ?)
      `)
      .run(lotId, ids.oracle, ids.printing, quantity, `collection-${collectionId}`, ts);
    user.sqlite
      .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
      .run(snapshotId, lotId);
  }

  const catalog = openDatabase(join(directory, "store.sqlite"), { readonly: true, fileMustExist: true });
  guardedConnections.push(catalog);
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  let binding = catalogBinding();
  let race: ((connection: DatabaseConnection) => void) | undefined;
  let writes = 0;
  const app = Fastify({ logger: false });
  registerDecksRoutes(app, {
    catalog,
    catalogForRequest: () => catalog,
    catalogReviewForRequest: () => binding,
    applyCatalogUserWrite: async <T>(
      _request: unknown,
      review: unknown,
      plan: { apply(user: DatabaseConnection): T },
    ) => {
      writes += 1;
      requireCatalogReview(review, binding as unknown as CatalogReadLease);
      return user.sqlite
        .transaction(() => {
          race?.(user);
          return plan.apply(user);
        })
        .immediate() as T;
    },
    now: () => new Date(ts),
  } as unknown as DecksDeps);
  await app.ready();
  apps.push(app);
  return {
    app,
    user,
    catalog,
    get binding() {
      return binding;
    },
    writes: () => writes,
    setBinding: (next) => {
      binding = next;
    },
    setRace: (next) => {
      race = next;
    },
  } as GuardedFixture;
}

function storeDigest(connection: DatabaseConnection): string {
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
    tables.map((table) => [table, connection.sqlite.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()]),
  );
}

const headers = { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" };

function addBinderLot(fx: GuardedFixture, collectionId: string, lotId: string, quantity: number): void {
  const snapshotId = fx.user.sqlite
    .prepare(`
      SELECT head.active_snapshot_id FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      WHERE collection.id = ?
    `)
    .pluck()
    .get(collectionId) as string;
  fx.user.sqlite
    .prepare(`
      INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
        source_kind, source_namespace, created_at)
      VALUES (?, ?, ?, 'nonfoil', 'near mint', 'en', ?, 'manual', ?, ?)
    `)
    .run(lotId, ids.oracle, ids.printing, quantity, `collection-${collectionId}`, ts);
  fx.user.sqlite
    .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
    .run(snapshotId, lotId);
}

function registrationRequest(
  mode: "build" | "update",
  versionId: string,
  collectionIds: string[],
  includeBasicLands = true,
) {
  return {
    mode,
    versionId,
    options: {
      collectionIds,
      boards: ["commander", "companion", "mainboard"],
      includeBasicLands,
      useSpecifiedVersions: true,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    },
  };
}

async function previewRegistration(fx: { app: FastifyInstance }, body: ReturnType<typeof registrationRequest>) {
  return fx.app.inject({
    method: "POST",
    url: `/api/decks/${ids.deck}/registered/preview`,
    headers: { host: "127.0.0.1:4310" },
    payload: body,
  });
}

async function applyRegistration(
  fx: { app: FastifyInstance },
  body: ReturnType<typeof registrationRequest>,
  fingerprint: string,
  expectedCatalogReview?: unknown,
) {
  return fx.app.inject({
    method: "POST",
    url: `/api/decks/${ids.deck}/registered/apply`,
    headers,
    payload: { ...body, fingerprint, ...(expectedCatalogReview ? { expectedCatalogReview } : {}) },
  });
}

describe("registered-deck routes", () => {
  it("says which binders and registered decks hold each printing of a card", async () => {
    const fx = await fixture({ facet: true, register: true, registerCopies: 1 });
    const app = Fastify({ logger: false });
    apps.push(app);
    registerCollectionRoutes(app, { catalog: fx.connection, now: () => new Date(ts) });
    const response = await app.inject({ url: `/api/collection/printing-counts?oracleId=${ids.oracle}` });
    const [count, ...rest] = collectionPrintingCountsSchema.parse(response.json()).counts;
    expect(rest).toEqual([]);
    expect(count).toMatchObject({ printingId: ids.printing, finish: "nonfoil", quantity: 4 });
    expect(count!.holders).toHaveLength(3);
    expect(count!.holders).toEqual(
      expect.arrayContaining([
        { kind: "binder", collectionId: ids.binder, displayName: "Binder A", quantity: 1 },
        { kind: "binder", collectionId: ids.binderB, displayName: "Binder B", quantity: 2 },
        { kind: "deck", deckId: ids.deck, displayName: expect.any(String), quantity: 1 },
      ]),
    );
  });

  it("serves the facet overview, location detail and comparison without a ledger", async () => {
    const fx = await fixture({ facet: true, register: true });
    const overview = await fx.app.inject({ url: "/api/physical/locations" });
    expect(overview.statusCode, overview.body).toBe(200);
    expect(overview.json()).toMatchObject({
      state: "available",
      ownedQuantity: 4,
      binderQuantity: 2,
      registeredQuantity: 2,
    });
    expect(overview.json().locations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "binder", id: ids.binderB, quantity: 2 }),
        expect.objectContaining({ kind: "registered-deck", id: ids.deck, quantity: 2 }),
      ]),
    );
    const cards = await fx.app.inject({
      url: `/api/physical/locations/registered-deck/${ids.deck}/cards?options=${encodeURIComponent(
        JSON.stringify({ offset: 0, limit: 60, query: "" }),
      )}`,
    });
    expect(cards.statusCode, cards.body).toBe(200);
    expect(cards.json()).toMatchObject({
      state: "available",
      kind: "registered-deck",
      locationQuantity: 2,
      registration: { builtVersionId: ids.version, currentVersionId: ids.version },
    });
    expect(cards.json().sourceHeads).toEqual([
      { collectionId: ids.deck, activeSnapshotId: cards.json().items[0].originSnapshotId },
    ]);
    expect(
      cards.json().items.every((item: { originCollectionId: string }) => item.originCollectionId === ids.deck),
    ).toBe(true);
    const internalCollectionId = fx.connection.sqlite
      .prepare("SELECT collection_id FROM registered_decks WHERE deck_id = ?")
      .pluck()
      .get(ids.deck) as string;
    expect(cards.body).not.toContain(internalCollectionId);
    const locationUrl = `/api/physical/locations/registered-deck/${ids.deck}/cards?options=`;
    const stale = await fx.app.inject({
      url:
        locationUrl +
        encodeURIComponent(
          JSON.stringify({ offset: 0, limit: 60, query: "", expectedSourceHeadsSha256: "0".repeat(64) }),
        ),
    });
    expect(stale.statusCode, stale.body).toBe(409);
    expect(stale.json()).toMatchObject({ code: "stale-locations" });
    const options = {
      collectionIds: [ids.binder],
      boards: ["commander", "companion", "mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: true,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    };
    const build = await fx.app.inject({
      url: `/api/decks/${ids.deck}/versions/${ids.version}/buildability?options=${encodeURIComponent(
        JSON.stringify(options),
      )}`,
    });
    expect(build.statusCode, build.body).toBe(200);
    expect(build.json()).toMatchObject({
      state: "compared",
      matchedQuantity: 2,
      missingQuantity: 0,
    });
    expect(build.json().options.collectionIds).toEqual([ids.binder, ids.deck].sort());
    expect(build.json().sourceHeads).toEqual(
      expect.arrayContaining([
        { collectionId: ids.binder, activeSnapshotId: expect.any(String) },
        { collectionId: ids.deck, activeSnapshotId: expect.any(String) },
      ]),
    );
    expect(
      (
        await fx.app.inject({
          url: `/api/physical/locations/registered-deck/${randomUUID()}/cards?options=${encodeURIComponent(
            JSON.stringify({ offset: 0, limit: 60, query: "" }),
          )}`,
        })
      ).statusCode,
    ).toBe(404);
  });

  it("returns an explicit repair conflict when active membership is duplicated", async () => {
    const fx = await fixture({ facet: true, register: true });
    const deckLot = readDeckOwnedCopies(fx.connection, ids.deck)[0]!;
    const binderHead = fx.connection.sqlite
      .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
      .pluck()
      .get(`collection-${ids.binder}`) as string;
    fx.connection.sqlite
      .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
      .run(binderHead, deckLot.lotId);
    const overview = await fx.app.inject({ url: "/api/physical/locations" });
    expect(overview.statusCode, overview.body).toBe(409);
    expect(overview.json()).toMatchObject({ code: "collection-conservation" });
    const options = {
      collectionIds: [ids.binder],
      boards: ["commander", "companion", "mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: true,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    };
    const build = await fx.app.inject({
      url: `/api/decks/${ids.deck}/versions/${ids.version}/buildability?options=${encodeURIComponent(
        JSON.stringify(options),
      )}`,
    });
    expect(build.statusCode, build.body).toBe(409);
    expect(build.json()).toMatchObject({ code: "collection-conservation" });
  });

  it("reports the unsupported facet and refuses the new write", async () => {
    const { app } = await fixture({ facet: false });
    const read = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.deck}/registered`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toEqual({ state: "unavailable" });
    const write = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "delete", confirm: true },
    });
    expect(write.statusCode).toBe(409);
    expect(write.json()).toMatchObject({ code: "registered-deck-schema-unsupported" });
  });

  it("answers a missing deck and an unregistered disassemble with typed 404s", async () => {
    const { app, connection } = await fixture({ facet: true });
    const missing = await app.inject({
      method: "GET",
      url: `/api/decks/${randomUUID()}/registered`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toEqual({ error: "Deck not found.", code: "deck-not-found" });

    const before = storeDigest(connection);
    const unregistered = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "delete", confirm: true, expectedCopyCount: 2 },
    });
    expect(unregistered.statusCode, unregistered.body).toBe(404);
    expect(unregistered.json()).toEqual({ error: "Deck is not registered.", code: "not-registered" });
    expect(storeDigest(connection)).toBe(before);
  });

  it("keeps a fully unowned entry in missing and creates no copy for it", async () => {
    const { app, connection } = await fixture({ facet: true });
    connection.sqlite.exec(`
      INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason, rarity,
        rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id)
      VALUES ('${ids.printing2}', '${ids.oracle}', 'known', NULL, 'Fixture Card', 'tst', 'Test Set', '2',
        'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, 'fixture-snapshot');
      INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ids.printing2}', 'nonfoil');
    `);
    const withMissing = document(ids.deck, ids.version2, ids.entry, 2, 2);
    withMissing.version.entries.push({
      entryId: ids.entryMissing,
      board: "sideboard",
      quantity: 1,
      name: "Fixture Card",
      identity: { state: "known", oracleId: ids.oracle },
      printing: { state: "printing", printingId: ids.printing2, finish: { state: "exact", value: "nonfoil" } },
    });
    appendDeckVersion(connection, withMissing, ids.version);

    const request = registrationRequest("build", ids.version2, [ids.binder]);
    request.options.boards.push("sideboard");
    const preview = await previewRegistration({ app }, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    expect(plan).toMatchObject({
      plannedQuantity: 2,
      missing: [{ entryId: ids.entryMissing, name: "Fixture Card", quantity: 1 }],
    });
    expect(plan.sources[0].lines).toEqual([expect.objectContaining({ entryId: ids.entry, quantity: 2 })]);
    const applied = await applyRegistration({ app }, request, plan.fingerprint);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(2);
    expect(
      connection.sqlite
        .prepare(
          "SELECT count(*) FROM inventory_lots lot JOIN named_collections collection ON collection.source_namespace = lot.source_namespace WHERE collection.id = ? AND lot.printing_id = ?",
        )
        .pluck()
        .get(getRegisteredDeck(connection, ids.deck)!.collectionId, ids.printing2),
    ).toBe(0);
  });

  it("applies the central loopback guard chain and no-store to the new routes", async () => {
    const guarded = await buildApp({ serveWeb: false, catalogDatabasePath: false });
    apps.push(guarded);
    const health = await guarded.inject({ method: "GET", url: "/api/health", headers: { host: "127.0.0.1:4310" } });
    const read = await guarded.inject({
      method: "GET",
      url: "/api/registered-decks",
      headers: { host: "127.0.0.1:4310" },
    });
    expect(read.headers["cache-control"]).toBe("no-store");
    expect(read.statusCode).toBe(503);
    expect(
      (
        await guarded.inject({
          method: "GET",
          url: "/api/registered-decks",
          headers: { host: "evil.example" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await guarded.inject({
          method: "POST",
          url: `/api/decks/${ids.deck}/registered/disassemble`,
          headers: { host: "127.0.0.1:4310", origin: "http://127.0.0.1:4311" },
          payload: { mode: "delete", confirm: true },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await guarded.inject({
          method: "POST",
          url: `/api/decks/${ids.deck}/registered/disassemble`,
          headers: {
            ...headers,
            "content-type": "text/plain",
            "x-mtg-tool-write-token": health.json().writeToken,
          },
          payload: "delete",
        })
      ).statusCode,
    ).toBe(415);
  });

  it("refuses deleting a registered deck with the plain text, then disassembles", async () => {
    const { app } = await fixture({ facet: true, register: true });
    const refusal = await app.inject({
      method: "DELETE",
      url: `/api/decks/${ids.deck}`,
      headers,
      payload: { expectedActiveVersionId: ids.version },
    });
    expect(refusal.statusCode, refusal.body).toBe(409);
    expect(refusal.json()).toEqual({
      error: "This deck is in your collection. You need to disassemble it first.",
      code: "active-registration",
    });

    const state = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.deck}/registered`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(state.json()).toEqual({
      state: "available",
      registration: expect.objectContaining({ deckId: ids.deck, copyCount: 2, builtVersionId: ids.version }),
    });

    const disassembled = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "delete", confirm: true, expectedCopyCount: 2 },
    });
    expect(disassembled.statusCode, disassembled.body).toBe(200);
    expect(disassembled.json()).toMatchObject({ state: "disassembled", releasedQuantity: 2, mode: "delete" });

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/decks/${ids.deck}`,
      headers,
      payload: { expectedActiveVersionId: ids.version },
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
  });

  it("moves every owned copy to a chosen binder", async () => {
    const { app } = await fixture({ facet: true, register: true });
    const moved = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "move", collectionId: ids.binderB, expectedCopyCount: 2 },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    expect(moved.json()).toMatchObject({
      state: "disassembled",
      releasedQuantity: 2,
      mode: "move",
      destinationCollectionId: ids.binderB,
    });
    const state = await app.inject({
      method: "GET",
      url: `/api/decks/${ids.deck}/registered`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(state.json()).toEqual({ state: "available", registration: null });
  });

  it("creates Unfiled in the same transaction when no binder is chosen", async () => {
    const { app, connection } = await fixture({ facet: true, register: true });
    const moved = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "move-new" },
    });
    expect(moved.statusCode, moved.body).toBe(200);
    const body = moved.json() as { destinationCollectionId: string };
    expect(
      connection.sqlite
        .prepare("SELECT display_name FROM named_collections WHERE id = ?")
        .pluck()
        .get(body.destinationCollectionId),
    ).toBe("Unfiled");
    expect(
      Number(
        connection.sqlite
          .prepare("SELECT quantity FROM inventory_lots WHERE source_namespace = ?")
          .pluck()
          .get(`collection-${body.destinationCollectionId}`),
      ),
    ).toBe(2);
  });

  it("builds a new deck from the owned copies and registers it", async () => {
    const { app } = await fixture({ facet: true, register: true });
    const built = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "new-deck", title: "Moved deck" },
    });
    expect(built.statusCode, built.body).toBe(200);
    const body = built.json() as { newDeckId: string; destinationCollectionId: string };
    expect(body).toMatchObject({ state: "disassembled", releasedQuantity: 2, mode: "new-deck" });
    const newState = await app.inject({
      method: "GET",
      url: `/api/decks/${body.newDeckId}/registered`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(newState.json()).toEqual({
      state: "available",
      registration: expect.objectContaining({ deckId: body.newDeckId, copyCount: 2 }),
    });
    const document = await app.inject({
      method: "GET",
      url: `/api/decks/${body.newDeckId}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(document.json().document.version.title).toBe("Moved deck");
  });

  it("moves, builds and deletes a registered deck with zero cards", async () => {
    const moved = await fixture({ facet: true, register: true, registerCopies: 0 });
    const move = await moved.app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "move", collectionId: ids.binderB, expectedCopyCount: 0 },
    });
    expect(move.statusCode, move.body).toBe(200);
    expect(move.json()).toMatchObject({ releasedQuantity: 0, mode: "move", destinationCollectionId: ids.binderB });
    expect(getRegisteredDeck(moved.connection, ids.deck)).toBeNull();

    const built = await fixture({ facet: true, register: true, registerCopies: 0 });
    const build = await built.app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "new-deck", title: "Empty child", expectedCopyCount: 0 },
    });
    expect(build.statusCode, build.body).toBe(200);
    const child = build.json() as { newDeckId: string };
    expect(build.json()).toMatchObject({ releasedQuantity: 0, mode: "new-deck" });
    const childState = await built.app.inject({
      method: "GET",
      url: `/api/decks/${child.newDeckId}/registered`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(childState.json()).toEqual({ state: "available", registration: expect.objectContaining({ copyCount: 0 }) });
    const childDocument = await built.app.inject({
      method: "GET",
      url: `/api/decks/${child.newDeckId}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(childDocument.json().document.version.entries).toEqual([]);

    const deleted = await fixture({ facet: true, register: true, registerCopies: 0 });
    const remove = await deleted.app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "delete", confirm: true, expectedCopyCount: 0 },
    });
    expect(remove.statusCode, remove.body).toBe(200);
    expect(remove.json()).toMatchObject({ releasedQuantity: 0, mode: "delete" });
    expect(getRegisteredDeck(deleted.connection, ids.deck)).toBeNull();

    const movedNew = await fixture({ facet: true, register: true, registerCopies: 0 });
    const moveNew = await movedNew.app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "move-new", expectedCopyCount: 0 },
    });
    expect(moveNew.statusCode, moveNew.body).toBe(200);
    expect(moveNew.json()).toMatchObject({ releasedQuantity: 0, mode: "move-new" });
    expect((moveNew.json() as { destinationCollectionId?: string }).destinationCollectionId).toBeUndefined();
    expect(
      movedNew.connection.sqlite
        .prepare("SELECT count(*) FROM named_collections WHERE display_name = 'Unfiled'")
        .pluck()
        .get(),
    ).toBe(0);
  });

  it("builds from owned copies only, leaving missing entries behind", async () => {
    const { app, connection } = await fixture({ facet: true, register: true, registerCopies: 1 });
    const built = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "new-deck", title: "Partly owned child", expectedCopyCount: 1 },
    });
    expect(built.statusCode, built.body).toBe(200);
    expect(built.json()).toMatchObject({ releasedQuantity: 1, mode: "new-deck" });
    const child = built.json() as { newDeckId: string };
    const document = await app.inject({
      method: "GET",
      url: `/api/decks/${child.newDeckId}`,
      headers: { host: "127.0.0.1:4310" },
    });
    expect(document.json().document.version.entries).toEqual([
      expect.objectContaining({ board: "mainboard", quantity: 1, name: "Fixture Card" }),
    ]);
    expect(getRegisteredDeck(connection, child.newDeckId)?.copyCount).toBe(1);
  });

  it("refuses a disassemble when the card count shown is stale", async () => {
    const { app, connection } = await fixture({ facet: true, register: true });
    const refused = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "delete", confirm: true, expectedCopyCount: 3 },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-copy-count" });
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(2);
  });

  it("previews and applies a new-store Build from binder copies", async () => {
    const { app, connection } = await fixture({ facet: true });
    const request = {
      mode: "build",
      versionId: ids.version,
      options: {
        collectionIds: [ids.binder],
        boards: ["commander", "companion", "mainboard"],
        includeBasicLands: true,
        useSpecifiedVersions: true,
        lookInOtherDecks: false,
        allowProxies: false,
        languages: null,
      },
    };
    const preview = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/preview`,
      headers: { host: "127.0.0.1:4310" },
      payload: request,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    expect(plan).toMatchObject({
      state: "planned",
      mode: "build",
      requiredQuantity: 2,
      plannedQuantity: 2,
      ownedQuantity: 0,
      registration: null,
      missing: [],
    });
    expect(plan.sources).toHaveLength(1);
    expect(plan.sources[0].lines).toEqual([
      expect.objectContaining({ entryId: ids.entry, lotId: ids.lot, quantity: 2, finish: "nonfoil" }),
    ]);

    const applied = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/apply`,
      headers,
      payload: { ...request, fingerprint: plan.fingerprint },
    });
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({
      state: "registered",
      mode: "build",
      registration: { deckId: ids.deck, copyCount: 2, builtVersionId: ids.version },
    });
    expect(getRegisteredDeck(connection, ids.deck)?.copyCount).toBe(2);
  });

  it("refuses a registration review whose binder changed", async () => {
    const { app, connection } = await fixture({ facet: true });
    const request = {
      mode: "build",
      versionId: ids.version,
      options: {
        collectionIds: [ids.binder, ids.binderB],
        boards: ["commander", "companion", "mainboard"],
        includeBasicLands: true,
        useSpecifiedVersions: true,
        lookInOtherDecks: false,
        allowProxies: false,
        languages: null,
      },
    };
    const preview = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/preview`,
      headers: { host: "127.0.0.1:4310" },
      payload: request,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    moveCollectionLots(connection, {
      sourceCollectionId: ids.binder,
      destinationCollectionId: ids.binderB,
      moves: [{ lotId: ids.lot, quantity: 1 }],
      changedAt: ts,
    });
    const refused = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/apply`,
      headers,
      payload: { ...request, fingerprint: plan.fingerprint },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-registration" });
    expect(getRegisteredDeck(connection, ids.deck)).toBeNull();
  });

  it("refuses the new registration routes without the facet", async () => {
    const { app } = await fixture({ facet: false });
    const preview = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/preview`,
      headers: { host: "127.0.0.1:4310" },
      payload: {
        mode: "build",
        versionId: ids.version,
        options: {
          collectionIds: [ids.binder],
          boards: ["commander", "companion", "mainboard"],
          includeBasicLands: true,
          useSpecifiedVersions: true,
          lookInOtherDecks: false,
          allowProxies: false,
          languages: null,
        },
      },
    });
    expect(preview.statusCode).toBe(409);
    expect(preview.json()).toMatchObject({ code: "registered-deck-schema-unsupported" });
  });

  it("refuses a historical version at preview", async () => {
    const { app, connection } = await fixture({ facet: true });
    appendDeckVersion(connection, document(ids.deck, ids.version2, ids.entry, 3, 2), ids.version);
    const preview = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/preview`,
      headers: { host: "127.0.0.1:4310" },
      payload: registrationRequest("build", ids.version, [ids.binder]),
    });
    expect(preview.statusCode, preview.body).toBe(409);
    expect(preview.json()).toMatchObject({ code: "stale-deck" });
  });

  it("refuses an apply after the deck head advances and writes nothing", async () => {
    const { app, connection } = await fixture({ facet: true });
    const request = registrationRequest("build", ids.version, [ids.binder]);
    const preview = await previewRegistration({ app }, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    appendDeckVersion(connection, document(ids.deck, ids.version2, ids.entry, 3, 2), ids.version);
    const applied = await applyRegistration({ app }, request, plan.fingerprint);
    expect(applied.statusCode, applied.body).toBe(409);
    expect(applied.json()).toMatchObject({ code: "stale-deck" });
    expect(getRegisteredDeck(connection, ids.deck)).toBeNull();
  });

  it.each(["writer", "review"] as const)(
    "refuses incomplete %s service wiring without a fallback write",
    async (partialGuard) => {
      const fx = await fixture({ facet: true, partialGuard });
      const request = registrationRequest("build", ids.version, [ids.binder]);
      const preview = await previewRegistration(fx, request);
      expect(preview.statusCode, preview.body).toBe(200);
      const before = storeDigest(fx.connection);
      const applied = await applyRegistration(fx, request, preview.json().fingerprint);
      expect(applied.statusCode, applied.body).toBe(503);
      expect(storeDigest(fx.connection)).toBe(before);
    },
  );

  it("applies guarded Build and Update through the prepared write transaction", async () => {
    const fx = await guardedFixture();
    const build = registrationRequest("build", ids.version, [ids.binder], false);
    const buildPreview = await previewRegistration(fx, build);
    expect(buildPreview.statusCode, buildPreview.body).toBe(200);
    const buildPlan = buildPreview.json();
    expect(buildPlan).toMatchObject({ plannedQuantity: 2, catalogReview: fx.binding });
    const built = await applyRegistration(fx, build, buildPlan.fingerprint, buildPlan.catalogReview);
    expect(built.statusCode, built.body).toBe(200);
    expect(built.json()).toMatchObject({
      state: "registered",
      registration: { deckId: ids.deck, copyCount: 2, builtVersionId: ids.version },
    });
    expect(fx.writes()).toBe(1);

    addBinderLot(fx, ids.binderB, ids.lotB, 1);
    appendDeckVersion(fx.user, document(ids.deck, ids.version2, ids.entry, 3, 2), ids.version);
    const update = registrationRequest("update", ids.version2, [ids.binder, ids.binderB]);
    const updatePreview = await previewRegistration(fx, update);
    expect(updatePreview.statusCode, updatePreview.body).toBe(200);
    const updatePlan = updatePreview.json();
    expect(updatePlan).toMatchObject({
      mode: "update",
      ownedQuantity: 2,
      plannedQuantity: 1,
      missing: [],
      catalogReview: fx.binding,
    });
    const updated = await applyRegistration(fx, update, updatePlan.fingerprint, updatePlan.catalogReview);
    expect(updated.statusCode, updated.body).toBe(200);
    expect(updated.json()).toMatchObject({
      state: "registered",
      registration: { deckId: ids.deck, copyCount: 3, builtVersionId: ids.version2 },
    });
    expect(fx.writes()).toBe(2);
    expect(getRegisteredDeck(fx.user, ids.deck)?.builtVersionId).toBe(ids.version2);
  });

  it("takes other-deck copies only with Look in other decks and keeps the source registered", async () => {
    const fx = await guardedFixture();
    addBinderLot(fx, ids.binderB, ids.lotB, 2);
    registerDeck(fx.user, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderB, lots: [{ lotId: ids.lotB, quantity: 2 }] }],
    });
    const sourceFacts = readDeckOwnedCopies(fx.user, ids.deckB).map((lot) => ({
      oracleId: lot.oracleId,
      printingId: lot.printingId,
      finish: lot.finish,
      language: lot.language,
      condition: lot.condition,
      quantity: lot.quantity,
    }));
    const offRequest = registrationRequest("build", ids.version, []);
    const offPreview = await previewRegistration(fx, offRequest);
    expect(offPreview.statusCode, offPreview.body).toBe(200);
    expect(offPreview.json()).toMatchObject({
      plannedQuantity: 0,
      missing: [{ entryId: ids.entry, quantity: 2 }],
      sources: [],
    });
    const offApplied = await applyRegistration(
      fx,
      offRequest,
      offPreview.json().fingerprint,
      offPreview.json().catalogReview,
    );
    expect(offApplied.statusCode, offApplied.body).toBe(200);
    expect(getRegisteredDeck(fx.user, ids.deck)?.copyCount).toBe(0);
    expect(getRegisteredDeck(fx.user, ids.deckB)?.copyCount).toBe(2);

    // A separate fixture: the ON review takes the source deck's copies.
    const take = await guardedFixture();
    addBinderLot(take, ids.binderB, ids.lotB, 2);
    registerDeck(take.user, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderB, lots: [{ lotId: ids.lotB, quantity: 2 }] }],
    });
    const onRequest = registrationRequest("build", ids.version, []);
    onRequest.options.lookInOtherDecks = true;
    const onPreview = await previewRegistration(take, onRequest);
    expect(onPreview.statusCode, onPreview.body).toBe(200);
    const plan = onPreview.json();
    expect(plan).toMatchObject({ plannedQuantity: 2, missing: [] });
    expect(plan.sources).toEqual([expect.objectContaining({ kind: "registered-deck", displayName: "Fixture deck" })]);
    const taken = await applyRegistration(take, onRequest, plan.fingerprint, plan.catalogReview);
    expect(taken.statusCode, taken.body).toBe(200);
    expect(getRegisteredDeck(take.user, ids.deck)?.copyCount).toBe(2);
    expect(getRegisteredDeck(take.user, ids.deckB)).toMatchObject({ copyCount: 0 });
    expect(
      readDeckOwnedCopies(take.user, ids.deck).map((lot) => ({
        oracleId: lot.oracleId,
        printingId: lot.printingId,
        finish: lot.finish,
        language: lot.language,
        condition: lot.condition,
        quantity: lot.quantity,
      })),
    ).toEqual(sourceFacts);
    // The merged location projection reads the new active heads.
    const overview = await take.app.inject({ url: "/api/physical/locations", headers: { host: "127.0.0.1:4310" } });
    expect(overview.statusCode, overview.body).toBe(200);
    expect(overview.json()).toMatchObject({
      state: "available",
      ownedQuantity: 4,
      binderQuantity: 2,
      registeredQuantity: 2,
    });
    expect(overview.json().locations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "registered-deck", id: ids.deck, quantity: 2 }),
        expect.objectContaining({ kind: "registered-deck", id: ids.deckB, quantity: 0 }),
      ]),
    );
  });

  it("binds the reviewed matching options into apply", async () => {
    const fx = await guardedFixture();
    addBinderLot(fx, ids.binderB, ids.lotB, 2);
    registerDeck(fx.user, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderB, lots: [{ lotId: ids.lotB, quantity: 2 }] }],
    });
    const request = registrationRequest("build", ids.version, []);
    request.options.lookInOtherDecks = true;
    const preview = await previewRegistration(fx, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    const before = storeDigest(fx.user);
    const off = registrationRequest("build", ids.version, []);
    const refused = await applyRegistration(fx, off, plan.fingerprint, plan.catalogReview);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-registration" });
    expect(fx.writes()).toBe(0);
    expect(storeDigest(fx.user)).toBe(before);
  });

  it("refuses a changed source-deck head inside the prepared apply with zero mutation", async () => {
    const fx = await guardedFixture();
    addBinderLot(fx, ids.binderB, ids.lotB, 2);
    const source = registerDeck(fx.user, {
      deckId: ids.deckB,
      builtVersionId: ids.versionB,
      registeredAt: ts,
      selections: [{ collectionId: ids.binderB, lots: [{ lotId: ids.lotB, quantity: 2 }] }],
    });
    const request = registrationRequest("build", ids.version, []);
    request.options.lookInOtherDecks = true;
    const preview = await previewRegistration(fx, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    const sourceLot = readDeckOwnedCopies(fx.user, ids.deckB)[0]!;
    const before = storeDigest(fx.user);
    const binder = "70000000-0000-4000-8000-000000000001";
    fx.setRace((user) =>
      moveCollectionLots(user, {
        sourceCollectionId: source.collectionId,
        destinationCollectionId: binder,
        moves: [{ lotId: sourceLot.lotId, quantity: 1 }],
        changedAt: ts,
        allowInternalSource: true,
      }),
    );
    const refused = await applyRegistration(fx, request, plan.fingerprint, plan.catalogReview);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-registration" });
    expect(fx.writes()).toBe(1);
    expect(storeDigest(fx.user)).toBe(before);
    expect(getRegisteredDeck(fx.user, ids.deck)).toBeNull();
    expect(getRegisteredDeck(fx.user, ids.deckB)?.copyCount).toBe(2);
  });

  it("disassembles through the prepared writer and rolls back a stale count", async () => {
    const fx = await guardedFixture();
    registerDeck(fx.user, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binder, lots: [{ lotId: ids.lot, quantity: 2 }] }],
    });
    const built = await fx.app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "new-deck", title: "Guarded child", expectedCopyCount: 2 },
    });
    expect(built.statusCode, built.body).toBe(200);
    expect(fx.writes()).toBe(1);
    const child = built.json() as { newDeckId: string };
    expect(getRegisteredDeck(fx.user, ids.deck)).toBeNull();
    expect(getRegisteredDeck(fx.user, child.newDeckId)?.copyCount).toBe(2);

    const stale = await guardedFixture();
    const registration = registerDeck(stale.user, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binder, lots: [{ lotId: ids.lot, quantity: 2 }] }],
    });
    const owned = readDeckOwnedCopies(stale.user, ids.deck)[0]!;
    const before = storeDigest(stale.user);
    stale.setRace((user) =>
      moveCollectionLots(user, {
        sourceCollectionId: registration.collectionId,
        destinationCollectionId: ids.binderB,
        moves: [{ lotId: owned.lotId, quantity: owned.quantity }],
        changedAt: ts,
        allowInternalSource: true,
      }),
    );
    const refused = await stale.app.inject({
      method: "POST",
      url: `/api/decks/${ids.deck}/registered/disassemble`,
      headers,
      payload: { mode: "new-deck", title: "Guarded child", expectedCopyCount: 2 },
    });
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-copy-count" });
    expect(stale.writes()).toBe(1);
    expect(storeDigest(stale.user)).toBe(before);
    expect(getRegisteredDeck(stale.user, ids.deck)).not.toBeNull();
  });

  it("refuses a stale binder head from inside the prepared apply with zero mutation", async () => {
    const fx = await guardedFixture();
    const request = registrationRequest("build", ids.version, [ids.binder, ids.binderB]);
    const preview = await previewRegistration(fx, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    const before = storeDigest(fx.user);
    fx.setRace((user) =>
      moveCollectionLots(user, {
        sourceCollectionId: ids.binder,
        destinationCollectionId: ids.binderB,
        moves: [{ lotId: ids.lot, quantity: 1 }],
        changedAt: ts,
      }),
    );
    const refused = await applyRegistration(fx, request, plan.fingerprint, plan.catalogReview);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-registration" });
    expect(fx.writes()).toBe(1);
    expect(storeDigest(fx.user)).toBe(before);
    expect(getRegisteredDeck(fx.user, ids.deck)).toBeNull();
  });

  it("refuses a stale own-collection head from inside the prepared apply with zero mutation", async () => {
    const fx = await guardedFixture();
    const registration = registerDeck(fx.user, {
      deckId: ids.deck,
      builtVersionId: ids.version,
      registeredAt: ts,
      selections: [{ collectionId: ids.binder, lots: [{ lotId: ids.lot, quantity: 1 }] }],
    });
    addBinderLot(fx, ids.binderB, ids.lotB, 1);
    appendDeckVersion(fx.user, document(ids.deck, ids.version2, ids.entry, 2, 2), ids.version);
    const request = registrationRequest("update", ids.version2, [ids.binder, ids.binderB]);
    const preview = await previewRegistration(fx, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    const owned = fx.user.sqlite
      .prepare(`
        SELECT lot.id, lot.quantity FROM named_collections collection
        JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
        JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
        JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
        WHERE collection.id = ?
      `)
      .get(registration.collectionId) as { id: string; quantity: number };
    const before = storeDigest(fx.user);
    fx.setRace((user) =>
      moveCollectionLots(user, {
        sourceCollectionId: registration.collectionId,
        destinationCollectionId: ids.binderB,
        moves: [{ lotId: owned.id, quantity: owned.quantity }],
        changedAt: ts,
        allowInternalSource: true,
      }),
    );
    const refused = await applyRegistration(fx, request, plan.fingerprint, plan.catalogReview);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(refused.json()).toMatchObject({ code: "stale-registration" });
    expect(storeDigest(fx.user)).toBe(before);
    expect(getRegisteredDeck(fx.user, ids.deck)?.builtVersionId).toBe(ids.version);
  });

  it("refuses a changed catalog review before preparing or writing", async () => {
    const fx = await guardedFixture();
    const request = registrationRequest("build", ids.version, [ids.binder]);
    const preview = await previewRegistration(fx, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    fx.setBinding({ ...fx.binding, generationId: randomUUID() });
    const before = storeDigest(fx.user);
    const refused = await applyRegistration(fx, request, plan.fingerprint, plan.catalogReview);
    expect(refused.statusCode, refused.body).toBe(409);
    expect(fx.writes()).toBe(0);
    expect(storeDigest(fx.user)).toBe(before);

    const missing = await applyRegistration(fx, request, plan.fingerprint);
    expect(missing.statusCode, missing.body).toBe(400);
    expect(fx.writes()).toBe(0);
    expect(storeDigest(fx.user)).toBe(before);
  });

  it("registers a deck with no owned copies through the guarded path and creates no lot", async () => {
    const fx = await guardedFixture();
    const request = registrationRequest("build", ids.version, []);
    const preview = await previewRegistration(fx, request);
    expect(preview.statusCode, preview.body).toBe(200);
    const plan = preview.json();
    expect(plan).toMatchObject({ requiredQuantity: 2, plannedQuantity: 0, sources: [] });
    expect(plan.missing).toEqual([{ entryId: ids.entry, name: "Fixture Card", quantity: 2 }]);
    const lotsBefore = fx.user.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get();
    const applied = await applyRegistration(fx, request, plan.fingerprint, plan.catalogReview);
    expect(applied.statusCode, applied.body).toBe(200);
    expect(applied.json()).toMatchObject({ registration: { deckId: ids.deck, copyCount: 0 } });
    expect(getRegisteredDeck(fx.user, ids.deck)?.copyCount).toBe(0);
    expect(fx.user.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get()).toBe(lotsBefore);
  });
});
