import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  applyNamedCollectionLotCorrection,
  type CollectionStoreError,
  getCollectionReviewPage,
  getCurrentCollectionLots,
  undoCollectionSource,
} from "./collection-store.js";
import { openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { installNamedCollectionSchema } from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const at = "2026-12-01T10:00:00.000Z";
const correctedAt = "2026-12-01T12:00:00.000Z";

interface Fixture {
  user: ReturnType<typeof openDatabase>;
  imported: { collectionId: string; namespace: string; snapshotId: string; lotId: string; twinLotId: string };
  manual: { collectionId: string; namespace: string; snapshotId: string; lotId: string };
  deck: { collectionId: string; namespace: string; snapshotId: string; lotId: string };
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-lot-correction-"));
  const user = openDatabase(join(directory, "store.sqlite"));
  const db = user.sqlite;
  const ids = {
    imported: { collectionId: randomUUID(), namespace: `collection-${randomUUID()}`, snapshotId: randomUUID() },
    manual: { collectionId: randomUUID(), namespace: `collection-${randomUUID()}`, snapshotId: randomUUID() },
    deck: { collectionId: randomUUID(), namespace: `collection-${randomUUID()}`, snapshotId: randomUUID() },
    importedLot: randomUUID(),
    importedTwin: randomUUID(),
    manualLot: randomUUID(),
    deckLot: randomUUID(),
  };
  try {
    migrateDatabase(user);
    db.pragma("recursive_triggers=ON");
    db.transaction(() => {
      installNamedCollectionSchema(db);
      installRegisteredDeckSchema(db);
      db.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        INSERT INTO source_snapshots (
          id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status
        ) VALUES ('catalog', 'fixture', 'all-cards', '${at}', 'known',
          '${at}', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES ('10000000-0000-4000-8000-000000000001', 'Fixture Card A', 'normal', '[]', 1, 'catalog'),
            ('10000000-0000-4000-8000-000000000002', 'Fixture Card B', 'normal', '[]', 1, 'catalog');
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version,
          source_snapshot_id
        ) VALUES ('20000000-0000-4000-8000-000000000011', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card A', 'tst', 'Test Set', '1',
          'ja', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
          ('20000000-0000-4000-8000-000000000012', '10000000-0000-4000-8000-000000000001', 'known', 'Fixture Card A', 'tst', 'Test Set', '2',
          'en', '2026-01-01', 'known', 'rare', 'known', '["paper"]', 1, 'catalog'),
          ('20000000-0000-4000-8000-000000000013', '10000000-0000-4000-8000-000000000002', 'known', 'Fixture Card B', 'tst', 'Test Set', '3',
          'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
        INSERT INTO printing_finishes VALUES ('20000000-0000-4000-8000-000000000011', 'foil'), ('20000000-0000-4000-8000-000000000011', 'nonfoil'),
          ('20000000-0000-4000-8000-000000000012', 'nonfoil'), ('20000000-0000-4000-8000-000000000012', 'foil'), ('20000000-0000-4000-8000-000000000013', 'foil');
        INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
          VALUES ('batch-import', '${ids.imported.namespace}', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${at}', '${at}');
        INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
          VALUES ('batch-import', 1, '{"quantity":"3"}', 'matched', '{}'),
            ('batch-import', 2, '{"quantity":"3"}', 'matched', '{}');
      `);
      const addBinder = (
        binder: { collectionId: string; namespace: string; snapshotId: string },
        displayName: string,
        kinds: "import" | "manual",
      ) => {
        db.prepare("INSERT INTO collection_sources VALUES (?,?,?,?)").run(binder.namespace, kinds, at, at);
        db.prepare("INSERT INTO collection_snapshots VALUES (?,?,?,?,?,?)").run(
          binder.snapshotId,
          binder.namespace,
          null,
          kinds === "import" ? "batch-import" : null,
          kinds === "import" ? "import-replace" : "manual-edit",
          at,
        );
        db.prepare("INSERT INTO collection_source_heads VALUES (?,?)").run(binder.namespace, binder.snapshotId);
        db.prepare(
          "INSERT INTO named_collections(id,source_namespace,display_name,name_key,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        ).run(binder.collectionId, binder.namespace, displayName, displayName.toLowerCase(), at, at);
      };
      addBinder(ids.imported, "Imported binder", "import");
      addBinder(ids.manual, "Manual binder", "manual");
      addBinder(ids.deck, "Deck binder", "import");

      const insertLot = db.prepare(`
        INSERT INTO inventory_lots (
          id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, import_batch_id, import_row_ordinal,
          purchase_price_amount, purchase_price_currency, acquired_at, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const addLot = (
        binder: { namespace: string; snapshotId: string },
        id: string,
        kind: "import" | "manual",
        ordinal: number,
        overrides: { printingId?: string; finish?: string } = {},
      ) => {
        insertLot.run(
          id,
          "10000000-0000-4000-8000-000000000001",
          overrides.printingId ?? "20000000-0000-4000-8000-000000000011",
          overrides.finish ?? "foil",
          "near_mint",
          "ja",
          3,
          kind,
          binder.namespace,
          kind === "import" ? "batch-import" : null,
          kind === "import" ? ordinal : null,
          "4.5000",
          "USD",
          "2026-09-28T00:00:00.000Z",
          at,
        );
        db.prepare("INSERT INTO collection_snapshot_lots VALUES (?,?)").run(binder.snapshotId, id);
      };
      addLot(ids.imported, ids.importedLot, "import", 1);
      addLot(ids.imported, ids.importedTwin, "import", 2);
      addLot(ids.manual, ids.manualLot, "manual", 1, { finish: "nonfoil" });
      addLot(ids.deck, ids.deckLot, "import", 1);
      db.prepare("UPDATE inventory_lots SET signed = 1, altered = 0 WHERE id = ?").run(ids.importedLot);

      db.prepare("INSERT INTO decks VALUES ('deck-correction',?,0)").run(at);
      db.prepare(
        "INSERT INTO deck_versions (id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json) VALUES ('version-correction','deck-correction',1,NULL,?,'Deck','commander-paper-multiplayer','','{}')",
      ).run(at);
      db.prepare("INSERT INTO registered_decks VALUES ('deck-correction',?,?,'version-correction')").run(
        ids.deck.collectionId,
        at,
      );
    })();
    return {
      user,
      imported: {
        collectionId: ids.imported.collectionId,
        namespace: ids.imported.namespace,
        snapshotId: ids.imported.snapshotId,
        lotId: ids.importedLot,
        twinLotId: ids.importedTwin,
      },
      manual: {
        collectionId: ids.manual.collectionId,
        namespace: ids.manual.namespace,
        snapshotId: ids.manual.snapshotId,
        lotId: ids.manualLot,
      },
      deck: {
        collectionId: ids.deck.collectionId,
        namespace: ids.deck.namespace,
        snapshotId: ids.deck.snapshotId,
        lotId: ids.deckLot,
      },
      async close() {
        user.close();
        await rm(directory, { recursive: true, force: true });
      },
    };
  } catch (error) {
    user.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}

function lotFacts(user: Fixture["user"], lotId: string) {
  return user.sqlite
    .prepare(`
      SELECT oracle_id, printing_id, finish, condition, language, quantity, source_kind,
        source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
        purchase_price_currency, acquired_at, created_at, signed, altered, misprint
      FROM inventory_lots WHERE id = ?
    `)
    .get(lotId);
}

function lotFlags(user: Fixture["user"], lotId: string) {
  return user.sqlite.prepare("SELECT signed, altered, misprint FROM inventory_lots WHERE id = ?").get(lotId);
}

function snapshotState(user: Fixture["user"]) {
  return {
    heads: user.sqlite.prepare("SELECT * FROM collection_source_heads ORDER BY source_namespace").all(),
    snapshots: user.sqlite.prepare("SELECT * FROM collection_snapshots ORDER BY id").all(),
    members: user.sqlite.prepare("SELECT * FROM collection_snapshot_lots ORDER BY snapshot_id, inventory_lot_id").all(),
    lots: user.sqlite.prepare("SELECT * FROM inventory_lots ORDER BY id").all(),
  };
}

describe("named collection lot correction", () => {
  it("corrects an imported lot's printing and finish and keeps every other attribute and its provenance", async () => {
    const f = await fixture();
    try {
      const before = lotFacts(f.user, f.imported.lotId);
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil",
        expectedActiveSnapshotId: f.imported.snapshotId,
        correctedAt,
      });
      expect(result).toMatchObject({
        collectionId: f.imported.collectionId,
        previousSnapshotId: f.imported.snapshotId,
        replacedLotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil",
      });
      expect(result.lotId).not.toBe(f.imported.lotId);
      expect(lotFacts(f.user, result.lotId)).toEqual({
        ...before,
        printing_id: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil",
        created_at: correctedAt,
      });
      // The old lot and its membership stay in the predecessor; the new lot is
      // the only member replacing it in the successor.
      const previousMembers = f.user.sqlite
        .prepare(
          "SELECT inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ? ORDER BY inventory_lot_id",
        )
        .pluck()
        .all(f.imported.snapshotId);
      expect(previousMembers).toContain(f.imported.lotId);
      const active = getCurrentCollectionLots(f.user, f.imported.namespace);
      expect(active.map((lot) => lot.lotId).sort()).toEqual([result.lotId, f.imported.twinLotId].sort());
      expect(active.find((lot) => lot.lotId === result.lotId)).toMatchObject({
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil",
        quantity: 3,
        condition: "near_mint",
        language: "ja",
        purchasePriceAmount: "4.5000",
        acquiredAt: "2026-09-28T00:00:00.000Z",
      });
      const head = f.user.sqlite
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace = ?")
        .pluck()
        .get(f.imported.namespace);
      expect(head).toBe(result.snapshotId);
    } finally {
      await f.close();
    }
  });

  it("corrects a manual lot and undo restores the original through the snapshot chain", async () => {
    const f = await fixture();
    try {
      const before = lotFacts(f.user, f.manual.lotId);
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.manual.collectionId,
        lotId: f.manual.lotId,
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "foil",
        expectedActiveSnapshotId: f.manual.snapshotId,
        correctedAt,
      });
      expect(lotFacts(f.user, result.lotId)).toEqual({
        ...before,
        printing_id: "20000000-0000-4000-8000-000000000012",
        finish: "foil",
        created_at: correctedAt,
      });
      const undone = undoCollectionSource(f.user, f.manual.namespace, {
        expectedActiveSnapshotId: result.snapshotId,
        undoneAt: "2026-12-01T12:05:00.000Z",
      });
      expect(undone.toSnapshotId).toBe(f.manual.snapshotId);
      expect(getCurrentCollectionLots(f.user, f.manual.namespace)).toEqual([
        expect.objectContaining({
          lotId: f.manual.lotId,
          printingId: "20000000-0000-4000-8000-000000000011",
          finish: "nonfoil",
        }),
      ]);
      expect(lotFacts(f.user, f.manual.lotId)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("never merges a corrected lot with an identical one", async () => {
    const f = await fixture();
    try {
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000011",
        finish: "foil",
        expectedActiveSnapshotId: f.imported.snapshotId,
        correctedAt,
      });
      const active = getCurrentCollectionLots(f.user, f.imported.namespace);
      expect(active).toHaveLength(2);
      expect(active.map((lot) => lot.lotId)).toContain(result.lotId);
      expect(active.map((lot) => lot.lotId)).toContain(f.imported.twinLotId);
      expect(active.every((lot) => lot.quantity === 3)).toBe(true);
    } finally {
      await f.close();
    }
  });

  it.each([
    {
      name: "a stale binder head",
      options: (f: Fixture) => ({
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil" as const,
        expectedActiveSnapshotId: randomUUID(),
        signed: false,
        altered: true,
        misprint: true,
      }),
      message: /changed since preview/i,
    },
    {
      name: "a printing of another card",
      options: (f: Fixture) => ({
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000013",
        finish: "foil" as const,
        expectedActiveSnapshotId: f.imported.snapshotId,
      }),
      message: /resolve together|Oracle card/i,
    },
    {
      name: "a finish the printing does not support",
      options: (f: Fixture) => ({
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "etched" as const,
        expectedActiveSnapshotId: f.imported.snapshotId,
      }),
      message: /finish is not available/i,
    },
    {
      name: "an unknown lot",
      options: (f: Fixture) => ({
        collectionId: f.imported.collectionId,
        lotId: randomUUID(),
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil" as const,
        expectedActiveSnapshotId: f.imported.snapshotId,
      }),
      message: /not in the active source snapshot/i,
    },
    {
      name: "a registered deck's binder",
      options: (f: Fixture) => ({
        collectionId: f.deck.collectionId,
        lotId: f.deck.lotId,
        printingId: "20000000-0000-4000-8000-000000000012",
        finish: "nonfoil" as const,
        expectedActiveSnapshotId: f.deck.snapshotId,
        signed: false,
        altered: true,
        misprint: true,
      }),
      message: /Registered deck cards/i,
    },
  ])("refuses $name and writes nothing", async ({ options, message }) => {
    const f = await fixture();
    try {
      const before = snapshotState(f.user);
      expect(() => applyNamedCollectionLotCorrection(f.user, options(f))).toThrowError(
        expect.objectContaining<Partial<CollectionStoreError>>({ message: expect.stringMatching(message) }),
      );
      expect(snapshotState(f.user)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("edits quantity, condition, language, price and proxy together on an imported lot, keeping provenance", async () => {
    const f = await fixture();
    try {
      const before = lotFacts(f.user, f.imported.lotId);
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000011",
        finish: "foil",
        expectedActiveSnapshotId: f.imported.snapshotId,
        correctedAt,
        quantity: 1,
        condition: "poor",
        language: "en",
        purchasePrice: { amount: "9.99", currency: "EUR" },
        proxy: true,
        signed: false,
        altered: true,
        misprint: true,
      });
      expect(lotFacts(f.user, result.lotId)).toEqual({
        ...before,
        quantity: 1,
        condition: "poor",
        language: "en",
        purchase_price_amount: "9.99",
        purchase_price_currency: "EUR",
        signed: 0,
        altered: 1,
        misprint: 1,
        created_at: correctedAt,
      });
      expect(
        f.user.sqlite.prepare("SELECT merged_proxy_state FROM inventory_lots WHERE id = ?").pluck().get(result.lotId),
      ).toBe("true");
      // The twin stays separate and untouched: an edit never merges lots.
      expect(getCurrentCollectionLots(f.user, f.imported.namespace)).toHaveLength(2);
      expect(lotFacts(f.user, f.imported.twinLotId)).toMatchObject({ quantity: 3, condition: "near_mint" });
    } finally {
      await f.close();
    }
  });

  it("clears the purchase price with null and edits a manual lot; undo restores the original", async () => {
    const f = await fixture();
    try {
      const before = lotFacts(f.user, f.manual.lotId);
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.manual.collectionId,
        lotId: f.manual.lotId,
        printingId: "20000000-0000-4000-8000-000000000011",
        finish: "nonfoil",
        expectedActiveSnapshotId: f.manual.snapshotId,
        correctedAt,
        purchasePrice: null,
        quantity: 7,
      });
      expect(lotFacts(f.user, result.lotId)).toMatchObject({
        quantity: 7,
        purchase_price_amount: null,
        purchase_price_currency: null,
        condition: "near_mint",
      });
      undoCollectionSource(f.user, f.manual.namespace, { expectedActiveSnapshotId: result.snapshotId });
      expect(getCurrentCollectionLots(f.user, f.manual.namespace)[0]).toMatchObject({ lotId: f.manual.lotId });
      expect(lotFacts(f.user, f.manual.lotId)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("toggles signed, altered and misprint through one new lot and undo restores the original flags", async () => {
    const f = await fixture();
    try {
      expect(lotFlags(f.user, f.imported.lotId)).toEqual({ signed: 1, altered: 0, misprint: null });
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.imported.collectionId,
        lotId: f.imported.lotId,
        printingId: "20000000-0000-4000-8000-000000000011",
        finish: "foil",
        expectedActiveSnapshotId: f.imported.snapshotId,
        correctedAt,
        signed: false,
        altered: true,
        misprint: true,
      });
      expect(result.lotId).not.toBe(f.imported.lotId);
      expect(lotFlags(f.user, result.lotId)).toEqual({ signed: 0, altered: 1, misprint: 1 });
      undoCollectionSource(f.user, f.imported.namespace, { expectedActiveSnapshotId: result.snapshotId });
      expect(lotFlags(f.user, f.imported.lotId)).toEqual({ signed: 1, altered: 0, misprint: null });
    } finally {
      await f.close();
    }
  });

  it("saves a mark and a quantity together, and a quantity alone leaves unknown marks unknown", async () => {
    const f = await fixture();
    try {
      const edit = (lotId: string, expectedActiveSnapshotId: string, change: object) =>
        applyNamedCollectionLotCorrection(f.user, {
          collectionId: f.imported.collectionId,
          lotId,
          printingId: "20000000-0000-4000-8000-000000000011",
          finish: "foil",
          expectedActiveSnapshotId,
          ...change,
        });
      const quantityOnly = edit(f.imported.twinLotId, f.imported.snapshotId, { quantity: 2 });
      expect(lotFacts(f.user, quantityOnly.lotId)).toMatchObject({
        quantity: 2,
        signed: null,
        altered: null,
        misprint: null,
      });
      const both = edit(quantityOnly.lotId, quantityOnly.snapshotId, { quantity: 1, signed: true });
      expect(lotFacts(f.user, both.lotId)).toMatchObject({ quantity: 1, signed: 1, altered: null, misprint: null });
    } finally {
      await f.close();
    }
  });

  it("shows a mark that only the import row holds, until the lot itself says otherwise", async () => {
    const f = await fixture();
    try {
      f.user.sqlite
        .prepare("UPDATE import_rows SET raw_values_json = ? WHERE row_ordinal = 2")
        .run('{"signed":"TRUE","altered":"false","misprint":"maybe"}');
      const twin = (lotId: string) =>
        getCollectionReviewPage(f.user, f.imported.namespace, { limit: 10, offset: 0 }).items.find(
          (item) => item.lotId === lotId,
        );
      expect(twin(f.imported.twinLotId)).toMatchObject({ signed: true, altered: false, misprint: null });
      const result = applyNamedCollectionLotCorrection(f.user, {
        collectionId: f.imported.collectionId,
        lotId: f.imported.twinLotId,
        printingId: "20000000-0000-4000-8000-000000000011",
        finish: "foil",
        expectedActiveSnapshotId: f.imported.snapshotId,
        signed: false,
      });
      expect(twin(result.lotId)).toMatchObject({ signed: false, altered: false, misprint: null });
    } finally {
      await f.close();
    }
  });

  it.each([
    { name: "quantity 0", edit: { quantity: 0 } },
    { name: "a fractional quantity", edit: { quantity: 1.5 } },
    { name: "an unknown condition", edit: { condition: "pristine" } },
    { name: "an unknown language", edit: { language: "xx" } },
    { name: "a malformed price", edit: { purchasePrice: { amount: "abc", currency: "USD" } } },
  ])("refuses $name and writes nothing", async ({ edit }) => {
    const f = await fixture();
    try {
      const before = snapshotState(f.user);
      expect(() =>
        applyNamedCollectionLotCorrection(f.user, {
          collectionId: f.imported.collectionId,
          lotId: f.imported.lotId,
          printingId: "20000000-0000-4000-8000-000000000011",
          finish: "foil",
          expectedActiveSnapshotId: f.imported.snapshotId,
          ...edit,
        }),
      ).toThrowError(/must be|not a known|invalid/i);
      expect(snapshotState(f.user)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("refuses an edit against a stale head and writes nothing", async () => {
    const f = await fixture();
    try {
      const before = snapshotState(f.user);
      expect(() =>
        applyNamedCollectionLotCorrection(f.user, {
          collectionId: f.imported.collectionId,
          lotId: f.imported.lotId,
          printingId: "20000000-0000-4000-8000-000000000011",
          finish: "foil",
          expectedActiveSnapshotId: randomUUID(),
          quantity: 2,
        }),
      ).toThrowError(/changed since preview/i);
      expect(snapshotState(f.user)).toEqual(before);
    } finally {
      await f.close();
    }
  });
});
