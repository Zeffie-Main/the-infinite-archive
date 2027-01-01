// Focused hosted-route proof for binder Delete on the registered-deck facet.
// Authored store only; no private or selected data. The route must use the
// frozen deletion closure and never generic retirement.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CatalogUserWritePlan, DatabaseConnection } from "@mtg-tool/data";
import {
  applyNamedCollectionImport,
  CatalogUserWriteError,
  createDeck,
  createEmptyNamedCollection,
  getRegisteredDeck,
  installNamedCollectionSchema,
  installRegisteredDeckSchema,
  isPreparedNamedCollectionDeletionUserWrite,
  isPreparedNamedCollectionLifecycleUserWrite,
  migrateDatabase,
  openDatabase,
  readDeckOwnedCopies,
  registerDeck,
  reviewNamedCollectionImport,
} from "@mtg-tool/data";
import {
  type DeckDocument,
  type DeckEntry,
  type DeckPreferenceSnapshot,
  deckDocumentSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { registerNamedCollectionRoutes } from "./named-collections.js";

const ts = "2026-11-02T12:00:00.000Z";
const ids = {
  deck: "10000000-0000-4000-8000-0000000000d1",
  version: "20000000-0000-4000-8000-0000000000d1",
  entry: "30000000-0000-4000-8000-0000000000d1",
  oracle: "40000000-0000-4000-8000-0000000000a1",
  printing: "50000000-0000-4000-8000-0000000000a1",
  snapshot: "60000000-0000-4000-8000-0000000000a1",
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

function document(quantity: number): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: ids.deck,
    createdAt: ts,
    version: {
      versionId: ids.version,
      revision: 1,
      previousVersionId: null,
      createdAt: ts,
      title: "Facet deck",
      format: "commander-paper-multiplayer",
      notes: "",
      preferences,
      entries: [
        {
          entryId: ids.entry,
          board: "mainboard" satisfies DeckEntry["board"],
          quantity,
          name: "Fixture Card",
          identity: { state: "known", oracleId: ids.oracle },
          printing: { state: "printing", printingId: ids.printing, finish: { state: "any" } },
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
      '${ids.snapshot}', 'fixture', 'all-cards', '2026-11-02T12:00:00.000Z', 'known',
      NULL, '2026-11-02T12:00:01.000Z', '${"a".repeat(64)}', 'fixture-v1', 'active'
    );
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${ids.oracle}', 'Fixture Card', 'normal', '[]', 1, '${ids.snapshot}');
    INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
      VALUES ('${ids.oracle}', 'primary', -1, 'Fixture Card', 'fixture card', '${ids.snapshot}');
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      set_name, collector_number, language, released_at, released_at_state,
      released_at_reason, rarity, rarity_state, rarity_reason, games_json,
      schema_version, source_snapshot_id
    ) VALUES (
      '${ids.printing}', '${ids.oracle}', 'known', NULL, 'Fixture Card', 'tst',
      'Test Set', '1', 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL,
      '["paper"]', 1, '${ids.snapshot}'
    );
    INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('${ids.printing}', 'nonfoil'), ('${ids.printing}', 'foil');
  `);
}

function csv(finish: "nonfoil" | "foil", quantity: number): string {
  return [
    "quantity,name,scryfall_id,set_code,collector_number,finish,condition,language",
    [quantity, "Fixture Card", ids.printing, "tst", "1", finish, "near_mint", "en"].join(","),
  ].join("\n");
}

interface Fixture {
  path: string;
  root: string;
  user: DatabaseConnection;
  catalog: DatabaseConnection;
  app: FastifyInstance;
  write: {
    count: number;
    failCatalogReview: boolean;
    deletions: number;
    lifecycle: number;
  };
}

let fixture: Fixture;

function activeLots(collectionId: string) {
  return fixture.user.sqlite
    .prepare(`
      SELECT lot.id, lot.quantity
      FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE collection.id = ?
      ORDER BY lot.id
    `)
    .all(collectionId) as { id: string; quantity: number }[];
}

function activeHead(sourceNamespace: string): string {
  return fixture.user.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
    .pluck()
    .get(sourceNamespace) as string;
}

function importBinder(name: string, content: string): { collectionId: string; sourceNamespace: string } {
  const destination = {
    kind: "new" as const,
    proposedCollectionId: randomUUID(),
    proposedSourceNamespace: `collection-${randomUUID()}`,
    name,
  };
  const review = reviewNamedCollectionImport(fixture.user, content, { destination });
  const applied = applyNamedCollectionImport(fixture.user, content, {
    destination,
    destinationReviewFingerprint: review.fingerprint,
  });
  return { collectionId: applied.collectionId, sourceNamespace: applied.sourceNamespace };
}

function reimportBinder(collectionId: string, content: string) {
  const destination = { kind: "existing" as const, collectionId };
  const review = reviewNamedCollectionImport(fixture.user, content, { destination });
  applyNamedCollectionImport(fixture.user, content, {
    destination,
    destinationReviewFingerprint: review.fingerprint,
  });
}

function registerAll(collectionId: string) {
  createDeck(fixture.user, document(2));
  const lots = activeLots(collectionId);
  return registerDeck(fixture.user, {
    deckId: ids.deck,
    builtVersionId: ids.version,
    registeredAt: ts,
    selections: [
      {
        collectionId,
        lots: lots.map((lot) => ({ lotId: lot.id, quantity: lot.quantity })),
      },
    ],
  });
}

function dump() {
  const sqlite = fixture.user.sqlite;
  return {
    collections: sqlite.prepare("SELECT * FROM named_collections ORDER BY id").all(),
    heads: sqlite.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all(),
    sources: sqlite.prepare("SELECT * FROM collection_sources ORDER BY namespace").all(),
    snapshots: sqlite.prepare("SELECT * FROM collection_snapshots ORDER BY id").all(),
    lots: sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(),
    members: sqlite.prepare("SELECT * FROM collection_snapshot_lots ORDER BY snapshot_id,inventory_lot_id").all(),
    registrations: sqlite.prepare("SELECT * FROM registered_decks ORDER BY deck_id").all(),
    deckHeads: sqlite.prepare("SELECT * FROM deck_heads ORDER BY deck_id").all(),
    deckVersions: sqlite.prepare("SELECT * FROM deck_versions ORDER BY deck_id,id").all(),
  };
}

function identityExists(collectionId: string): boolean {
  return Boolean(fixture.user.sqlite.prepare("SELECT 1 FROM named_collections WHERE id = ?").get(collectionId));
}

function decision(fx: Fixture, collectionId: string) {
  return fx.app.inject({ method: "GET", url: `/api/collection/named/collections/${collectionId}/lifecycle` });
}

function deleteBinder(fx: Fixture, collectionId: string, displayName: string, expectedActiveSnapshotId: string | null) {
  return fx.app.inject({
    method: "POST",
    url: `/api/collection/named/collections/${collectionId}/delete`,
    payload: { expectedDisplayName: displayName, expectedActiveSnapshotId, expectedRelocatedCopies: 0 },
  });
}

function retireBinder(fx: Fixture, collectionId: string, displayName: string, expectedActiveSnapshotId: string) {
  return fx.app.inject({
    method: "POST",
    url: `/api/collection/named/collections/${collectionId}/retire`,
    payload: { expectedDisplayName: displayName, expectedActiveSnapshotId, expectedRelocatedCopies: 0 },
  });
}

async function createFixture(): Promise<Fixture> {
  const root = await mkdtemp(join(tmpdir(), "mtg-facet-delete-route-"));
  const path = join(root, "store.sqlite");
  const setup = openDatabase(path);
  migrateDatabase(setup);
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
  seedCatalog(setup);
  setup.close();
  const user = openDatabase(path);
  user.sqlite.pragma("foreign_keys=ON");
  user.sqlite.pragma("recursive_triggers=ON");
  const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
  Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
  const write = {
    count: 0,
    failCatalogReview: false,
    deletions: 0,
    lifecycle: 0,
  };
  const applyCatalogUserWrite = async <T>(
    _request: unknown,
    _review: unknown,
    plan: CatalogUserWritePlan<T>,
  ): Promise<T> => {
    if (write.failCatalogReview) throw new CatalogUserWriteError("Stale catalog user-write review", 409);
    assert(
      isPreparedNamedCollectionDeletionUserWrite(plan, catalog),
      "binder Delete must use the frozen deletion closure",
    );
    write.count += 1;
    if (isPreparedNamedCollectionLifecycleUserWrite(plan, catalog)) write.lifecycle += 1;
    const result = user.sqlite.transaction(() => plan.apply(user)).immediate() as T;
    write.deletions += 1;
    return result;
  };
  const app = Fastify({ logger: false });
  registerNamedCollectionRoutes(app, {
    catalog,
    catalogForRequest: () => catalog,
    catalogReviewForRequest: () => ({
      version: 1,
      storeId: randomUUID(),
      generationId: randomUUID(),
      dependencySetId: "c".repeat(64),
      activationSequence: "1",
      referenceEpoch: "2",
      gateRevision: "0",
      sourceSnapshotId: ids.snapshot,
    }),
    applyCatalogUserWrite,
    now: () => new Date(ts),
  });
  await app.ready();
  return { path, root, user, catalog, app, write };
}

beforeEach(async () => {
  fixture = await createFixture();
});

afterEach(async () => {
  await fixture.app.close();
  fixture.user.close();
  fixture.catalog.close();
  await rm(fixture.root, { recursive: true, force: true });
});

describe("binder Delete on the registered-deck facet (#374)", () => {
  it("deletes a headless identity advertised as available", async () => {
    const collectionId = randomUUID();
    const sourceNamespace = `collection-${randomUUID()}`;
    fixture.user.sqlite
      .transaction(() => {
        fixture.user.sqlite
          .prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,'manual',?,?)")
          .run(sourceNamespace, ts, ts);
        fixture.user.sqlite
          .prepare(
            "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,?,'Headless','headless',?,?)",
          )
          .run(collectionId, sourceNamespace, ts, ts);
      })
      .immediate();
    const lifecycle = await decision(fixture, collectionId);
    expect(lifecycle.statusCode, lifecycle.body).toBe(200);
    expect(lifecycle.json()).toMatchObject({ canDelete: true, activeSnapshotId: null });
    const deleted = await deleteBinder(fixture, collectionId, "Headless", null);
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(identityExists(collectionId)).toBe(false);
  });

  it("reports the facet as deletable, deletes nonempty and empty binders, and refuses generic retirement", async () => {
    const alpha = importBinder("Alpha", csv("nonfoil", 2));
    registerAll(alpha.collectionId);
    // The re-import gives Alpha its own nonempty head; the deck keeps its copies.
    reimportBinder(alpha.collectionId, csv("foil", 1));
    const deckCollectionId = getRegisteredDeck(fixture.user, ids.deck)!.collectionId;
    const deckHead = activeHead(`deck-owned-${ids.deck}`);
    const deckCopies = readDeckOwnedCopies(fixture.user, ids.deck);
    const alphaHead = activeHead(alpha.sourceNamespace);
    expect(activeLots(alpha.collectionId)).toHaveLength(1);

    const emptyId = randomUUID();
    const emptySource = `collection-${randomUUID()}`;
    const emptySnapshot = randomUUID();
    fixture.user.sqlite
      .transaction(() => {
        createEmptyNamedCollection(fixture.user.sqlite, {
          collectionId: emptyId,
          sourceNamespace: emptySource,
          snapshotId: emptySnapshot,
          displayName: "Empty binder",
          createdAt: ts,
        });
      })
      .immediate();

    for (const [collectionId, displayName, snapshot] of [
      [alpha.collectionId, "Alpha", alphaHead],
      [emptyId, "Empty binder", emptySnapshot],
    ] as const) {
      const response = await decision(fixture, collectionId);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        collectionId,
        displayName,
        activeSnapshotId: snapshot,
        canDelete: true,
        reason: null,
        deletion: { registeredDecks: [], registeredCopies: 0, relocatedCopies: 0 },
      });
    }

    // Generic retirement keeps refusing the facet before any write.
    const retired = await retireBinder(fixture, alpha.collectionId, "Alpha", alphaHead);
    expect(retired.statusCode, retired.body).toBe(503);
    expect(retired.json()).toMatchObject({ code: "named-collection-metadata-unsupported" });
    expect(fixture.write.count).toBe(0);

    // Stale label, head and catalog review write nothing.
    const before = dump();
    const staleName = await deleteBinder(fixture, alpha.collectionId, "Renamed", alphaHead);
    expect(staleName.statusCode, staleName.body).toBe(409);
    expect(staleName.json()).toMatchObject({ code: "named-collection-name-stale" });
    expect(dump()).toEqual(before);
    const staleHead = await deleteBinder(fixture, alpha.collectionId, "Alpha", randomUUID());
    expect(staleHead.statusCode, staleHead.body).toBe(409);
    expect(staleHead.json()).toMatchObject({ code: "named-collection-stale-head" });
    expect(dump()).toEqual(before);
    fixture.write.failCatalogReview = true;
    const staleReview = await deleteBinder(fixture, alpha.collectionId, "Alpha", alphaHead);
    expect(staleReview.statusCode, staleReview.body).toBe(409);
    expect(staleReview.json()).toMatchObject({ error: "Stale catalog user-write review" });
    expect(dump()).toEqual(before);
    fixture.write.failCatalogReview = false;

    // A deck-owned collection is its own binder; its deck stays untouched.
    const deckRefused = await deleteBinder(fixture, deckCollectionId, "Facet deck", deckHead);
    expect(deckRefused.statusCode, deckRefused.body).toBe(422);
    expect(deckRefused.json()).toMatchObject({ code: "named-collection-registered-deck" });
    expect(dump()).toEqual(before);
    expect(getRegisteredDeck(fixture.user, ids.deck)).toMatchObject({
      collectionId: deckCollectionId,
      copyCount: 2,
    });
    expect(activeHead(`deck-owned-${ids.deck}`)).toBe(deckHead);
    expect(readDeckOwnedCopies(fixture.user, ids.deck)).toEqual(deckCopies);

    // Ordinary binder Delete removes identity and head, keeps hidden history and
    // leaves the independent registered deck's copies/head unchanged.
    const deleted = await deleteBinder(fixture, alpha.collectionId, "Alpha", alphaHead);
    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toMatchObject({
      state: "retired",
      collectionId: alpha.collectionId,
      displayName: "Alpha",
    });
    expect(fixture.write).toMatchObject({ deletions: 1, lifecycle: 0 });
    expect(identityExists(alpha.collectionId)).toBe(false);
    expect(
      fixture.user.sqlite
        .prepare("SELECT 1 FROM collection_source_heads WHERE source_namespace = ?")
        .get(alpha.sourceNamespace),
    ).toBeUndefined();
    expect(
      fixture.user.sqlite.prepare("SELECT 1 FROM collection_sources WHERE namespace = ?").get(alpha.sourceNamespace),
    ).toBeDefined();
    expect(
      fixture.user.sqlite
        .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
        .pluck()
        .get(alpha.sourceNamespace),
    ).toBeGreaterThan(0);
    expect(getRegisteredDeck(fixture.user, ids.deck)).toMatchObject({ copyCount: 2 });
    expect(activeHead(`deck-owned-${ids.deck}`)).toBe(deckHead);
    expect(readDeckOwnedCopies(fixture.user, ids.deck)).toEqual(deckCopies);
    const overview = await fixture.app.inject({ url: "/api/collection/named/collections" });
    expect(
      (overview.json() as { collections: { collectionId: string }[] }).collections.some(
        (row) => row.collectionId === alpha.collectionId,
      ),
    ).toBe(false);

    const emptyDeleted = await deleteBinder(fixture, emptyId, "Empty binder", emptySnapshot);
    expect(emptyDeleted.statusCode, emptyDeleted.body).toBe(200);
    expect(fixture.write.deletions).toBe(2);
    expect(identityExists(emptyId)).toBe(false);
  });
});
