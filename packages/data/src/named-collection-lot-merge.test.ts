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
  applyNamedCollectionLotMerge,
  type NamedCollectionLotMergeSelection,
  prepareNamedCollectionLotMergeForCatalogWrite,
  reviewNamedCollectionLotMerge,
} from "./named-collection-lot-merge-store.js";
import { createEmptyNamedCollection, installNamedCollectionSchema } from "./named-collection-schema.js";

const createdAt = "2026-11-29T05:00:00.000Z";
const mergedAt = "2026-11-29T06:00:00.000Z";
const acquiredAt = "2026-09-12T12:00:00.000Z";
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
}

async function fixture(options: { extraManualLots?: number } = {}) {
  const directory = await mkdtemp(join(tmpdir(), "mtg-lot-merge-"));
  const path = join(directory, "store.sqlite");
  const user = openDatabase(path);
  const db = user.sqlite;
  const source = makeBinder("Source binder");
  const foreign = makeBinder("Foreign binder");
  const lots = {
    a1: randomUUID(),
    a2: randomUUID(),
    a3: randomUUID(),
    b1: randomUUID(),
    b2: randomUUID(),
    c1: randomUUID(),
    d1: randomUUID(),
    e1: randomUUID(),
    f1: randomUUID(),
    f2: randomUUID(),
    g1: randomUUID(),
    g2: randomUUID(),
    h1: randomUUID(),
    i1: randomUUID(),
    foreign: randomUUID(),
  };
  let addLotToSource: ((id: string, overrides?: LotOverrides) => void) | undefined;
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
      createEmptyNamedCollection(db, source);
      createEmptyNamedCollection(db, foreign);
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
          ('printing-b', 'foil'), ('printing-b', 'nonfoil');
        INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at)
          VALUES ('batch-manabox', '${source.sourceNamespace}', '${"b".repeat(64)}', 'fixture-manabox', 'applied', '${createdAt}'),
            ('batch-generic', '${source.sourceNamespace}', '${"c".repeat(64)}', 'fixture-generic', 'applied', '${createdAt}');
        INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
          VALUES ('batch-manabox', 1, '{"proxy":"true","format":"manabox"}', 'matched', '{}'),
            ('batch-manabox', 2, '{"proxy":"false"}', 'matched', '{}'),
            ('batch-generic', 1, '{"proxy":"TrUe","format":"generic"}', 'matched', '{}');
      `);

      const insertLot = db.prepare(`
        INSERT INTO inventory_lots (
          id, oracle_id, printing_id, finish, condition, language, quantity,
          source_kind, source_namespace, import_batch_id, import_row_ordinal,
          purchase_price_amount, purchase_price_currency, acquired_at, created_at, merged_proxy_state
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertMember = db.prepare("INSERT INTO collection_snapshot_lots VALUES (?, ?)");
      const addLot = (binder: typeof source, id: string, overrides: LotOverrides = {}) => {
        const value = {
          oracleId: "oracle-a",
          printingId: "printing-a",
          finish: "foil",
          condition: "near_mint",
          language: "en",
          quantity: 1,
          sourceKind: "manual" as const,
          importBatchId: null as string | null,
          importRowOrdinal: null as number | null,
          purchasePriceAmount: "12.3400",
          purchasePriceCurrency: "USD",
          acquiredAt,
          mergedProxyState: null as string | null,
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
        );
        insertMember.run(binder.snapshotId, id);
      };
      addLotToSource = (id, overrides) => addLot(source, id, overrides);
      const imported = { sourceKind: "import" as const, importBatchId: "batch-manabox", importRowOrdinal: 1 };

      // Two source formats and a prior merged/manual copy agree after normalization.
      addLot(source, lots.a1, { ...imported, quantity: 2 });
      addLot(source, lots.a2, {
        sourceKind: "import",
        importBatchId: "batch-generic",
        importRowOrdinal: 1,
        quantity: 3,
        purchasePriceAmount: "12.34",
        acquiredAt: "2026-09-12T07:00:00.000-05:00",
      });
      addLot(source, lots.a3, { mergedProxyState: "true" });
      addLot(source, lots.b1, {
        ...imported,
        importBatchId: "batch-manabox",
        importRowOrdinal: 2,
      });
      addLot(source, lots.b2, { mergedProxyState: "false" });
      addLot(source, lots.c1, { ...imported, condition: "lightly_played", mergedProxyState: "true" });
      addLot(source, lots.d1, { ...imported, language: "ja", mergedProxyState: "true" });
      addLot(source, lots.e1, { ...imported, purchasePriceCurrency: "CAD", mergedProxyState: "true" });
      addLot(source, lots.f1, {
        ...imported,
        oracleId: "oracle-b",
        printingId: "printing-b",
        mergedProxyState: "true",
      });
      addLot(source, lots.f2, {
        ...imported,
        oracleId: "oracle-b",
        printingId: "printing-b",
        mergedProxyState: "true",
      });
      // Stored Oracle alone is not a verified printing identity.
      addLot(source, lots.g1, { ...imported, printingId: null });
      addLot(source, lots.g2, { ...imported, printingId: null });
      addLot(source, lots.h1, { ...imported, finish: "nonfoil", mergedProxyState: "true" });
      addLot(source, lots.i1, { ...imported, purchasePriceAmount: "12.34", mergedProxyState: "true" });
      for (let index = 0; index < (options.extraManualLots ?? 0); index += 1)
        addLot(source, randomUUID(), { mergedProxyState: "true" });
      addLot(foreign, lots.foreign, { mergedProxyState: "true" });
    })();
    const catalog = openDatabase(path, { readonly: true, fileMustExist: true });
    Object.defineProperty(catalog, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    return {
      user,
      db,
      catalog,
      source,
      foreign,
      lots,
      addLot: (overrides: LotOverrides = {}, id: string = randomUUID()) => {
        addLotToSource!(id, overrides);
        return id;
      },
      review: () => reviewNamedCollectionLotMerge(user, source.collectionId),
      apply: (groups: readonly NamedCollectionLotMergeSelection[], expectedActiveSnapshotId: string) =>
        applyNamedCollectionLotMerge(user, {
          collectionId: source.collectionId,
          expectedActiveSnapshotId,
          groups,
          mergedAt,
        }),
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

const tables = [
  "collection_source_heads",
  "collection_sources",
  "collection_snapshots",
  "collection_snapshot_lots",
  "inventory_lots",
  "import_batches",
  "import_rows",
  "named_collections",
  "catalog_reference_control",
] as const;

function databaseState(db: ReturnType<typeof openDatabase>["sqlite"]) {
  return Object.fromEntries(tables.map((table) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()]));
}

function activeLotIds(f: Awaited<ReturnType<typeof fixture>>): string[] {
  return getCurrentCollectionLots(f.user, f.source.sourceNamespace)
    .map((lot) => lot.lotId)
    .sort();
}

describe("named collection lot merge", () => {
  it("previews only fully verified exact normalized groups with stable identities", async () => {
    const f = await fixture();
    try {
      const before = databaseState(f.db);
      const review = f.review();
      expect(review).toMatchObject({
        collectionId: f.source.collectionId,
        displayName: "Source binder",
        activeSnapshotId: f.source.snapshotId,
      });
      expect(review.groups).toHaveLength(3);
      const trueGroup = review.groups.find(
        (group) => group.printingId === "printing-a" && group.mergedProxyState === "true",
      )!;
      expect(trueGroup).toMatchObject({
        quantity: 7,
        displayName: "Fixture Card A",
        oracleId: "oracle-a",
        finish: "foil",
        condition: "near_mint",
        language: "en",
        purchasePriceAmount: "12.34",
        purchasePriceCurrency: "USD",
        acquiredAt,
        mergedProxyState: "true",
      });
      expect(trueGroup.lotIds).toEqual([f.lots.a1, f.lots.a2, f.lots.a3, f.lots.i1].sort());
      expect(review.groups.find((group) => group.mergedProxyState === "false")).toMatchObject({
        quantity: 2,
        displayName: "Fixture Card A",
      });
      expect(review.groups.find((group) => group.printingId === "printing-b")).toMatchObject({
        quantity: 2,
        displayName: "Fixture Card B",
      });
      const grouped = new Set(review.groups.flatMap((group) => group.lotIds));
      for (const lotId of [f.lots.c1, f.lots.d1, f.lots.e1, f.lots.g1, f.lots.g2, f.lots.h1])
        expect(grouped.has(lotId)).toBe(false);
      expect(grouped.has(f.lots.foreign)).toBe(false);

      expect(f.review().groups).toEqual(review.groups);
      expect(Object.isFrozen(review)).toBe(true);
      expect(Object.isFrozen(review.groups)).toBe(true);
      expect(Object.isFrozen(trueGroup)).toBe(true);
      expect(Object.isFrozen(trueGroup.lotIds)).toBe(true);
      expect(databaseState(f.db)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("merges only exact weighted averages and preserves ineligible lots", async () => {
    const f = await fixture();
    try {
      const thirds = ["1", "1", "2"].map((purchasePriceAmount) => f.addLot({ condition: "good", purchasePriceAmount }));
      const precision = ["0", "0.00000001"].map((purchasePriceAmount) =>
        f.addLot({ condition: "excellent", purchasePriceAmount }),
      );
      const quarters = ["0.29", "1", "1", "2"].map((purchasePriceAmount) =>
        f.addLot({ condition: "mint", purchasePriceAmount }),
      );
      const tie = ["1.00", "1.01"].map((purchasePriceAmount) => f.addLot({ condition: "poor", purchasePriceAmount }));
      const weighted = [
        f.addLot({ condition: "played", quantity: 3, purchasePriceAmount: "1" }),
        f.addLot({ condition: "played", quantity: 1, purchasePriceAmount: "2" }),
      ];
      const review = f.review();
      const groupFor = (lotId: string) => review.groups.find((group) => group.lotIds.includes(lotId));
      expect(groupFor(thirds[0]!)).toBeUndefined();
      expect(groupFor(precision[0]!)).toBeUndefined();
      expect(groupFor(quarters[0]!)).toMatchObject({ quantity: 4, purchasePriceAmount: "1.0725" });
      expect(groupFor(tie[0]!)).toMatchObject({ lotIds: [...tie].sort(), quantity: 2, purchasePriceAmount: "1.005" });
      expect(groupFor(weighted[0]!)).toMatchObject({ quantity: 4, purchasePriceAmount: "1.25" });

      const selected = [groupFor(quarters[0]!)!, groupFor(tie[0]!)!, groupFor(weighted[0]!)!];
      const result = f.apply(selected, review.activeSnapshotId);
      for (const [index, expected] of ["1.0725", "1.005", "1.25"].entries()) {
        expect(
          f.db
            .prepare("SELECT purchase_price_amount FROM inventory_lots WHERE id=?")
            .pluck()
            .get(result.groups[index]!.mergedLotId),
        ).toBe(expected);
      }
      expect(activeLotIds(f)).toEqual(expect.arrayContaining([...thirds, ...precision]));
    } finally {
      await f.close();
    }
  });

  it("keeps the earliest acquisition date and writes it to the merged lot", async () => {
    const f = await fixture();
    try {
      const [laterId, earlierId] = [randomUUID(), randomUUID()].sort();
      const later = f.addLot({ condition: "played", acquiredAt: "2026-01-15T00:00:00.1239Z" }, laterId);
      const earlier = f.addLot({ condition: "played", acquiredAt: "2026-01-14T19:00:00.1231-05:00" }, earlierId);
      const review = f.review();
      const group = review.groups.find((candidate) => candidate.lotIds.includes(later))!;
      expect(group).toMatchObject({
        lotIds: [later, earlier].sort(),
        acquiredAt: "2026-01-15T00:00:00.1231Z",
      });
      const applied = f.apply([group], review.activeSnapshotId);
      expect(
        f.db.prepare("SELECT acquired_at FROM inventory_lots WHERE id=?").pluck().get(applied.groups[0]!.mergedLotId),
      ).toBe("2026-01-15T00:00:00.1231Z");
    } finally {
      await f.close();
    }
  });

  it("does not merge a known price or date with an unknown one", async () => {
    const f = await fixture();
    try {
      const priced = f.addLot({ finish: "nonfoil", purchasePriceAmount: "2.00" });
      const unknownPrices = [
        f.addLot({ finish: "nonfoil", purchasePriceAmount: null, purchasePriceCurrency: null }),
        f.addLot({ finish: "nonfoil", purchasePriceAmount: null, purchasePriceCurrency: null }),
      ];
      const dated = f.addLot({ language: "de", purchasePriceAmount: "3.00" });
      const unknownDates = [
        f.addLot({ language: "de", purchasePriceAmount: "3.00", acquiredAt: null }),
        f.addLot({ language: "de", purchasePriceAmount: "3.00", acquiredAt: null }),
      ];
      const groups = f.review().groups;
      expect(groups.some((group) => group.lotIds.includes(priced))).toBe(false);
      expect(groups.find((group) => group.lotIds.includes(unknownPrices[0]!))).toMatchObject({
        lotIds: [...unknownPrices].sort(),
        purchasePriceAmount: null,
        acquiredAt,
      });
      expect(groups.some((group) => group.lotIds.includes(dated))).toBe(false);
      expect(groups.find((group) => group.lotIds.includes(unknownDates[0]!))).toMatchObject({
        lotIds: [...unknownDates].sort(),
        purchasePriceAmount: "3",
        acquiredAt: null,
      });
    } finally {
      await f.close();
    }
  });

  it("keeps differing purchase currencies apart", async () => {
    const f = await fixture();
    try {
      const usd = [
        f.addLot({ language: "fr", purchasePriceAmount: "1.00" }),
        f.addLot({ language: "fr", purchasePriceAmount: "2.00" }),
      ];
      const cad = [
        f.addLot({ language: "fr", purchasePriceCurrency: "CAD", purchasePriceAmount: "1.00" }),
        f.addLot({ language: "fr", purchasePriceCurrency: "CAD", purchasePriceAmount: "2.00" }),
      ];
      const groups = f.review().groups;
      expect(groups.find((group) => group.lotIds.includes(usd[0]!))).toMatchObject({
        lotIds: [...usd].sort(),
        purchasePriceCurrency: "USD",
        purchasePriceAmount: "1.5",
      });
      expect(groups.find((group) => group.lotIds.includes(cad[0]!))).toMatchObject({
        lotIds: [...cad].sort(),
        purchasePriceCurrency: "CAD",
        purchasePriceAmount: "1.5",
      });
    } finally {
      await f.close();
    }
  });

  // A third imported copy joins the b1+b2 group unless its raw row carries a flag the merged lot would lose.
  let nextOrdinal = 50;
  const addImportedCopy = (f: Awaited<ReturnType<typeof fixture>>, rawValuesJson: string) => {
    const lotId = randomUUID();
    const ordinal = nextOrdinal++;
    f.db
      .prepare(
        "INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json) VALUES ('batch-manabox', ?, ?, 'matched', '{}')",
      )
      .run(ordinal, rawValuesJson);
    f.db
      .prepare(`
        INSERT INTO inventory_lots (
          id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
          import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at, created_at
        ) VALUES (?, 'oracle-a', 'printing-a', 'foil', 'near_mint', 'en', 1, 'import', ?, 'batch-manabox', ?,
          '12.3400', 'USD', ?, ?)
      `)
      .run(lotId, f.source.sourceNamespace, ordinal, acquiredAt, createdAt);
    f.db.prepare("INSERT INTO collection_snapshot_lots VALUES (?, ?)").run(f.source.snapshotId, lotId);
    return lotId;
  };
  const proxyFalseGroup = (f: Awaited<ReturnType<typeof fixture>>) =>
    f.review().groups.find((group) => group.mergedProxyState === "false")!;

  it.each([
    ["misprint", "true"],
    ["altered", "true"],
    ["signed", "TRUE"],
    ["altered", "yes"],
  ])("keeps a lot flagged %s=%s out of merges", async (key, value) => {
    const f = await fixture();
    try {
      const reviewedBefore = proxyFalseGroup(f);
      const flagged = addImportedCopy(f, JSON.stringify({ proxy: "false", [key]: value }));
      const review = f.review();
      expect(review.groups.flatMap((group) => group.lotIds)).not.toContain(flagged);
      expect(review.groups).toEqual(f.review().groups);
      expect(proxyFalseGroup(f)).toEqual(reviewedBefore);
      const before = databaseState(f.db);
      expect(() =>
        f.apply(
          [{ groupId: reviewedBefore.groupId, lotIds: [...reviewedBefore.lotIds, flagged], quantity: 3 }],
          review.activeSnapshotId,
        ),
      ).toThrow(expect.objectContaining({ code: "named-collection-lot-merge-stale" }));
      expect(databaseState(f.db)).toEqual(before);
    } finally {
      await f.close();
    }
  });

  it("keeps a lot with an unreadable or non-object raw row out of merges", async () => {
    const f = await fixture();
    try {
      const reviewedBefore = proxyFalseGroup(f);
      const lots = ["not json", "[]", '{"proxy":"false","altered":1}'].map((raw) => addImportedCopy(f, raw));
      expect(
        f
          .review()
          .groups.flatMap((group) => group.lotIds)
          .some((id) => lots.includes(id)),
      ).toBe(false);
      expect(proxyFalseGroup(f)).toEqual(reviewedBefore);
    } finally {
      await f.close();
    }
  });

  it("keeps a lot marked Signed, Altered or Misprint on the lot itself out of merges", async () => {
    const f = await fixture();
    try {
      const grouped = () => f.review().groups.flatMap((group) => group.lotIds);
      expect(grouped()).toEqual(expect.arrayContaining([f.lots.a1, f.lots.a2, f.lots.a3, f.lots.i1]));
      f.db.exec(`
        UPDATE inventory_lots SET signed=1 WHERE id='${f.lots.a1}';
        UPDATE inventory_lots SET altered=1 WHERE id='${f.lots.a2}';
        UPDATE inventory_lots SET signed=0, altered=0, misprint=0 WHERE id='${f.lots.a3}';
      `);
      expect(grouped()).not.toContain(f.lots.a1);
      expect(grouped()).not.toContain(f.lots.a2);
      expect(grouped()).toEqual(expect.arrayContaining([f.lots.a3, f.lots.i1]));
      f.db.exec(`UPDATE inventory_lots SET misprint=1 WHERE id='${f.lots.a3}'`);
      expect(grouped()).not.toContain(f.lots.a3);
    } finally {
      await f.close();
    }
  });

  it("still merges a lot whose Misprint, Altered and Signed flags are false, blank or absent", async () => {
    const f = await fixture();
    try {
      const reviewedBefore = proxyFalseGroup(f);
      const copies = [
        '{"proxy":"false","misprint":"false","altered":" FALSE ","signed":""}',
        '{"proxy":"false","signed":null}',
        '{"proxy":"false"}',
      ].map((raw) => addImportedCopy(f, raw));
      const group = proxyFalseGroup(f);
      expect(group.lotIds).toEqual([...reviewedBefore.lotIds, ...copies].sort());
      expect(group.quantity).toBe(reviewedBefore.quantity + copies.length);
    } finally {
      await f.close();
    }
  });

  it("lets a mark saved on the lot win over its import row, and keeps a merged No only when every copy says No", async () => {
    const f = await fixture();
    try {
      const flagged = addImportedCopy(f, '{"proxy":"false","signed":"true"}');
      expect(proxyFalseGroup(f).lotIds).not.toContain(flagged);
      f.db.prepare("UPDATE inventory_lots SET signed=0, altered=0 WHERE id=?").run(flagged);
      const group = proxyFalseGroup(f);
      expect(group.lotIds).toContain(flagged);
      // The other copies: Signed No on the lot or in the import row, Altered unknown.
      for (const id of group.lotIds)
        if (id !== flagged) f.db.prepare("UPDATE inventory_lots SET signed=0 WHERE id=?").run(id);
      const { groupId, lotIds, quantity } = group;
      const result = f.apply([{ groupId, lotIds, quantity }], f.review().activeSnapshotId);
      expect(
        f.db
          .prepare("SELECT signed, altered, misprint FROM inventory_lots WHERE id=?")
          .get(result.groups[0]!.mergedLotId),
      ).toEqual({ signed: 0, altered: null, misprint: null });
    } finally {
      await f.close();
    }
  });

  it("uses the catalog printing identity registry and refuses an unproven printing", async () => {
    const f = await fixture();
    try {
      f.db.exec(`
        CREATE TABLE catalog_printing_identities(printing_id TEXT PRIMARY KEY, oracle_id TEXT);
        INSERT INTO catalog_printing_identities VALUES ('printing-a', 'oracle-a'), ('printing-b', 'oracle-b');
      `);
      expect(f.review().groups).toHaveLength(3);
      f.db.prepare("UPDATE catalog_printing_identities SET oracle_id='oracle-a' WHERE printing_id='printing-b'").run();
      const review = f.review();
      expect(review.groups).toHaveLength(2);
      expect(review.groups.some((group) => group.printingId === "printing-b")).toBe(false);
    } finally {
      await f.close();
    }
  });

  it("refuses missing and hidden binders", async () => {
    const f = await fixture();
    try {
      expect(() => reviewNamedCollectionLotMerge(f.user, randomUUID())).toThrow(
        expect.objectContaining({ code: "named-collection-not-found" }),
      );
      const hiddenId = randomUUID();
      const hiddenNamespace = `deck-owned-${randomUUID()}`;
      f.db
        .prepare(
          "INSERT INTO collection_sources(namespace, source_kind, created_at, updated_at) VALUES (?, 'manual', ?, ?)",
        )
        .run(hiddenNamespace, createdAt, createdAt);
      f.db
        .prepare(
          "INSERT INTO named_collections(id, source_namespace, display_name, name_key, created_at, updated_at) VALUES (?, ?, 'Hidden', 'hidden', ?, ?)",
        )
        .run(hiddenId, hiddenNamespace, createdAt, createdAt);
      expect(() => reviewNamedCollectionLotMerge(f.user, hiddenId)).toThrow(
        expect.objectContaining({ code: "named-collection-not-found" }),
      );
    } finally {
      await f.close();
    }
  });

  it("uses a separate reviewed catalog for sourced names and keeps unnamed groups unmerged", async () => {
    const f = await fixture();
    const reviewedCatalog = openDatabase(":memory:");
    const namelessSource = openDatabase(":memory:");
    try {
      reviewedCatalog.sqlite.exec(`
        CREATE TEMP VIEW printings AS SELECT 'printing-a' AS printing_id, 'Fixture Card A' AS name;
        CREATE TEMP VIEW oracle_cards AS SELECT 'oracle-a' AS oracle_id, 'Fixture Card A' AS name;
      `);
      const review = reviewNamedCollectionLotMerge(f.user, f.source.collectionId, reviewedCatalog);
      expect(review.groups).toHaveLength(2);
      expect(review.groups.every((group) => group.printingId === "printing-a")).toBe(true);
      expect(review.groups.map((group) => group.displayName)).toEqual(["Fixture Card A", "Fixture Card A"]);
      expect(review.groups.some((group) => group.printingId === "printing-b")).toBe(false);
      const combinedReview = f.review();
      const unnamedGroup = combinedReview.groups.find((group) => group.printingId === "printing-b")!;
      const before = databaseState(f.db);
      expect(() =>
        applyNamedCollectionLotMerge(
          f.user,
          {
            collectionId: f.source.collectionId,
            expectedActiveSnapshotId: combinedReview.activeSnapshotId,
            groups: [
              {
                groupId: unnamedGroup.groupId,
                lotIds: unnamedGroup.lotIds,
                quantity: unnamedGroup.quantity,
              },
            ],
            mergedAt,
          },
          reviewedCatalog,
        ),
      ).toThrow(expect.objectContaining({ code: "named-collection-lot-merge-stale" }));
      expect(databaseState(f.db)).toEqual(before);
      expect(() => reviewNamedCollectionLotMerge(f.user, f.source.collectionId, namelessSource)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-catalog-required" }),
      );
    } finally {
      reviewedCatalog.close();
      namelessSource.close();
      await f.close();
    }
  });

  it("merges reviewed groups into manual lots and keeps history undoable", async () => {
    const f = await fixture();
    try {
      const review = f.review();
      const before = databaseState(f.db);
      const originalLots = activeLotIds(f);
      const plan = prepareNamedCollectionLotMergeForCatalogWrite(f.catalog, {
        collectionId: f.source.collectionId,
        expectedActiveSnapshotId: review.activeSnapshotId,
        groups: review.groups,
        mergedAt,
      });
      expect(plan.reviewed).toEqual(review);
      expect(() => f.db.transaction(() => plan.apply(f.user)).immediate()).toThrow(
        "requires its exact catalog user-write context",
      );
      expect(databaseState(f.db)).toEqual(before);

      const result = f.db
        .transaction(() => runCatalogUserWrite(f.user, f.catalog, () => plan.apply(f.user)))
        .immediate();
      expect(result).toMatchObject({
        collectionId: f.source.collectionId,
        previousSnapshotId: f.source.snapshotId,
        timestamp: mergedAt,
      });
      expect(result.groups).toHaveLength(3);
      expect(
        f.db
          .prepare("SELECT active_snapshot_id FROM collection_source_heads WHERE source_namespace=?")
          .pluck()
          .get(f.source.sourceNamespace),
      ).toBe(result.snapshotId);

      const mergedIds = result.groups.map((group) => group.mergedLotId);
      const mergedFacts = (lotId: string) =>
        f.db
          .prepare(`
            SELECT oracle_id, printing_id, finish, condition, language, quantity, source_kind,
              import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency,
              acquired_at, created_at, merged_proxy_state
            FROM inventory_lots WHERE id=?
          `)
          .get(lotId);
      const sevenCopies = result.groups.find((group) => group.quantity === 7)!;
      expect(sevenCopies.displayName).toBe("Fixture Card A");
      expect(mergedFacts(sevenCopies.mergedLotId)).toEqual({
        oracle_id: "oracle-a",
        printing_id: "printing-a",
        finish: "foil",
        condition: "near_mint",
        language: "en",
        quantity: 7,
        source_kind: "manual",
        import_batch_id: null,
        import_row_ordinal: null,
        purchase_price_amount: "12.34",
        purchase_price_currency: "USD",
        acquired_at: acquiredAt,
        created_at: mergedAt,
        merged_proxy_state: "true",
      });
      expect(
        result.groups
          .filter((group) => group.quantity === 2)
          .map((group) => mergedFacts(group.mergedLotId))
          .sort((left, right) => String(left!.printing_id).localeCompare(String(right!.printing_id))),
      ).toEqual([
        expect.objectContaining({
          oracle_id: "oracle-a",
          printing_id: "printing-a",
          quantity: 2,
          source_kind: "manual",
          import_batch_id: null,
          import_row_ordinal: null,
          purchase_price_amount: "12.34",
          acquired_at: acquiredAt,
          merged_proxy_state: "false",
        }),
        expect.objectContaining({
          oracle_id: "oracle-b",
          printing_id: "printing-b",
          quantity: 2,
          source_kind: "manual",
          import_batch_id: null,
          import_row_ordinal: null,
          purchase_price_amount: "12.34",
          acquired_at: acquiredAt,
          merged_proxy_state: "true",
        }),
      ]);

      const mergedSet = new Set(result.groups.flatMap((group) => group.lotIds));
      const expectedActive = originalLots.filter((lotId) => !mergedSet.has(lotId)).sort();
      expect(activeLotIds(f)).toEqual([...expectedActive, ...mergedIds].sort());
      expect(
        f.db
          .prepare(`
            SELECT coalesce(sum(quantity), 0) FROM inventory_lots
            WHERE id IN (SELECT inventory_lot_id FROM collection_snapshot_lots WHERE snapshot_id = ?)
          `)
          .pluck()
          .get(result.snapshotId),
      ).toBe(17);

      const after = databaseState(f.db);
      expect(after.import_batches).toEqual(before.import_batches);
      expect(after.import_rows).toEqual(before.import_rows);
      for (const lotId of originalLots)
        expect(
          f.db.prepare("SELECT * FROM inventory_lots WHERE id=?").get(lotId),
          `original lot ${lotId} changed`,
        ).toEqual(before.inventory_lots.find((row) => (row as { id: string }).id === lotId));
      expect(
        f.db
          .prepare("SELECT count(*) FROM collection_snapshot_lots WHERE snapshot_id=?")
          .pluck()
          .get(f.source.snapshotId),
      ).toBe(originalLots.length);

      const undone = undoCollectionSource(f.user, f.source.sourceNamespace, {
        expectedActiveSnapshotId: result.snapshotId,
        undoneAt: mergedAt,
      });
      expect(undone.toSnapshotId).toBe(f.source.snapshotId);
      expect(activeLotIds(f)).toEqual(originalLots);
      expect(
        f.db
          .prepare("SELECT count(*) FROM inventory_lots WHERE id IN (SELECT value FROM json_each(?))")
          .pluck()
          .get(JSON.stringify(mergedIds)),
      ).toBe(3);
    } finally {
      await f.close();
    }
  });

  it("writes nothing on stale, changed, foreign, duplicate or oversized selections", async () => {
    const f = await fixture();
    try {
      const review = f.review();
      const trueGroup = review.groups.find(
        (group) => group.printingId === "printing-a" && group.mergedProxyState === "true",
      )!;
      const baseline = databaseState(f.db);
      const selection = {
        groupId: trueGroup.groupId,
        lotIds: trueGroup.lotIds,
        quantity: trueGroup.quantity,
      };

      expect(() =>
        prepareNamedCollectionLotMergeForCatalogWrite(f.catalog, {
          collectionId: review.collectionId,
          expectedActiveSnapshotId: randomUUID(),
          groups: [selection],
        }),
      ).toThrow(expect.objectContaining({ code: "named-collection-lot-merge-stale" }));
      expect(() => f.apply([selection], randomUUID())).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-stale" }),
      );
      expect(databaseState(f.db)).toEqual(baseline);

      f.db.prepare("UPDATE inventory_lots SET condition='lightly_played' WHERE id=?").run(f.lots.a1);
      const changed = databaseState(f.db);
      expect(() => f.apply([selection], review.activeSnapshotId)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-stale" }),
      );
      expect(databaseState(f.db)).toEqual(changed);
      f.db.prepare("UPDATE inventory_lots SET condition='near_mint' WHERE id=?").run(f.lots.a1);
      expect(databaseState(f.db)).toEqual(baseline);

      expect(() =>
        f.apply([{ ...selection, lotIds: [...selection.lotIds, f.lots.foreign] }], review.activeSnapshotId),
      ).toThrow(expect.objectContaining({ code: "named-collection-lot-merge-stale" }));
      expect(databaseState(f.db)).toEqual(baseline);

      expect(() =>
        f.apply([{ ...selection, lotIds: [...selection.lotIds, f.lots.c1] }], review.activeSnapshotId),
      ).toThrow(expect.objectContaining({ code: "named-collection-lot-merge-stale" }));
      expect(databaseState(f.db)).toEqual(baseline);

      expect(() => f.apply([selection, selection], review.activeSnapshotId)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-invalid" }),
      );
      expect(databaseState(f.db)).toEqual(baseline);

      expect(() => f.apply([{ ...selection, quantity: 1_000_001 }], review.activeSnapshotId)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-invalid" }),
      );
      expect(databaseState(f.db)).toEqual(baseline);

      expect(() => f.apply([], review.activeSnapshotId)).toThrow(
        expect.objectContaining({ code: "named-collection-lot-merge-invalid" }),
      );
      expect(databaseState(f.db)).toEqual(baseline);
    } finally {
      await f.close();
    }
  });

  it("applies a group larger than the SQLite parameter limit with one stable parameter", async () => {
    const f = await fixture({ extraManualLots: 1100 });
    try {
      const review = f.review();
      const group = review.groups.find(
        (candidate) => candidate.printingId === "printing-a" && candidate.mergedProxyState === "true",
      )!;
      expect(group.lotIds.length).toBe(1104);
      expect(group.quantity).toBe(1107);
      const result = f.apply(
        [{ groupId: group.groupId, lotIds: group.lotIds, quantity: group.quantity }],
        review.activeSnapshotId,
      );
      expect(result.groups).toEqual([
        expect.objectContaining({ groupId: group.groupId, quantity: 1107, lotIds: group.lotIds }),
      ]);
      expect(
        f.db
          .prepare("SELECT quantity, source_kind, merged_proxy_state FROM inventory_lots WHERE id=?")
          .get(result.groups[0]!.mergedLotId),
      ).toEqual({ quantity: 1107, source_kind: "manual", merged_proxy_state: "true" });
    } finally {
      await f.close();
    }
  });

  it("requires the merged proxy column but leaves legacy reads working", async () => {
    const f = await fixture();
    try {
      f.db.exec("ALTER TABLE inventory_lots DROP COLUMN merged_proxy_state");
      expect(() => f.review()).toThrow(expect.objectContaining({ code: "named-collection-upgrade-required" }));
      expect(() =>
        applyNamedCollectionLotMerge(f.user, {
          collectionId: f.source.collectionId,
          expectedActiveSnapshotId: f.source.snapshotId,
          groups: [],
        }),
      ).toThrow(expect.objectContaining({ code: "named-collection-upgrade-required" }));
      const lots = getCurrentCollectionLots(f.user, f.source.sourceNamespace);
      expect(lots).toHaveLength(14);
      expect(lots.reduce((total, lot) => total + lot.quantity, 0)).toBe(17);
    } finally {
      await f.close();
    }
  });
});
