import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  appendDeckVersion,
  CatalogUserWriteError,
  type CatalogUserWritePlan,
  createDeck,
  type DatabaseConnection,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  listDecks,
  migrateDatabase,
  openDatabase,
  saveDeckPresentation,
} from "@mtg-tool/data";
import {
  canonicalizeDeckDocument,
  DECK_TITLE_MAX_LENGTH,
  type DeckDocument,
  type DeckPreferenceSnapshot,
  deckDocumentResponseSchema,
  deckDocumentSchema,
  deckListResponseSchema,
  deckPreferenceSnapshotSchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import fastify, { type FastifyInstance } from "fastify";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import type { ComparisonRunner } from "./comparison-runner.js";
import type { DecksDeps } from "./routes/decks.js";
import { registerDecksRoutes } from "./routes/decks.js";
import { STORAGE_FULL_RESPONSE } from "./routes/shared.js";

const host = "127.0.0.1:4310";
const origin = `http://${host}`;
const nowIso = "2026-12-02T12:00:00.000Z";
const ids = {
  source: "30000000-0000-4000-8000-000000000001",
  commanderOracle: "10000000-0000-4000-8000-000000000001",
  spellOracle: "10000000-0000-4000-8000-000000000002",
  commanderPrinting: "20000000-0000-4000-8000-000000000001",
  spellPrinting: "20000000-0000-4000-8000-000000000002",
  tokenPrinting: "20000000-0000-4000-8000-000000000003",
  otherTokenPrinting: "20000000-0000-4000-8000-000000000004",
  originalDeck: "40000000-0000-4000-8000-000000000001",
  originalVersion1: "50000000-0000-4000-8000-000000000001",
  originalVersion2: "50000000-0000-4000-8000-000000000002",
  presentationVersion: "50000000-0000-4000-8000-000000000003",
  entryCommander: "60000000-0000-4000-8000-000000000001",
  entrySpell: "60000000-0000-4000-8000-000000000002",
  entryFoil: "60000000-0000-4000-8000-000000000003",
  entryUnknown: "60000000-0000-4000-8000-000000000004",
  entryMaybeboard: "60000000-0000-4000-8000-000000000005",
  unresolved: "70000000-0000-4000-8000-000000000001",
  registeredCollection: "80000000-0000-4000-8000-000000000001",
} as const;
const unknown = { state: "unknown", reason: "not-provided" } as const;
const originalTitle = "Original Fixture Deck";
const originalArtwork = { printingId: ids.spellPrinting, faceIndex: 1 };

const comparisonRunner = {
  busy: false,
  async run(input: unknown) {
    return input;
  },
  cancel() {},
} as unknown as ComparisonRunner;

let app: FastifyInstance | undefined;
const temporaryDirectories: string[] = [];
const servers: FastifyInstance[] = [];
const connections: DatabaseConnection[] = [];

afterEach(async () => {
  await app?.close();
  app = undefined;
  while (servers.length) await servers.pop()!.close();
  for (const connection of connections.splice(0)) if (connection.sqlite.open) connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

function preferences(): DeckPreferenceSnapshot {
  return deckPreferenceSnapshotSchema.parse({
    schemaVersion: 1,
    budget: { state: "known", value: { amount: { amount: "50.00", currency: "USD" }, scope: "full-deck" } },
    collectionMode: { state: "known", value: "owned-only" },
    availability: { state: "known", value: "preserve-assembled" },
    strategy: { state: "known", value: "Tokens and counters" },
    normalizedStrategyTags: { state: "known", value: ["tokens", "combo"] },
    powerIntent: { state: "known", value: "casual" },
    complexity: { state: "known", value: "medium" },
    proxies: { state: "known", value: "disallow" },
    infiniteCombos: { state: "known", value: "avoid-known" },
    tutors: { state: "known", value: "Avoid tutors" },
    reservedList: { state: "known", value: "prefer-alternatives" },
    protectedCards: [
      {
        oracleId: ids.commanderOracle,
        reason: "Keep the commander",
        printing: {
          state: "printing",
          printingId: ids.commanderPrinting,
          finish: { state: "exact", value: "nonfoil" },
        },
      },
    ],
    dislikedCards: [{ oracleId: ids.spellOracle, reason: "Too slow" }],
    printingChoices: {
      gameMedium: "paper",
      preferredLanguages: { state: "known", value: ["en"] },
      allowedFinishes: { state: "known", value: ["nonfoil"] },
      conditions: { state: "known", value: ["near_mint"] },
    },
    socialPolicy: neutralSocialPolicy(),
  });
}

function entries() {
  return [
    {
      entryId: ids.entryCommander,
      board: "commander",
      quantity: 1,
      name: "Fixture Commander",
      identity: { state: "known", oracleId: ids.commanderOracle },
      printing: {
        state: "printing",
        printingId: ids.commanderPrinting,
        finish: { state: "exact", value: "nonfoil" },
      },
    },
    {
      entryId: ids.entrySpell,
      board: "mainboard",
      quantity: 3,
      name: "Fixture Spell",
      identity: { state: "known", oracleId: ids.spellOracle },
      printing: { state: "printing", printingId: ids.spellPrinting, finish: { state: "any" } },
    },
    {
      entryId: ids.entryFoil,
      board: "sideboard",
      quantity: 2,
      name: "Fixture Spell Foil",
      identity: { state: "known", oracleId: ids.spellOracle },
      printing: {
        state: "printing",
        printingId: ids.spellPrinting,
        finish: { state: "exact", value: "foil" },
      },
    },
    {
      entryId: ids.entryUnknown,
      board: "mainboard",
      quantity: 1,
      name: "Mystery Card",
      identity: { state: "unknown", unresolvedId: ids.unresolved, reason: "unresolved", detail: "Not in catalog" },
      printing: { state: "unlocked" },
    },
    {
      entryId: ids.entryMaybeboard,
      board: "maybeboard",
      quantity: 4,
      name: "Fixture Commander",
      identity: { state: "known", oracleId: ids.commanderOracle },
      printing: { state: "unlocked" },
    },
  ];
}

function tokens() {
  return [
    {
      relatedScryfallId: ids.tokenPrinting,
      replaces: ids.otherTokenPrinting,
      name: "Example Token",
      typeLine: "Token Creature — Beast",
      image: { printingId: ids.tokenPrinting, faceIndex: 0 },
    },
  ];
}

function originalDocument(versionId: string, revision: 1 | 2, previousVersionId: string | null): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: ids.originalDeck,
    createdAt: "2026-12-01T10:00:00.000Z",
    version: {
      versionId,
      revision,
      previousVersionId,
      createdAt: revision === 1 ? "2026-12-01T10:00:00.000Z" : "2026-12-01T11:00:00.000Z",
      title: originalTitle,
      format: "commander-paper-multiplayer",
      notes: "Original notes with details.",
      preferences: preferences(),
      entries: entries(),
      tokens: tokens(),
    },
  });
}

function seedCatalog(connection: DatabaseConnection): void {
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (
      '${ids.source}', 'fixture', 'all-cards',
      '2026-12-01T09:00:00.000Z', 'known', NULL, '2026-12-01T09:00:01.000Z',
      '${"a".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (
      oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
    ) VALUES
      ('${ids.commanderOracle}', 'Fixture Commander', 'normal', '["U"]', 1, '${ids.source}'),
      ('${ids.spellOracle}', 'Fixture Spell', 'normal', '[]', 1, '${ids.source}');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at_state, released_at_reason, games_json, schema_version,
      source_snapshot_id
    ) VALUES
      ('${ids.commanderPrinting}', '${ids.commanderOracle}', 'known', NULL, 'Fixture Commander', 'tst',
        'Test Set', '001', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}'),
      ('${ids.spellPrinting}', '${ids.spellOracle}', 'known', NULL, 'Fixture Spell', 'tst',
        'Test Set', '002', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}'),
      ('${ids.tokenPrinting}', NULL, 'unknown', 'not-provided', 'Example Token', 'ttst',
        'Test Tokens', '003', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}'),
      ('${ids.otherTokenPrinting}', NULL, 'unknown', 'not-provided', 'Other Token', 'ttst',
        'Test Tokens', '004', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${ids.source}');
    INSERT INTO printing_images (
      printing_id, face_index, image_status, small_uri_state, small_uri_reason,
      normal_uri, normal_uri_state, source_snapshot_id
    ) VALUES
      ('${ids.commanderPrinting}', 0, 'highres_scan', 'unknown', 'not-provided',
        'https://cards.scryfall.io/normal/commander.jpg', 'known', '${ids.source}'),
      ('${ids.spellPrinting}', 0, 'highres_scan', 'unknown', 'not-provided',
        'https://cards.scryfall.io/normal/spell-front.jpg', 'known', '${ids.source}'),
      ('${ids.spellPrinting}', 1, 'highres_scan', 'unknown', 'not-provided',
        'https://cards.scryfall.io/normal/spell-back.jpg', 'known', '${ids.source}'),
      ('${ids.tokenPrinting}', 0, 'highres_scan', 'unknown', 'not-provided',
        'https://cards.scryfall.io/normal/token.jpg', 'known', '${ids.source}');
    INSERT INTO printing_finishes (printing_id, finish) VALUES
      ('${ids.commanderPrinting}', 'nonfoil'),
      ('${ids.spellPrinting}', 'nonfoil'),
      ('${ids.spellPrinting}', 'foil');
  `);
}

async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-deck-duplicate-"));
  temporaryDirectories.push(directory);
  const databasePath = join(directory, "catalog.sqlite");
  const setup = openDatabase(databasePath);
  try {
    migrateDatabase(setup);
    seedCatalog(setup);
    setup.sqlite.pragma("foreign_keys=ON");
    setup.sqlite.pragma("recursive_triggers=ON");
    setup.sqlite.transaction(() => {
      setup.sqlite.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(setup.sqlite);
      installRegisteredDeckSchema(setup.sqlite);
    })();
    const first = originalDocument(ids.originalVersion1, 1, null);
    createDeck(setup, first);
    const active = originalDocument(ids.originalVersion2, 2, ids.originalVersion1);
    appendDeckVersion(setup, active, ids.originalVersion1);
    saveDeckPresentation(setup, {
      deckId: ids.originalDeck,
      expectedActiveVersionId: ids.originalVersion2,
      title: originalTitle,
      artwork: originalArtwork,
      versionId: deckVersionIdSchema.parse(ids.presentationVersion),
      versionCreatedAt: nowIso,
    });
    setup.sqlite
      .prepare("INSERT INTO collection_sources (namespace, source_kind, created_at, updated_at) VALUES (?,?,?,?)")
      .run("collection-registered", "manual", nowIso, nowIso);
    setup.sqlite
      .prepare(
        "INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at) VALUES (?,?,?,?,?,?)",
      )
      .run(ids.registeredCollection, "collection-registered", "Registered Deck", "registered deck", nowIso, nowIso);
    setup.sqlite
      .prepare(
        "INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id) VALUES (?,?,?,?)",
      )
      .run(ids.originalDeck, ids.registeredCollection, nowIso, ids.originalVersion2);
  } finally {
    setup.close();
  }
  return {
    databasePath,
    original: canonicalizeDeckDocument(originalDocument(ids.originalVersion2, 2, ids.originalVersion1)),
  };
}

async function writeHeaders(server: FastifyInstance, includeToken = true) {
  const health = (await server.inject({ url: "/api/health", headers: { host } })).json();
  return {
    host,
    origin,
    "content-type": "application/json",
    ...(includeToken ? { "x-mtg-tool-write-token": health.writeToken as string } : {}),
  };
}

function copyEntries(document: DeckDocument) {
  return document.version.entries.map((entry) => ({
    board: entry.board,
    quantity: entry.quantity,
    name: entry.name,
    identity:
      entry.identity.state === "known"
        ? { state: entry.identity.state, oracleId: entry.identity.oracleId }
        : {
            state: entry.identity.state,
            reason: entry.identity.reason,
            ...(entry.identity.detail === undefined ? {} : { detail: entry.identity.detail }),
          },
    printing: entry.printing,
  }));
}

describe("POST /api/decks/:deckId/duplicate", () => {
  it("copies an active deck into a new unregistered deck with the same contents and cover", async () => {
    const { databasePath, original } = await fixture();
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: false,
      now: () => new Date(nowIso),
    });
    const headers = await writeHeaders(app, false);
    const refused = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.originalDeck}/duplicate`,
      headers,
      payload: {},
    });
    expect(refused.statusCode, refused.body).toBe(403);
    const write = await writeHeaders(app);

    const originalBefore = await app.inject({ url: `/api/decks/${ids.originalDeck}`, headers: { host } });
    expect(originalBefore.statusCode, originalBefore.body).toBe(200);
    const originalDocumentBefore = originalBefore.json().document;
    expect(originalDocumentBefore.version.revision).toBe(2);
    const listBefore = deckListResponseSchema.parse(
      (await app.inject({ url: "/api/decks", headers: { host } })).json(),
    );
    const originalSummaryBefore = listBefore.decks.find((deck) => deck.deckId === ids.originalDeck)!;
    expect(originalSummaryBefore).toMatchObject({ artwork: originalArtwork, registered: true, revision: 2 });

    const response = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.originalDeck}/duplicate`,
      headers: write,
      payload: {},
    });
    expect(response.statusCode, response.body).toBe(201);
    const body = deckDocumentResponseSchema.parse(response.json());
    const copy = body.document;
    expect(copy.deckId).not.toBe(original.deckId);
    expect(copy.version.versionId).not.toBe(original.version.versionId);
    expect(copy).toMatchObject({
      schemaVersion: 1,
      createdAt: nowIso,
      version: {
        revision: 1,
        previousVersionId: null,
        createdAt: nowIso,
        title: `Copy of ${originalTitle}`,
        format: original.version.format,
        notes: original.version.notes,
        preferences: original.version.preferences,
        tokens: original.version.tokens,
      },
    });
    expect(copy.version.preferences).toEqual(original.version.preferences);
    expect(copy.version.tokens).toEqual(original.version.tokens);
    expect(copyEntries(copy)).toEqual(copyEntries(original));

    const originalEntryIds = new Set(original.version.entries.map((entry) => entry.entryId));
    const copyEntryIds = new Set(copy.version.entries.map((entry) => entry.entryId));
    expect(copy.version.entries.every((entry) => !originalEntryIds.has(entry.entryId))).toBe(true);
    expect(copyEntryIds.size).toBe(original.version.entries.length);
    const originalUnresolved = new Set(
      original.version.entries.flatMap((entry) =>
        entry.identity.state === "unknown" ? [entry.identity.unresolvedId] : [],
      ),
    );
    const copyUnresolved = copy.version.entries.flatMap((entry) =>
      entry.identity.state === "unknown" ? [entry.identity.unresolvedId] : [],
    );
    expect(copyUnresolved).toHaveLength(1);
    expect(originalUnresolved.has(copyUnresolved[0]!)).toBe(false);

    const opened = await app.inject({ url: `/api/decks/${copy.deckId}`, headers: { host } });
    expect(opened.statusCode, opened.body).toBe(200);
    const { checks: _checks, ...openedDocument } = opened.json().document;
    expect(openedDocument).toEqual(copy);
    const originalAfter = await app.inject({ url: `/api/decks/${ids.originalDeck}`, headers: { host } });
    expect(originalAfter.json().document).toEqual(originalDocumentBefore);

    const listAfter = deckListResponseSchema.parse((await app.inject({ url: "/api/decks", headers: { host } })).json());
    expect(listAfter.decks.find((deck) => deck.deckId === ids.originalDeck)).toEqual(originalSummaryBefore);
    expect(listAfter.decks.find((deck) => deck.deckId === copy.deckId)).toMatchObject({
      title: `Copy of ${originalTitle}`,
      revision: 1,
      artwork: originalArtwork,
      registered: false,
    });
    const registered = await app.inject({ url: `/api/decks/${copy.deckId}/registered`, headers: { host } });
    expect(registered.statusCode, registered.body).toBe(200);
    expect(registered.json()).toEqual({ state: "available", registration: null });

    await app.close();
    app = undefined;
    const user = openDatabase(databasePath, { readonly: true });
    connections.push(user);
    expect(user.sqlite.prepare("SELECT deck_id FROM registered_decks ORDER BY deck_id").pluck().all()).toEqual([
      ids.originalDeck,
    ]);
    expect(user.sqlite.prepare("SELECT count(*) FROM inventory_lots").pluck().get()).toBe(0);
    expect(user.sqlite.prepare("SELECT count(*) FROM deck_versions WHERE deck_id = ?").pluck().get(copy.deckId)).toBe(
      1,
    );
    expect(
      user.sqlite
        .prepare("SELECT artwork_printing_id, artwork_face_index FROM deck_presentations WHERE deck_id = ?")
        .get(copy.deckId),
    ).toEqual({ artwork_printing_id: originalArtwork.printingId, artwork_face_index: originalArtwork.faceIndex });
  });

  it("cuts Copy of titles at the limit without splitting a surrogate pair", async () => {
    const { databasePath } = await fixture();
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: false,
      now: () => new Date(nowIso),
    });
    const headers = await writeHeaders(app);
    const create = async (title: string) => {
      const response = await app!.inject({ method: "POST", url: "/api/decks", headers, payload: { title } });
      expect(response.statusCode, response.body).toBe(201);
      return response.json().document.deckId as string;
    };
    const longTitle = "x".repeat(DECK_TITLE_MAX_LENGTH);
    const longId = await create(longTitle);
    const longCopy = await app.inject({
      method: "POST",
      url: `/api/decks/${longId}/duplicate`,
      headers,
      payload: {},
    });
    expect(longCopy.statusCode, longCopy.body).toBe(201);
    expect(longCopy.json().document.version.title).toBe(`Copy of ${"x".repeat(DECK_TITLE_MAX_LENGTH - 8)}`);
    expect(longCopy.json().document.version.title.length).toBe(DECK_TITLE_MAX_LENGTH);

    const emojiTitle = `${"a".repeat(491)}😀`;
    const emojiId = await create(emojiTitle);
    const emojiCopy = await app.inject({
      method: "POST",
      url: `/api/decks/${emojiId}/duplicate`,
      headers,
      payload: {},
    });
    expect(emojiCopy.statusCode, emojiCopy.body).toBe(201);
    expect(emojiCopy.json().document.version.title).toBe(`Copy of ${"a".repeat(491)}`);
    expect(emojiCopy.json().document.version.title.length).toBe(499);
  });

  it("returns 400 for a bad deck id, 404 for a missing deck, and 503 without a catalog", async () => {
    const { databasePath } = await fixture();
    app = await buildApp({
      serveWeb: false,
      catalogDatabasePath: databasePath,
      imageCacheDirectory: false,
      now: () => new Date(nowIso),
    });
    const headers = await writeHeaders(app);
    const bad = await app.inject({
      method: "POST",
      url: "/api/decks/not-a-uuid/duplicate",
      headers,
      payload: {},
    });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(bad.json()).toEqual({ error: "Deck ID is invalid" });
    const missing = await app.inject({
      method: "POST",
      url: "/api/decks/99999999-0000-4000-8000-000000000099/duplicate",
      headers,
      payload: {},
    });
    expect(missing.statusCode, missing.body).toBe(404);
    expect(missing.json()).toEqual({ error: "Deck not found" });
    await app.close();
    app = undefined;

    app = await buildApp({ serveWeb: false, catalogDatabasePath: false, imageCacheDirectory: false });
    const noCatalogHeaders = await writeHeaders(app);
    const unavailable = await app.inject({
      method: "POST",
      url: `/api/decks/${ids.originalDeck}/duplicate`,
      headers: noCatalogHeaders,
      payload: {},
    });
    expect(unavailable.statusCode, unavailable.body).toBe(503);
    expect(unavailable.json()).toEqual({ error: "Catalog unavailable" });
  });

  it("uses the guarded split-store write for the copy and its cover, and still answers 201 if the cover write fails", async () => {
    const { databasePath, original } = await fixture();
    const user = openDatabase(databasePath);
    const catalog = openDatabase(databasePath, { readonly: true, fileMustExist: true });
    connections.push(user, catalog);
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    const catalogReview = {
      version: 1,
      storeId: "90000000-0000-4000-8000-000000000001",
      generationId: "90000000-0000-4000-8000-000000000002",
      dependencySetId: "b".repeat(64),
      activationSequence: "1",
      referenceEpoch: "1",
      gateRevision: "1",
      sourceSnapshotId: ids.source,
    };
    const calls: Array<{ review: unknown; plan: CatalogUserWritePlan<unknown> }> = [];
    let failSecondWrite = false;
    let refreshes = 0;
    const server = fastify();
    servers.push(server);
    registerDecksRoutes(server, {
      catalog,
      catalogForRequest: () => catalog,
      catalogReviewForRequest: () => catalogReview,
      catalogAfterWriteForRequest: async () => {
        refreshes += 1;
        return catalog;
      },
      applyCatalogUserWrite: async <T>(_request: unknown, review: unknown, plan: CatalogUserWritePlan<T>) => {
        calls.push({ review, plan: plan as CatalogUserWritePlan<unknown> });
        if (failSecondWrite && calls.length === 2) throw new Error("cover write failed");
        return user.sqlite.transaction(() => plan.apply(user)).immediate() as T;
      },
      comparisonRunner,
      now: () => new Date(nowIso),
    } as unknown as DecksDeps);
    await server.ready();
    const sentReview = { marker: "expected-catalog-review" };
    const response = await server.inject({
      method: "POST",
      url: `/api/decks/${ids.originalDeck}/duplicate`,
      payload: { expectedCatalogReview: sentReview },
    });
    expect(response.statusCode, response.body).toBe(201);
    const body = deckDocumentResponseSchema.parse(response.json());
    expect(body.catalogReview).toEqual(catalogReview);
    expect(calls).toHaveLength(2);
    expect(calls.map((call) => call.review)).toEqual([sentReview, sentReview]);
    expect(refreshes).toBe(1);
    const copy = body.document;
    expect(
      copy.version.entries.every((entry) => !original.version.entries.some((old) => old.entryId === entry.entryId)),
    ).toBe(true);
    expect(copy.version.revision).toBe(1);
    expect(copy.version.previousVersionId).toBeNull();
    expect(copy.version.tokens).toEqual(original.version.tokens);
    expect(copy.version.preferences).toEqual(original.version.preferences);
    expect(listDecks(user).find((deck) => deck.deckId === copy.deckId)).toMatchObject({
      artwork: originalArtwork,
      revision: 1,
      registered: false,
    });
    expect(listDecks(user).find((deck) => deck.deckId === ids.originalDeck)).toMatchObject({
      artwork: originalArtwork,
      revision: 2,
      registered: true,
    });

    failSecondWrite = true;
    calls.length = 0;
    refreshes = 0;
    const second = await server.inject({
      method: "POST",
      url: `/api/decks/${ids.originalDeck}/duplicate`,
      payload: { expectedCatalogReview: sentReview },
    });
    expect(second.statusCode, second.body).toBe(201);
    const secondCopy = deckDocumentResponseSchema.parse(second.json()).document;
    expect(secondCopy.deckId).not.toBe(copy.deckId);
    expect(listDecks(user).find((deck) => deck.deckId === secondCopy.deckId)).toMatchObject({
      artwork: { printingId: ids.commanderPrinting, faceIndex: 0 },
      revision: 1,
      registered: false,
    });
  });

  it("maps split-store write errors like POST /api/decks", async () => {
    const { databasePath } = await fixture();
    const user = openDatabase(databasePath);
    const catalog = openDatabase(databasePath, { readonly: true, fileMustExist: true });
    connections.push(user, catalog);
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    let failure: unknown = new CatalogUserWriteError("Deck format is unavailable in this store", 409);
    const server = fastify();
    servers.push(server);
    registerDecksRoutes(server, {
      catalog,
      catalogForRequest: () => catalog,
      catalogReviewForRequest: () => ({
        version: 1,
        storeId: "90000000-0000-4000-8000-000000000001",
        generationId: "90000000-0000-4000-8000-000000000002",
        dependencySetId: "b".repeat(64),
        activationSequence: "1",
        referenceEpoch: "1",
        gateRevision: "1",
        sourceSnapshotId: ids.source,
      }),
      catalogAfterWriteForRequest: async () => catalog,
      applyCatalogUserWrite: async () => {
        throw failure;
      },
      comparisonRunner,
      now: () => new Date(nowIso),
    } as unknown as DecksDeps);
    await server.ready();
    const deckCount = () => user.sqlite.prepare("SELECT count(*) FROM decks").pluck().get() as number;
    const before = deckCount();
    const conflict = await server.inject({
      method: "POST",
      url: `/api/decks/${ids.originalDeck}/duplicate`,
      payload: {},
    });
    expect(conflict.statusCode, conflict.body).toBe(409);
    expect(conflict.json()).toEqual({ error: "Deck format is unavailable in this store" });
    failure = Object.assign(new Error("database or disk is full"), { code: "SQLITE_FULL" });
    const full = await server.inject({ method: "POST", url: `/api/decks/${ids.originalDeck}/duplicate`, payload: {} });
    expect(full.statusCode, full.body).toBe(507);
    expect(full.json()).toEqual(STORAGE_FULL_RESPONSE);
    failure = new Error("Unexpected deck write failure");
    const bad = await server.inject({ method: "POST", url: `/api/decks/${ids.originalDeck}/duplicate`, payload: {} });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(bad.json()).toEqual({ error: "Unexpected deck write failure" });
    expect(deckCount()).toBe(before);
  });
});
