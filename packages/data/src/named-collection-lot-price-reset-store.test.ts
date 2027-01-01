import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { runCatalogUserWrite } from "./catalog-user-write-context.js";
import { getCurrentCollectionLots, undoCollectionSource } from "./collection-store.js";
import { openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import {
  applyNamedCollectionLotPriceReset,
  lotPriceResetReviewHash,
  prepareNamedCollectionLotPriceResetForCatalogWrite,
  reviewNamedCollectionLotPriceReset,
} from "./named-collection-lot-price-reset-store.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";

const createdAt = "2026-11-29T05:00:00.000Z";
const acquiredAt = "2026-09-12T12:00:00.000Z";
const resetAt = "2026-11-29T06:00:00.000Z";

const makeBinder = (displayName: string) => ({
  displayName,
  collectionId: randomUUID(),
  sourceNamespace: `collection-${randomUUID()}`,
  snapshotId: randomUUID(),
  createdAt,
});

interface LotOverrides {
  oracleId?: string | null;
  printingId?: string | null;
  finish?: string | null;
  condition?: string;
  language?: string | null;
  quantity?: number;
  sourceKind?: "import" | "manual";
  importBatchId?: string | null;
  importRowOrdinal?: number | null;
  purchasePriceAmount?: string | null;
  purchasePriceCurrency?: string | null;
  acquiredAt?: string | null;
  mergedProxyState?: string | null;
  signed?: number | null;
  altered?: number | null;
  misprint?: number | null;
}

const lotColumns = [
  "oracle_id",
  "printing_id",
  "finish",
  "condition",
  "language",
  "quantity",
  "source_kind",
  "source_namespace",
  "import_batch_id",
  "import_row_ordinal",
  "acquired_at",
  "merged_proxy_state",
  "signed",
  "altered",
  "misprint",
] as const;

async function fixture(options: { extraLots?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-price-reset-"));
  const path = join(directory, "store.sqlite");
  const user = openDatabase(path);
  const db = user.sqlite;
  const source = makeBinder("Source binder");
  const foreign = makeBinder("Foreign binder");
  const deckBinder = makeBinder("Deck binder");
  const internalId = randomUUID();
  const internalNamespace = `deck-owned-${randomUUID()}`;
  const ids: Record<string, string> = {};
  let addToBinder: ((binder: typeof source, id: string, overrides?: LotOverrides) => void) | undefined;
  try {
    migrateDatabase(user);
    db.pragma("recursive_triggers=ON");
    db.transaction(() => {
      db.exec(`
        CREATE TABLE catalog_reference_control(
          id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL
        );
        INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
      `);
      installNamedCollectionSchema(db);
      installRegisteredDeckSchema(db);
      createEmptyNamedCollection(db, source);
      createEmptyNamedCollection(db, foreign);
      createEmptyNamedCollection(db, deckBinder);
      db.prepare("UPDATE collection_sources SET source_kind='import' WHERE namespace=?").run(source.sourceNamespace);
      db.exec(`
        INSERT INTO source_snapshots (
          id, provider, feed, provider_updated_at, provider_updated_state,
          retrieved_at, content_sha256, source_schema, status
        ) VALUES ('catalog', 'fixture', 'all-cards', '${createdAt}', 'known',
          '${createdAt}', '${"a".repeat(64)}', 'fixture-v1', 'active');
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES ('oracle-a', 'Fixture Card A', 'normal', '[]', 1, 'catalog'),
            ('oracle-b', 'Fixture Card B', 'normal', '[]', 1, 'catalog');
        INSERT INTO printings (
          printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
          language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version,
          source_snapshot_id
        ) VALUES ('printing-a', 'oracle-a', 'known', 'Fixture Card A', 'tst', 'Test Set', '1',
          'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog'),
          ('printing-b', 'oracle-b', 'known', 'Fixture Card B', 'tst', 'Test Set', '2',
          'en', '2026-01-01', 'known', 'common', 'known', '["paper"]', 1, 'catalog');
        INSERT INTO printing_finishes VALUES ('printing-a', 'foil'), ('printing-a', 'nonfoil'),
          ('printing-a', 'etched'), ('printing-b', 'foil'), ('printing-b', 'nonfoil');
        INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at)
          VALUES ('batch-manabox', '${source.sourceNamespace}', '${"b".repeat(64)}', 'fixture-manabox', 'applied', '${createdAt}');
        INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
          VALUES ('batch-manabox', 1, '{"proxy":"true","format":"manabox","signed":"true"}', 'matched', '{}');
        INSERT INTO decks (id, created_at) VALUES ('deck', '${createdAt}');
        INSERT INTO deck_versions (id, deck_id, revision, created_at, title, format, notes, preferences_json)
          VALUES ('version', 'deck', 1, '${createdAt}', 'Registered deck', 'commander-paper-multiplayer', '', '{}');
        INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
          VALUES ('deck', '${deckBinder.collectionId}', '${createdAt}', 'version');
        INSERT INTO collection_sources(namespace, source_kind, created_at, updated_at)
          VALUES ('${internalNamespace}', 'manual', '${createdAt}', '${createdAt}');
        INSERT INTO named_collections(id, source_namespace, display_name, name_key, created_at, updated_at)
          VALUES ('${internalId}', '${internalNamespace}', 'Internal binder', 'internal binder', '${createdAt}', '${createdAt}');
      `);
      const insertObservation = db.prepare(`
        INSERT INTO price_observations (
          printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
          provider, basis, availability_state, availability_reason, observed_at, source_snapshot_id
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, 'unknown', 'not-provided', ?, 'catalog')
      `);
      const observe = (
        printingId: string,
        finish: string,
        amount: string | null,
        options: { currency?: string; provider?: string; basis?: string; at?: string } = {},
      ) =>
        insertObservation.run(
          printingId,
          finish,
          options.currency ?? "USD",
          amount,
          amount === null ? "unknown" : "known",
          amount === null ? "not-provided" : null,
          options.provider ?? "scryfall",
          options.basis ?? "daily-estimate",
          options.at ?? "2026-10-10T00:00:00.000Z",
        );
      observe("printing-a", "nonfoil", "2.5000");
      observe("printing-a", "foil", "12.3400");
      observe("printing-a", "etched", "7.0000");
      observe("printing-b", "nonfoil", "0.00");
      // Higher-priority-looking observations for the wrong finish/currency/provider never apply.
      observe("printing-a", "nonfoil", "99.00", { currency: "EUR" });
      observe("printing-a", "foil", "99.00", { provider: "other" });
      observe("printing-a", "etched", "99.00", { basis: "retail-ask" });

      const insertLot = db.prepare(`
        INSERT INTO inventory_lots (
          id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, import_batch_id, import_row_ordinal,
          purchase_price_amount, purchase_price_currency, acquired_at, created_at,
          merged_proxy_state, signed, altered, misprint
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertMember = db.prepare("INSERT INTO collection_snapshot_lots VALUES (?, ?)");
      const addLot = (binder: typeof source, id: string, overrides: LotOverrides = {}) => {
        const value = {
          oracleId: "oracle-a",
          printingId: "printing-a",
          finish: "nonfoil",
          condition: "near_mint",
          language: "en",
          quantity: 1,
          sourceKind: "manual" as const,
          importBatchId: null as string | null,
          importRowOrdinal: null as number | null,
          purchasePriceAmount: "1.00",
          purchasePriceCurrency: "USD",
          acquiredAt,
          mergedProxyState: "true" as string | null,
          signed: 0 as number | null,
          altered: 1 as number | null,
          misprint: 0 as number | null,
          ...overrides,
        };
        insertLot.run(
          id,
          value.oracleId,
          value.printingId,
          value.finish,
          value.condition,
          value.language,
          value.quantity,
          value.sourceKind,
          binder.sourceNamespace,
          value.importBatchId,
          value.importRowOrdinal,
          value.purchasePriceAmount,
          value.purchasePriceCurrency,
          value.acquiredAt,
          createdAt,
          value.mergedProxyState,
          value.signed,
          value.altered,
          value.misprint,
        );
        insertMember.run(binder.snapshotId, id);
      };
      addToBinder = addLot;

      ids.aNonfoil = randomUUID();
      ids.aFoil = randomUUID();
      ids.aEtched = randomUUID();
      ids.bZero = randomUUID();
      ids.noFinish = randomUUID();
      ids.noPrice = randomUUID();
      ids.foreign = randomUUID();
      addLot(source, ids.aNonfoil, {
        sourceKind: "import",
        importBatchId: "batch-manabox",
        importRowOrdinal: 1,
        language: "ja",
        condition: "lightly_played",
        quantity: 2,
        signed: 1,
        altered: 0,
        misprint: 1,
      });
      addLot(source, ids.aFoil, { finish: "foil", purchasePriceAmount: "12.3400", quantity: 1 });
      addLot(source, ids.aEtched, {
        finish: "etched",
        language: "de",
        purchasePriceAmount: null,
        purchasePriceCurrency: null,
        quantity: 3,
      });
      addLot(source, ids.bZero, {
        oracleId: "oracle-b",
        printingId: "printing-b",
        condition: "good",
        purchasePriceAmount: "5.00",
      });
      addLot(source, ids.noFinish, { finish: null, purchasePriceAmount: "4.00", quantity: 1 });
      addLot(source, ids.noPrice, {
        oracleId: "oracle-b",
        printingId: "printing-b",
        finish: "foil",
        purchasePriceAmount: "8.00",
        quantity: 2,
      });
      addLot(foreign, ids.foreign, { purchasePriceAmount: "99.00", quantity: 5 });
      for (let index = 0; index < (options.extraLots ?? 0); index += 1) {
        ids[`extra${index}`] = randomUUID();
        addLot(source, ids[`extra${index}`]!, { finish: "foil", purchasePriceAmount: "1.00" });
      }
    })();
    const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    const review = (mode: "today" | "clear", collectionId = source.collectionId) =>
      reviewNamedCollectionLotPriceReset(user, collectionId, mode);
    const apply = (
      mode: "today" | "clear",
      reviewed = review(mode),
      overrides: Partial<{ expectedActiveSnapshotId: string; expectedReviewHash: string }> = {},
    ) =>
      applyNamedCollectionLotPriceReset(user, {
        collectionId: source.collectionId,
        mode,
        expectedActiveSnapshotId: reviewed.activeSnapshotId,
        expectedReviewHash: lotPriceResetReviewHash(reviewed),
        resetAt,
        ...overrides,
      });
    return {
      user,
      db,
      catalog,
      source,
      foreign,
      deckBinder,
      internalId,
      internalNamespace,
      ids,
      addLot: (overrides: LotOverrides = {}, id: string = randomUUID()) => {
        addToBinder!(source, id, overrides);
        return id;
      },
      review,
      apply,
      async close() {
        catalog.close();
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

function snapshotSummary(db: ReturnType<typeof openDatabase>["sqlite"], snapshotId: string) {
  return db
    .prepare(`
      SELECT count(*) AS lots, coalesce(sum(lot.quantity), 0) AS quantity
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ?
    `)
    .get(snapshotId) as { lots: number; quantity: number };
}

function snapshotRows(db: ReturnType<typeof openDatabase>["sqlite"], snapshotId: string) {
  return db
    .prepare(`
      SELECT lot.*
      FROM collection_snapshot_lots member
      JOIN inventory_lots lot ON lot.id = member.inventory_lot_id
      WHERE member.snapshot_id = ?
      ORDER BY lot.id
    `)
    .all(snapshotId) as Array<Record<string, unknown>>;
}

describe("named collection lot paid price reset", () => {
  it("previews today's nonfoil, foil and etched prices without touching data", async () => {
    const f = await fixture();
    try {
      const before = snapshotRows(f.db, f.source.snapshotId);
      const review = f.review("today");
      expect(review).toMatchObject({
        collectionId: f.source.collectionId,
        displayName: "Source binder",
        activeSnapshotId: f.source.snapshotId,
        mode: "today",
        changedLots: 3,
        changedCopies: 6,
        alreadySameCopies: 1,
        withoutPriceCopies: 3,
        totalBefore: "39.34",
        totalAfter: "58.34",
      });
      expect(
        review.lots.map(({ lotId, quantity, targetAmount, targetCurrency }) => ({
          lotId,
          quantity,
          targetAmount,
          targetCurrency,
        })),
      ).toEqual(
        [
          { lotId: f.ids.aNonfoil, quantity: 2, targetAmount: "2.5", targetCurrency: "USD" },
          { lotId: f.ids.aEtched, quantity: 3, targetAmount: "7", targetCurrency: "USD" },
          { lotId: f.ids.bZero, quantity: 1, targetAmount: "0", targetCurrency: "USD" },
        ].sort((left, right) => left.lotId.localeCompare(right.lotId)),
      );
      expect(Object.isFrozen(review)).toBe(true);
      expect(Object.isFrozen(review.lots)).toBe(true);
      expect(snapshotRows(f.db, f.source.snapshotId)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("applies today's prices, preserves every other column, and stays undoable", async () => {
    const f = await fixture();
    try {
      const review = f.review("today");
      const beforeSummary = snapshotSummary(f.db, f.source.snapshotId);
      const oldRows = snapshotRows(f.db, f.source.snapshotId);
      const foreignBefore = snapshotRows(f.db, f.foreign.snapshotId);
      const result = f.apply("today", review);
      expect(result).toMatchObject({
        collectionId: f.source.collectionId,
        previousSnapshotId: f.source.snapshotId,
        changedLots: 3,
        changedCopies: 6,
        timestamp: resetAt,
      });
      expect(snapshotSummary(f.db, result.snapshotId)).toEqual(beforeSummary);
      const activeId = f.db
        .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
        .pluck()
        .get(f.source.sourceNamespace);
      expect(activeId).toBe(result.snapshotId);
      expect(snapshotRows(f.db, f.foreign.snapshotId)).toEqual(foreignBefore);
      expect(getCurrentCollectionLots(f.user, f.foreign.sourceNamespace)).toHaveLength(1);

      const newRows = snapshotRows(f.db, result.snapshotId);
      const oldById = new Map(oldRows.map((row) => [row.id as string, row]));
      const changedTargets = new Map([
        [f.ids.aNonfoil, "2.5"],
        [f.ids.aEtched, "7"],
        [f.ids.bZero, "0"],
      ]);
      for (const newRow of newRows) {
        const oldRow = oldById.get(newRow.id as string);
        if (oldRow) continue;
        const match = oldRows.find(
          (old) => changedTargets.has(old.id as string) && lotColumns.every((column) => old[column] === newRow[column]),
        );
        expect(match, "replacement lot must match a changed source lot").toBeTruthy();
        expect(newRow.purchase_price_amount).toBe(changedTargets.get(match!.id as string));
        expect(newRow.purchase_price_currency).toBe("USD");
        expect(newRow.created_at).toBe(resetAt);
        expect(newRow.id).not.toBe(match!.id);
      }
      for (const changedId of changedTargets.keys()) expect(newRows.some((row) => row.id === changedId)).toBe(false);

      const unchanged = newRows.find((row) => row.id === f.ids.noPrice)!;
      expect(unchanged.purchase_price_amount).toBe("8.00");
      expect(unchanged.purchase_price_currency).toBe("USD");
      expect(newRows.find((row) => row.id === f.ids.aFoil)!.purchase_price_amount).toBe("12.3400");

      // The previous snapshot keeps the original lots so the ordinary undo restores prices.
      expect(snapshotRows(f.db, f.source.snapshotId)).toEqual(oldRows);
      undoCollectionSource(f.user, f.source.sourceNamespace, {
        expectedActiveSnapshotId: result.snapshotId,
        undoneAt: resetAt,
      });
      expect(snapshotRows(f.db, f.source.snapshotId)).toEqual(oldRows);
    } finally {
      await f.close();
    }
  });

  it("clears paid prices, counts already-empty copies, and keeps totals exact", async () => {
    const f = await fixture();
    try {
      const review = f.review("clear");
      expect(review).toMatchObject({
        mode: "clear",
        changedLots: 5,
        changedCopies: 7,
        alreadySameCopies: 3,
        withoutPriceCopies: 0,
        totalBefore: "39.34",
        totalAfter: "0",
      });
      const before = snapshotSummary(f.db, f.source.snapshotId);
      const result = f.apply("clear", review);
      expect(snapshotSummary(f.db, result.snapshotId)).toEqual(before);
      const rows = snapshotRows(f.db, result.snapshotId);
      for (const row of rows) {
        if (row.id === f.ids.aEtched) {
          expect(row.purchase_price_amount).toBeNull();
          expect(row.purchase_price_currency).toBeNull();
        }
      }
      expect(rows.filter((row) => row.purchase_price_amount !== null)).toHaveLength(0);
      expect(f.review("clear")).toMatchObject({
        changedLots: 0,
        changedCopies: 0,
        alreadySameCopies: 10,
        withoutPriceCopies: 0,
        totalBefore: "0",
        totalAfter: "0",
      });
    } finally {
      await f.close();
    }
  });

  it("leaves both totals out when any paid price uses another currency", async () => {
    const f = await fixture();
    try {
      f.addLot({ purchasePriceAmount: "4.00", purchasePriceCurrency: "CAD" });
      const today = f.review("today");
      expect(today.totalBefore).toBeNull();
      expect(today.totalAfter).toBeNull();
      const clear = f.review("clear");
      expect(clear.totalBefore).toBeNull();
      expect(clear.totalAfter).toBeNull();
    } finally {
      await f.close();
    }
  });

  it("refuses registered-deck and internal binders with the merge errors", async () => {
    const f = await fixture();
    try {
      expect(() => f.review("today", f.deckBinder.collectionId)).toThrow(
        expect.objectContaining({ code: "named-collection-registered-deck" }),
      );
      expect(() => f.review("clear", f.internalId)).toThrow(
        expect.objectContaining({ code: "named-collection-internal-protected" }),
      );
    } finally {
      await f.close();
    }
  });

  it("refuses a stale review when the binder or a price changed, writing nothing", async () => {
    const f = await fixture();
    try {
      const review = f.review("today");
      const before = snapshotRows(f.db, f.source.snapshotId);
      f.db
        .prepare(
          "UPDATE price_observations SET amount_text='8.0000' WHERE printing_id='printing-a' AND finish='nonfoil'",
        )
        .run();
      const snapshots = f.db.prepare("SELECT count(*) FROM collection_snapshots").pluck().get();
      expect(() => f.apply("today", review)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-stale" }),
      );
      expect(f.db.prepare("SELECT count(*) FROM collection_snapshots").pluck().get()).toBe(snapshots);
      expect(snapshotRows(f.db, f.source.snapshotId)).toEqual(before);
      // Restore the price and prove a binder change is refused too.
      f.db
        .prepare(
          "UPDATE price_observations SET amount_text='2.5000' WHERE printing_id='printing-a' AND finish='nonfoil'",
        )
        .run();
      const fresh = f.review("today");
      f.db.prepare("UPDATE inventory_lots SET condition='good' WHERE id=?").run(f.ids.aNonfoil);
      expect(() => f.apply("today", fresh)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-stale" }),
      );
    } finally {
      await f.close();
    }
  });

  it("refuses apply with nothing to change and writes no snapshot", async () => {
    const f = await fixture();
    try {
      f.db
        .prepare(
          "UPDATE inventory_lots SET purchase_price_amount=NULL, purchase_price_currency=NULL WHERE source_namespace=?",
        )
        .run(f.source.sourceNamespace);
      const review = f.review("clear");
      expect(review).toMatchObject({ changedLots: 0, changedCopies: 0, alreadySameCopies: 10 });
      const snapshots = f.db.prepare("SELECT count(*) FROM collection_snapshots").pluck().get();
      expect(() => f.apply("clear", review)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-invalid" }),
      );
      expect(f.db.prepare("SELECT count(*) FROM collection_snapshots").pluck().get()).toBe(snapshots);
    } finally {
      await f.close();
    }
  });

  it("prepares a catalog-bound write without changing an unrelated binder", async () => {
    const f = await fixture();
    try {
      const review = f.review("today");
      const plan = prepareNamedCollectionLotPriceResetForCatalogWrite(f.catalog, {
        collectionId: f.source.collectionId,
        mode: "today",
        expectedActiveSnapshotId: review.activeSnapshotId,
        expectedReviewHash: lotPriceResetReviewHash(review),
        resetAt,
      });
      expect(plan.reviewed).toEqual(review);
      const foreignBefore = snapshotRows(f.db, f.foreign.snapshotId);
      const result = f.db
        .transaction(() => runCatalogUserWrite(f.user, f.catalog, () => plan.apply(f.user)))
        .immediate();
      expect(result.changedCopies).toBe(6);
      expect(snapshotRows(f.db, f.foreign.snapshotId)).toEqual(foreignBefore);
    } finally {
      await f.close();
    }
  });

  it("previews a 12,000-copy binder under two seconds with one lookup per printing and finish", async () => {
    const f = await fixture({ extraLots: 12_000 });
    try {
      const started = performance.now();
      const review = f.review("today");
      const elapsed = performance.now() - started;
      expect(review.changedCopies).toBe(12_006);
      expect(elapsed).toBeLessThan(2_000);
    } finally {
      await f.close();
    }
  });
});
