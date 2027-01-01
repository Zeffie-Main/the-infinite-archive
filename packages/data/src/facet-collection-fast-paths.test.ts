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
import { exportCurrentCollectionCsv } from "./collection-export.js";
import {
  applyNamedCollectionImport,
  getCollectionOverviewTotals,
  prepareNamedCollectionRetirementForCatalogWrite,
  resolveNamedCollectionDestination,
  reviewNamedCollectionImport,
} from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { createDeck } from "./deck-store.js";
import { migrateDatabase } from "./migrations.js";
import {
  namedCollectionDeletionImpact,
  prepareNamedCollectionDeletionForCatalogWrite,
} from "./named-collection-deletion-store.js";
import {
  createEmptyNamedCollection,
  getNamedCollectionIdentity,
  installNamedCollectionSchema,
} from "./named-collection-schema.js";
import {
  assertCollectionConservation,
  getRegisteredDeck,
  readCollectionOwnedTotals,
  readDeckOwnedCopies,
} from "./registered-deck-read.js";
import { moveCollectionLots, registerDeck } from "./registered-deck-store.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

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

function csv(rows: ReadonlyArray<{ quantity: number; finish: "nonfoil" | "foil"; condition: string }>): string {
  return [
    "quantity,name,scryfall_id,set_code,collector_number,finish,condition,language",
    ...rows.map((row) =>
      [row.quantity, "Fixture Card", ids.printing, "tst", "1", row.finish, row.condition, "en"].join(","),
    ),
  ].join("\n");
}

interface ActiveLot {
  id: string;
  quantity: number;
  finish: string;
  condition: string;
  language: string;
  printing_id: string;
  source_namespace: string;
  purchase_price_amount: string | null;
  purchase_price_currency: string | null;
  acquired_at: string | null;
  created_at: string;
}

function activeLots(connection: DatabaseConnection, collectionId: string): ActiveLot[] {
  return connection.sqlite
    .prepare(`
      SELECT lot.id, lot.quantity, lot.finish, lot.condition, lot.language, lot.printing_id,
        lot.source_namespace, lot.purchase_price_amount, lot.purchase_price_currency,
        lot.acquired_at, lot.created_at
      FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      JOIN collection_snapshot_lots member ON member.snapshot_id = head.active_snapshot_id
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE collection.id = ?
      ORDER BY lot.id
    `)
    .all(collectionId) as ActiveLot[];
}

function activeHead(connection: DatabaseConnection, sourceNamespace: string): string {
  return connection.sqlite
    .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
    .pluck()
    .get(sourceNamespace) as string;
}

interface Fixture {
  path: string;
  user: DatabaseConnection;
  catalog: DatabaseConnection;
}

let fixtureData: Fixture;

async function createFixture(): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-facet-fast-path-"));
  const path = join(directory, "store.sqlite");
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
  return { path, user, catalog };
}

function importBinder(name: string, content: string): { collectionId: string; sourceNamespace: string } {
  const destination = {
    kind: "new" as const,
    proposedCollectionId: randomUUID(),
    proposedSourceNamespace: `collection-${randomUUID()}`,
    name,
  };
  const review = reviewNamedCollectionImport(fixtureData.user, content, { destination });
  const applied = applyNamedCollectionImport(fixtureData.user, content, {
    destination,
    destinationReviewFingerprint: review.fingerprint,
  });
  return { collectionId: applied.collectionId, sourceNamespace: applied.sourceNamespace };
}

function reimportBinder(collectionId: string, content: string) {
  const destination = { kind: "existing" as const, collectionId };
  const review = reviewNamedCollectionImport(fixtureData.user, content, { destination });
  return {
    review,
    applied: applyNamedCollectionImport(fixtureData.user, content, {
      destination,
      destinationReviewFingerprint: review.fingerprint,
    }),
  };
}

function registerAll(collectionId: string, collectionName: string) {
  createDeck(fixtureData.user, document(4));
  const source = getNamedCollectionIdentity(fixtureData.user.sqlite, collectionId);
  expect(source, `Binder ${collectionName} is absent`).not.toBeNull();
  const lots = activeLots(fixtureData.user, collectionId);
  return registerDeck(fixtureData.user, {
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

function deleteBinder(collectionId: string, expectedDisplayName: string, expectedHead: string | null) {
  const prepared = prepareNamedCollectionDeletionForCatalogWrite(fixtureData.catalog, {
    collectionId,
    expectedDisplayName,
    expectedActiveSnapshotId: expectedHead,
    expectedRelocatedCopies: 0,
    retiredAt: ts,
  });
  return fixtureData.user.sqlite
    .transaction(() =>
      runCatalogUserWrite(fixtureData.user, fixtureData.catalog, () => prepared.apply(fixtureData.user)),
    )
    .immediate();
}

beforeEach(async () => {
  fixtureData = await createFixture();
});

afterEach(async () => {
  fixtureData.user.close();
  fixtureData.catalog.close();
  await rm(join(fixtureData.path, ".."), { recursive: true, force: true });
});

describe("registered-deck facet collection fast paths", () => {
  it("re-imports the reviewed file exactly without subtracting a registered deck's copies", () => {
    const content = csv([
      { quantity: 2, finish: "nonfoil", condition: "near_mint" },
      { quantity: 2, finish: "foil", condition: "near_mint" },
    ]);
    const binder = importBinder("Binder A", content);
    expect(activeLots(fixtureData.user, binder.collectionId)).toHaveLength(2);

    const summary = registerAll(binder.collectionId, "Binder A");
    expect(summary.copyCount).toBe(4);
    const deckCollectionId = getRegisteredDeck(fixtureData.user, ids.deck)!.collectionId;
    const deckHead = activeHead(fixtureData.user, `deck-owned-${ids.deck}`);
    const deckCopies = readDeckOwnedCopies(fixtureData.user, ids.deck);
    const beforeIdentity = getNamedCollectionIdentity(fixtureData.user.sqlite, deckCollectionId);
    expect(() =>
      prepareNamedCollectionRetirementForCatalogWrite(fixtureData.catalog, {
        collectionId: binder.collectionId,
        expectedDisplayName: "Binder A",
        expectedActiveSnapshotId: activeHead(
          fixtureData.user,
          getNamedCollectionIdentity(fixtureData.user.sqlite, binder.collectionId)!.sourceNamespace,
        ),
        expectedRelocatedCopies: 0,
      }),
    ).toThrowError(expect.objectContaining({ code: "named-collection-metadata-unsupported" }));
    expect(() => deleteBinder(deckCollectionId, "Fast paths deck", deckHead)).toThrowError(
      expect.objectContaining({ code: "named-collection-registered-deck" }),
    );
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, deckCollectionId)).toEqual(beforeIdentity);
    expect(activeHead(fixtureData.user, `deck-owned-${ids.deck}`)).toBe(deckHead);
    expect(readDeckOwnedCopies(fixtureData.user, ids.deck)).toEqual(deckCopies);
    expect(getRegisteredDeck(fixtureData.user, ids.deck)).toMatchObject({
      collectionId: deckCollectionId,
      copyCount: 4,
    });
    expect(activeLots(fixtureData.user, binder.collectionId)).toHaveLength(0);

    const { applied } = reimportBinder(
      binder.collectionId,
      csv([
        { quantity: 3, finish: "nonfoil", condition: "near_mint" },
        { quantity: 2, finish: "foil", condition: "near_mint" },
      ]),
    );
    expect(applied).toMatchObject({ state: "applied", rows: 2, quantity: 5 });
    expect(
      activeLots(fixtureData.user, binder.collectionId)
        .map((lot) => lot.quantity)
        .sort((left, right) => left - right),
    ).toEqual([2, 3]);
    // The registered deck owns its own collection; a binder re-import cannot change it.
    expect(getRegisteredDeck(fixtureData.user, ids.deck)).toMatchObject({
      collectionId: deckCollectionId,
      copyCount: 4,
    });
    expect(activeHead(fixtureData.user, `deck-owned-${ids.deck}`)).toBe(deckHead);
    expect(readDeckOwnedCopies(fixtureData.user, ids.deck)).toEqual(deckCopies);
    expect(readCollectionOwnedTotals(fixtureData.user)).toEqual({ owned: 9, deckOwned: 4, binderOwned: 5 });
  });

  it("carries every earlier active lot and every new batch lot into the successor snapshot", () => {
    const binder = importBinder(
      "Binder A",
      csv([
        { quantity: 2, finish: "nonfoil", condition: "near_mint" },
        { quantity: 1, finish: "foil", condition: "near_mint" },
      ]),
    );
    const earlier = activeLots(fixtureData.user, binder.collectionId);
    expect(earlier).toHaveLength(2);

    const { applied } = reimportBinder(
      binder.collectionId,
      csv([
        { quantity: 3, finish: "nonfoil", condition: "lightly_played" },
        { quantity: 2, finish: "foil", condition: "lightly_played" },
      ]),
    );

    const successor = fixtureData.user.sqlite
      .prepare(`
        SELECT lot.id, lot.quantity FROM collection_snapshot_lots member
        JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
        WHERE member.snapshot_id = ? ORDER BY lot.id
      `)
      .all(applied.snapshotId) as { id: string; quantity: number }[];
    const batchLots = fixtureData.user.sqlite
      .prepare("SELECT id, quantity FROM inventory_lots WHERE import_batch_id = ? ORDER BY id")
      .all(applied.importBatchId) as { id: string; quantity: number }[];
    expect(batchLots).toHaveLength(2);
    expect(successor).toEqual(
      expect.arrayContaining([
        ...earlier.map((lot) => ({ id: lot.id, quantity: lot.quantity })),
        ...batchLots.map((lot) => ({ id: lot.id, quantity: lot.quantity })),
      ]),
    );
    expect(successor).toHaveLength(earlier.length + batchLots.length);
  });

  it("deletes an available identity with no head or retained snapshots", () => {
    const collectionId = randomUUID();
    const sourceNamespace = `collection-${randomUUID()}`;
    fixtureData.user.sqlite
      .transaction(() => {
        fixtureData.user.sqlite
          .prepare("INSERT INTO collection_sources(namespace,source_kind,created_at,updated_at) VALUES(?,'manual',?,?)")
          .run(sourceNamespace, ts, ts);
        fixtureData.user.sqlite
          .prepare(
            "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES(?,?,'Headless','headless',?,?)",
          )
          .run(collectionId, sourceNamespace, ts, ts);
      })
      .immediate();
    expect(deleteBinder(collectionId, "Headless", null)).toMatchObject({ collectionId, state: "retired" });
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, collectionId)).toBeUndefined();
    expect(
      fixtureData.user.sqlite.prepare("SELECT 1 FROM collection_sources WHERE namespace=?").get(sourceNamespace),
    ).toBeDefined();
  });

  it("exports only the selected binder's active lots with exact facts and formula safety", () => {
    const binder = importBinder(
      "Binder A",
      csv([
        { quantity: 2, finish: "nonfoil", condition: "near_mint" },
        { quantity: 2, finish: "foil", condition: "lightly_played" },
      ]),
    );
    registerAll(binder.collectionId, "Binder A");
    reimportBinder(binder.collectionId, csv([{ quantity: 1, finish: "foil", condition: "lightly_played" }]));

    const exported = exportCurrentCollectionCsv(fixtureData.user, binder.sourceNamespace);
    expect(exported).toMatchObject({ format: "generic-collection-csv", rows: 1, quantity: 1 });
    expect(exported.content.split("\r\n")[0]).toContain("text_encoding");
    const dataLine = exported.content.split("\r\n")[1]!;
    expect(dataLine).toContain("Fixture Card");
    expect(dataLine).toContain(ids.printing);
    expect(dataLine).toContain("foil");
    expect(dataLine).toContain("lightly_played");
    expect(dataLine).toContain(",en,");
    expect(dataLine).toContain("apostrophe-v1");
  });

  it("deletes a binder's current ownership and keeps a registered deck's collection unchanged", () => {
    const binder = importBinder(
      "Binder A",
      csv([
        { quantity: 2, finish: "nonfoil", condition: "near_mint" },
        { quantity: 2, finish: "foil", condition: "near_mint" },
      ]),
    );
    registerAll(binder.collectionId, "Binder A");
    reimportBinder(binder.collectionId, csv([{ quantity: 2, finish: "nonfoil", condition: "near_mint" }]));
    const deckCollectionId = getRegisteredDeck(fixtureData.user, ids.deck)!.collectionId;
    const deckHead = activeHead(fixtureData.user, `deck-owned-${ids.deck}`);
    const deckCopies = readDeckOwnedCopies(fixtureData.user, ids.deck);
    expect(namedCollectionDeletionImpact(fixtureData.catalog, binder.collectionId)).toEqual({
      registeredDecks: [],
      registeredCopies: 0,
      relocatedCopies: 0,
    });
    // A registered deck's own collection is never a CSV destination.
    expect(() =>
      resolveNamedCollectionDestination(fixtureData.user.sqlite, {
        kind: "existing",
        collectionId: deckCollectionId,
      }),
    ).toThrowError(expect.objectContaining({ code: "destination-absent" }));
    const source = getNamedCollectionIdentity(fixtureData.user.sqlite, binder.collectionId)!;
    const binderHead = activeHead(fixtureData.user, source.sourceNamespace);
    const snapshotCount = fixtureData.user.sqlite
      .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
      .pluck()
      .get(source.sourceNamespace) as number;

    const report = deleteBinder(binder.collectionId, "Binder A", binderHead);
    expect(report).toMatchObject({ state: "retired", collectionId: binder.collectionId, retiredAt: ts });
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, binder.collectionId)).toBeUndefined();
    expect(
      fixtureData.user.sqlite
        .prepare("SELECT 1 FROM collection_source_heads WHERE source_namespace = ?")
        .get(source.sourceNamespace),
    ).toBeUndefined();
    // History stays hidden: snapshots, lots and the source row are retained.
    expect(
      fixtureData.user.sqlite
        .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
        .pluck()
        .get(source.sourceNamespace),
    ).toBe(snapshotCount);
    expect(
      fixtureData.user.sqlite
        .prepare("SELECT count(*) FROM inventory_lots WHERE source_namespace = ?")
        .pluck()
        .get(source.sourceNamespace),
    ).toBeGreaterThan(0);
    expect(
      fixtureData.user.sqlite
        .prepare("SELECT 1 FROM collection_sources WHERE namespace = ?")
        .get(source.sourceNamespace),
    ).toBeDefined();

    // A fresh identity may reuse the UUID, but never the hidden history's source.
    const replacement = resolveNamedCollectionDestination(fixtureData.user.sqlite, {
      kind: "new",
      name: "Replacement binder",
      proposedCollectionId: binder.collectionId,
      proposedSourceNamespace: `collection-${randomUUID()}`,
    });
    expect(replacement.collectionId).toBe(binder.collectionId);
    expect(replacement.sourceNamespace).not.toBe(source.sourceNamespace);
    fixtureData.user.sqlite
      .transaction(() =>
        createEmptyNamedCollection(fixtureData.user.sqlite, {
          collectionId: replacement.collectionId,
          sourceNamespace: replacement.sourceNamespace,
          displayName: "Replacement binder",
          snapshotId: randomUUID(),
          createdAt: ts,
        }),
      )
      .immediate();
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, binder.collectionId)).toMatchObject({
      sourceNamespace: replacement.sourceNamespace,
      displayName: "Replacement binder",
    });
    expect(activeLots(fixtureData.user, binder.collectionId)).toEqual([]);
    expect(() =>
      fixtureData.user.sqlite
        .transaction(() =>
          createEmptyNamedCollection(fixtureData.user.sqlite, {
            collectionId: randomUUID(),
            sourceNamespace: source.sourceNamespace,
            displayName: "Resurrected history",
            snapshotId: randomUUID(),
            createdAt: ts,
          }),
        )
        .immediate(),
    ).toThrow("Collection source already exists");
    expect(getRegisteredDeck(fixtureData.user, ids.deck)).toMatchObject({
      collectionId: deckCollectionId,
      copyCount: 4,
    });
    expect(activeHead(fixtureData.user, `deck-owned-${ids.deck}`)).toBe(deckHead);
    expect(readDeckOwnedCopies(fixtureData.user, ids.deck)).toEqual(deckCopies);
    expect(
      getCollectionOverviewTotals(fixtureData.user, [source.sourceNamespace]).get(source.sourceNamespace),
    ).toMatchObject({ activeSnapshotId: null, totalLots: 0, totalQuantity: 0 });
    expect(readCollectionOwnedTotals(fixtureData.user)).toEqual({ owned: 4, deckOwned: 4, binderOwned: 0 });
    assertCollectionConservation(fixtureData.user);
  });

  it("deletes an empty binder and refuses missing or stale targets without writes", () => {
    const collectionId = randomUUID();
    const sourceNamespace = `collection-${collectionId}`;
    const snapshotId = randomUUID();
    fixtureData.user.sqlite.transaction(() =>
      createEmptyNamedCollection(fixtureData.user.sqlite, {
        collectionId,
        sourceNamespace,
        snapshotId,
        displayName: "Empty binder",
        createdAt: ts,
      }),
    )();
    expect(activeLots(fixtureData.user, collectionId)).toEqual([]);
    // A failure after the head delete must roll the whole deletion back.
    fixtureData.user.sqlite.exec(`
      CREATE TEMP TRIGGER fail_binder_delete BEFORE DELETE ON named_collections
      BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END;
    `);
    expect(() => deleteBinder(collectionId, "Empty binder", snapshotId)).toThrowError(/injected delete failure/u);
    fixtureData.user.sqlite.exec("DROP TRIGGER fail_binder_delete");
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, collectionId)).toBeDefined();
    expect(activeHead(fixtureData.user, sourceNamespace)).toBe(snapshotId);
    expect(deleteBinder(collectionId, "Empty binder", snapshotId).state).toBe("retired");
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, collectionId)).toBeUndefined();

    const stale = importBinder("Stale binder", csv([{ quantity: 1, finish: "nonfoil", condition: "near_mint" }]));
    const staleHead = activeHead(fixtureData.user, stale.sourceNamespace);
    const before = {
      collection: getNamedCollectionIdentity(fixtureData.user.sqlite, stale.collectionId),
      head: staleHead,
      lots: activeLots(fixtureData.user, stale.collectionId),
    };
    expect(() => deleteBinder(stale.collectionId, "Wrong name", staleHead)).toThrowError(
      expect.objectContaining({ code: "named-collection-name-stale" }),
    );
    expect(() => deleteBinder(stale.collectionId, "Stale binder", randomUUID())).toThrowError(
      expect.objectContaining({ code: "named-collection-stale-head" }),
    );
    expect(getNamedCollectionIdentity(fixtureData.user.sqlite, stale.collectionId)).toEqual(before.collection);
    expect(activeHead(fixtureData.user, stale.sourceNamespace)).toBe(before.head);
    expect(activeLots(fixtureData.user, stale.collectionId)).toEqual(before.lots);

    expect(deleteBinder(stale.collectionId, "Stale binder", staleHead).state).toBe("retired");
    expect(() => deleteBinder(stale.collectionId, "Stale binder", staleHead)).toThrowError(
      expect.objectContaining({ code: "named-collection-not-found" }),
    );
  });

  it("moves exact facts in one transaction, conserves quantity and rolls back on injected failure", () => {
    const source = importBinder("Source", csv([{ quantity: 3, finish: "foil", condition: "near_mint" }]));
    const destination = importBinder("Destination", csv([{ quantity: 1, finish: "nonfoil", condition: "near_mint" }]));
    const sourceLot = activeLots(fixtureData.user, source.collectionId)[0]!;
    const beforeFacts = { ...sourceLot };
    const destinationHead = activeHead(fixtureData.user, destination.sourceNamespace);
    const moved = moveCollectionLots(fixtureData.user, {
      sourceCollectionId: source.collectionId,
      destinationCollectionId: destination.collectionId,
      moves: [{ lotId: sourceLot.id, quantity: 2 }],
      changedAt: ts,
      expectedSourceActiveSnapshotId: activeHead(fixtureData.user, source.sourceNamespace),
      expectedDestinationActiveSnapshotId: destinationHead,
    });
    expect(moved.moved).toHaveLength(1);
    const sourceLots = activeLots(fixtureData.user, source.collectionId);
    expect(sourceLots).toHaveLength(1);
    expect(sourceLots[0]).toMatchObject({
      quantity: 1,
      finish: beforeFacts.finish,
      condition: beforeFacts.condition,
      language: beforeFacts.language,
      printing_id: beforeFacts.printing_id,
      purchase_price_amount: beforeFacts.purchase_price_amount,
      purchase_price_currency: beforeFacts.purchase_price_currency,
      acquired_at: beforeFacts.acquired_at,
      created_at: beforeFacts.created_at,
    });
    const destinationLots = activeLots(fixtureData.user, destination.collectionId);
    expect(destinationLots).toHaveLength(2);
    expect(destinationLots.find((lot) => lot.id === moved.moved[0]!.newLotId)).toMatchObject({
      quantity: 2,
      finish: beforeFacts.finish,
      condition: beforeFacts.condition,
      language: beforeFacts.language,
      printing_id: beforeFacts.printing_id,
      purchase_price_amount: beforeFacts.purchase_price_amount,
      purchase_price_currency: beforeFacts.purchase_price_currency,
      acquired_at: beforeFacts.acquired_at,
      created_at: beforeFacts.created_at,
    });
    expect(readCollectionOwnedTotals(fixtureData.user)).toEqual({ owned: 4, deckOwned: 0, binderOwned: 4 });
    assertCollectionConservation(fixtureData.user);

    // Inject a failure after the source successor is written but before the
    // destination lot commits; the whole move must roll back.
    const sourceHead = activeHead(fixtureData.user, source.sourceNamespace);
    const sourceSnapshotCount = fixtureData.user.sqlite
      .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
      .pluck()
      .get(source.sourceNamespace);
    fixtureData.user.sqlite.exec(`
      CREATE TEMP TRIGGER fail_destination_lot BEFORE INSERT ON inventory_lots
      WHEN NEW.source_namespace = '${destination.sourceNamespace}'
      BEGIN SELECT RAISE(ABORT, 'injected move failure'); END;
    `);
    expect(() =>
      moveCollectionLots(fixtureData.user, {
        sourceCollectionId: source.collectionId,
        destinationCollectionId: destination.collectionId,
        moves: [{ lotId: sourceLots[0]!.id, quantity: 1 }],
        changedAt: ts,
        expectedSourceActiveSnapshotId: sourceHead,
        expectedDestinationActiveSnapshotId: activeHead(fixtureData.user, destination.sourceNamespace),
      }),
    ).toThrowError(/injected move failure/u);
    fixtureData.user.sqlite.exec("DROP TRIGGER fail_destination_lot");
    expect(activeHead(fixtureData.user, source.sourceNamespace)).toBe(sourceHead);
    expect(
      fixtureData.user.sqlite
        .prepare("SELECT count(*) FROM collection_snapshots WHERE source_namespace = ?")
        .pluck()
        .get(source.sourceNamespace),
    ).toBe(sourceSnapshotCount);
    expect(activeLots(fixtureData.user, source.collectionId)).toEqual(sourceLots);
    expect(readCollectionOwnedTotals(fixtureData.user)).toEqual({ owned: 4, deckOwned: 0, binderOwned: 4 });
    assertCollectionConservation(fixtureData.user);
  });
});
