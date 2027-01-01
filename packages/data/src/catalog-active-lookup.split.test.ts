import { copyFile, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createMigrationFixture } from "../scripts/catalog-migration-fixture.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import { getDeckTokenRelations, normalizeCatalogName, resolveCatalogReference } from "./catalog-search.js";
import { previewCollectionImport } from "./collection-import-preview.js";
import { getCollectionOverviewTotals, getCollectionReviewPage } from "./collection-store.js";
import { type DatabaseConnection, openDatabase } from "./database.js";

const sharedPrinting = "20000000-0000-4000-8000-000000000001";
const activeOracle = "10000000-0000-4000-8000-000000000001";
const historicalPrinting = "20000000-0000-4000-8000-000000000010";
const unpricedPrinting = "20000000-0000-4000-8000-000000000011";
const groupedPrinting = "20000000-0000-4000-8000-000000000012";
const unknownPrinting = "20000000-0000-4000-8000-000000000030";
const splitGroupOracle = "10000000-0000-4000-8000-000000000020";
const splitGroupPrinting = "20000000-0000-4000-8000-000000000020";
const historicalOracle = "10000000-0000-4000-8000-000000000010";
const spellingOracle = "10000000-0000-4000-8000-000000000012";
const historicalSpellingOracle = "10000000-0000-4000-8000-000000000013";
const timestamp = "2026-10-10T12:00:00.000Z";

function copyRow(
  db: Database.Database,
  table: string,
  key: string,
  from: string,
  to: string,
  overrides: Record<string, unknown> = {},
): void {
  const columns = (db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name);
  const source = db.prepare(`SELECT * FROM ${table} WHERE ${key}=?`).get(from) as Record<string, unknown>;
  expect(source).toBeTruthy();
  db.prepare(`INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(() => "?").join(",")})`).run(
    ...columns.map((column) => overrides[column] ?? (column === key ? to : source[column])),
  );
}

function addManualSource(
  db: Database.Database,
  namespace: string,
  lotId: string,
  printingId: string,
  oracleId: string,
  quantity: number,
): void {
  db.prepare("INSERT INTO collection_sources VALUES(?,?,?,?)").run(namespace, "manual", timestamp, timestamp);
  db.prepare("INSERT INTO collection_snapshots VALUES(?,?,?,?,?,?)").run(
    `${namespace}-snapshot`,
    namespace,
    null,
    null,
    "manual-edit",
    timestamp,
  );
  db.prepare(`INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,
    source_kind,source_namespace,created_at) VALUES(?,?,?,'nonfoil','near_mint','en',?,'manual',?,?)`).run(
    lotId,
    oracleId,
    printingId,
    quantity,
    namespace,
    timestamp,
  );
  db.prepare("INSERT INTO collection_snapshot_lots VALUES(?,?)").run(`${namespace}-snapshot`, lotId);
  db.prepare("INSERT INTO collection_source_heads VALUES(?,?)").run(namespace, `${namespace}-snapshot`);
}

describe("active projection with a differing historical component", () => {
  let root: string;
  let user: DatabaseConnection;
  let view: DatabaseConnection;

  beforeAll(async () => {
    root = await mkdtemp(join(tmpdir(), "catalog-split-active-"));
    const activeDirectory = join(root, "active");
    await mkdir(activeDirectory);
    const activePath = await createMigrationFixture(activeDirectory);
    const historicalDirectory = join(root, "historical");
    await mkdir(historicalDirectory);
    const historicalPath = join(historicalDirectory, "fixture.sqlite");
    await copyFile(activePath, historicalPath);
    const userPath = join(root, "user.sqlite");
    await copyFile(activePath, userPath);

    const active = new Database(activePath);
    const historical = new Database(historicalPath);
    try {
      const activeSource = active
        .prepare("SELECT id FROM source_snapshots WHERE status='active'")
        .pluck()
        .get() as string;
      const dawn = normalizeCatalogName("Fixture Dawn");
      // The active spelling is deliberately rejected by exactCanonicalNameMatches'
      // stricter spelling filter; the historical alias is the first valid match.
      copyRow(active, "oracle_cards", "oracle_id", activeOracle, spellingOracle, {
        name: "Fixture—Dawn",
        source_snapshot_id: activeSource,
      });
      active
        .prepare("INSERT INTO oracle_name_aliases VALUES(?,?,?,?,?,?)")
        .run(spellingOracle, "primary", -1, "Fixture—Dawn", dawn, activeSource);
      historical
        .prepare("UPDATE printings SET name='Historical Shared', source_snapshot_id=? WHERE printing_id=?")
        .run(activeSource, sharedPrinting);
      copyRow(historical, "oracle_cards", "oracle_id", activeOracle, historicalOracle, {
        name: "Only Old Fixture",
        source_snapshot_id: activeSource,
      });
      copyRow(historical, "printings", "printing_id", sharedPrinting, historicalPrinting, {
        name: "Only Old Fixture",
        oracle_id: historicalOracle,
        source_snapshot_id: activeSource,
      });
      copyRow(historical, "printings", "printing_id", sharedPrinting, unpricedPrinting, {
        name: "Unpriced Old Fixture",
        oracle_id: historicalOracle,
        source_snapshot_id: activeSource,
      });
      for (const printing of [historicalPrinting, unpricedPrinting])
        historical.prepare("INSERT INTO printing_finishes VALUES(?,?)").run(printing, "nonfoil");
      historical
        .prepare("INSERT INTO oracle_name_aliases VALUES(?,?,?,?,?,?)")
        .run(historicalOracle, "primary", -1, "Only Old Fixture", "only old fixture", activeSource);
      copyRow(historical, "oracle_cards", "oracle_id", activeOracle, historicalSpellingOracle, {
        name: "Dawn Historical",
        source_snapshot_id: activeSource,
      });
      historical
        .prepare("INSERT INTO oracle_name_aliases VALUES(?,?,?,?,?,?)")
        .run(historicalSpellingOracle, "primary", -1, "Fixture Dawn", dawn, activeSource);
      historical
        .prepare(
          "INSERT INTO printing_name_aliases(printing_id, name, normalized_name, language, source_snapshot_id) VALUES(?,?,?,?,?)",
        )
        .run(historicalPrinting, "Only Old Fixture", "only old fixture", "en", activeSource);
      historical
        .prepare(`INSERT INTO price_observations(printing_id,finish,condition,currency,amount_text,amount_state,
          amount_reason,provider,basis,availability_state,availability_reason,observed_at,source_snapshot_id)
          VALUES(?,'nonfoil',NULL,'USD','7.0000','known',NULL,'scryfall','daily-estimate','unknown','not-provided',?,?)`)
        .run(historicalPrinting, timestamp, activeSource);
      copyRow(historical, "printings", "printing_id", sharedPrinting, groupedPrinting, {
        name: "Only Old Fixture",
        oracle_id: historicalOracle,
        source_snapshot_id: activeSource,
        set_code: "grp",
        set_name: "Grouped Set",
        collector_number: "009",
        rarity: "rare",
        rarity_state: "known",
      });
      for (const finish of ["nonfoil", "foil"])
        historical.prepare("INSERT INTO printing_finishes VALUES(?,?)").run(groupedPrinting, finish);
      for (const [finish, amount] of [
        ["nonfoil", "3.0000"],
        ["foil", "9.0000"],
      ] as const)
        historical
          .prepare(`INSERT INTO price_observations(printing_id,finish,condition,currency,amount_text,amount_state,
            amount_reason,provider,basis,availability_state,availability_reason,observed_at,source_snapshot_id)
            VALUES(?,?,NULL,'USD',?,'known',NULL,'scryfall','daily-estimate','unknown','not-provided',?,?)`)
          .run(groupedPrinting, finish, amount, timestamp, activeSource);
      copyRow(historical, "oracle_cards", "oracle_id", activeOracle, splitGroupOracle, {
        name: "Split Group Card",
        source_snapshot_id: activeSource,
      });
      copyRow(historical, "printings", "printing_id", sharedPrinting, splitGroupPrinting, {
        name: "Split Group Card",
        oracle_id: splitGroupOracle,
        source_snapshot_id: activeSource,
      });
      historical.prepare("INSERT INTO printing_finishes VALUES(?,?)").run(splitGroupPrinting, "nonfoil");

      const userDb = new Database(userPath);
      try {
        // The legacy user schema keeps FK rows for its lots even though reads go
        // through the attached components.
        copyRow(userDb, "oracle_cards", "oracle_id", activeOracle, historicalOracle, {
          name: "Only Old Fixture",
          source_snapshot_id: activeSource,
        });
        for (const printing of [historicalPrinting, unpricedPrinting]) {
          copyRow(userDb, "printings", "printing_id", sharedPrinting, printing, {
            name: printing === historicalPrinting ? "Only Old Fixture" : "Unpriced Old Fixture",
            oracle_id: historicalOracle,
            source_snapshot_id: activeSource,
          });
          userDb.prepare("INSERT INTO printing_finishes VALUES(?,?)").run(printing, "nonfoil");
        }
        addManualSource(userDb, "historical-only", "historical-only-lot", historicalPrinting, historicalOracle, 2);
        addManualSource(userDb, "unpriced-only", "unpriced-only-lot", unpricedPrinting, historicalOracle, 1);
        copyRow(userDb, "oracle_cards", "oracle_id", activeOracle, splitGroupOracle, {
          name: "Split Group Card",
          source_snapshot_id: activeSource,
        });
        for (const [printing, oracle, finishes] of [
          [groupedPrinting, historicalOracle, ["nonfoil", "foil"]],
          [splitGroupPrinting, splitGroupOracle, ["nonfoil"]],
        ] as const) {
          copyRow(userDb, "printings", "printing_id", sharedPrinting, printing, {
            name: oracle === historicalOracle ? "Only Old Fixture" : "Split Group Card",
            oracle_id: oracle,
            source_snapshot_id: activeSource,
          });
          for (const finish of finishes)
            userDb.prepare("INSERT INTO printing_finishes VALUES(?,?)").run(printing, finish);
        }
        copyRow(userDb, "printings", "printing_id", sharedPrinting, unknownPrinting, {
          name: "Unknown Card",
          oracle_id: null,
          source_snapshot_id: activeSource,
        });
        addManualSource(userDb, "grouped-split", "grouped-lot-1", historicalPrinting, historicalOracle, 2);
        const addSplitLot = (
          lotId: string,
          printingId: string | null,
          oracleId: string | null,
          finish: string | null,
          quantity: number,
        ) =>
          userDb
            .prepare(`INSERT INTO inventory_lots(id,oracle_id,printing_id,finish,condition,language,quantity,
              source_kind,source_namespace,created_at) VALUES(?,?,?,?,'near_mint','en',?,'manual',?,?)`)
            .run(lotId, oracleId, printingId, finish, quantity, "grouped-split", timestamp);
        addSplitLot("grouped-lot-2", groupedPrinting, historicalOracle, "nonfoil", 1);
        addSplitLot("grouped-lot-3", groupedPrinting, historicalOracle, "foil", 1);
        addSplitLot("grouped-lot-4", unpricedPrinting, historicalOracle, "nonfoil", 1);
        addSplitLot("grouped-lot-5", splitGroupPrinting, splitGroupOracle, "nonfoil", 2);
        addSplitLot("grouped-lot-6", unknownPrinting, null, null, 1);
        for (const lotId of ["grouped-lot-2", "grouped-lot-3", "grouped-lot-4", "grouped-lot-5", "grouped-lot-6"])
          userDb.prepare("INSERT INTO collection_snapshot_lots VALUES(?,?)").run("grouped-split-snapshot", lotId);
      } finally {
        userDb.close();
      }

      user = openDatabase(userPath, { readonly: true, fileMustExist: true });
      view = createCatalogReadView(
        user.sqlite,
        [
          { generationId: "active", path: activePath, sourceSnapshotIds: [activeSource] },
          { generationId: "historical", path: historicalPath, sourceSnapshotIds: ["legacy-source"] },
        ],
        activeSource,
        [],
        2,
      );
    } finally {
      active.close();
      historical.close();
    }
  });

  afterAll(async () => {
    if (view) view.close();
    else user?.close();
    await rm(root, { recursive: true, force: true });
  });

  it("uses active rows for current keys and the retained view only for historical keys", () => {
    expect(
      view.sqlite.prepare("SELECT name, source_snapshot_id FROM printings WHERE printing_id=?").get(sharedPrinting),
    ).toMatchObject({ name: "Fixture Dawn // Fixture Dusk" });
    expect(resolveCatalogReference(view, { printingId: historicalPrinting })).toMatchObject({
      state: "resolved",
      printingId: historicalPrinting,
    });
    expect(resolveCatalogReference(view, { oracleId: activeOracle })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: activeOracle },
    });
    expect(resolveCatalogReference(view, { name: "Fixture Dawn // Fixture Dusk" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: activeOracle },
    });
  });

  it("finds deck tokens from the active-source printings, not the retained union (#1587)", () => {
    const prepare = vi.spyOn(view.sqlite, "prepare");
    try {
      expect(getDeckTokenRelations(view, [activeOracle]).map((token) => token.name)).toEqual([
        "Fixture Extra",
        "Missing Fixture Token",
      ]);
      expect(prepare.mock.calls.some(([sql]) => String(sql).includes("FROM active_search_printings"))).toBe(true);
    } finally {
      prepare.mockRestore();
    }
  });

  it("falls back for a historical name and for an active spelling mismatch", () => {
    expect(resolveCatalogReference(view, { name: "Only Old Fixture" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: historicalOracle },
    });
    expect(resolveCatalogReference(view, { name: "Fixture Dawn" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: historicalSpellingOracle },
    });
  });

  it("resolves a historical finish and counts its historical price in both totals", () => {
    const preview = previewCollectionImport(
      view,
      `quantity,name,scryfall_id,set_code,collector_number,language,finish
1,Only Old Fixture,${historicalPrinting},tst,001★,ja,nonfoil
`,
      { format: "auto" },
    );
    expect(preview.summary).toMatchObject({ matchedRows: 1, matchedQuantity: 1, unresolvedRows: 0, invalidRows: 0 });
    const overview = getCollectionOverviewTotals(view, ["historical-only"]);
    expect(overview.get("historical-only")?.currentValue).toEqual({
      state: "known",
      amount: "14.00",
      currency: "USD",
      pricedLots: 1,
      pricedQuantity: 2,
    });
    const page = getCollectionReviewPage(view, "historical-only");
    expect(page.currentValue).toEqual(overview.get("historical-only")?.currentValue);
  });

  it("keeps an unpriced historical pair unknown in both totals", () => {
    const overview = getCollectionOverviewTotals(view, ["unpriced-only"]);
    const unknown = { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 };
    expect(overview.get("unpriced-only")?.currentValue).toEqual(unknown);
    expect(getCollectionReviewPage(view, "unpriced-only").currentValue).toEqual(unknown);
  });

  it("reads the held printings from the temp table for both split-page sorting and display", () => {
    const prepare = vi.spyOn(view.sqlite, "prepare");
    try {
      const page = getCollectionReviewPage(view, "historical-only", { sort: "set", query: "only old", limit: 1 });
      expect(page.matchingLots).toBe(1);
      expect(page.items).toMatchObject([{ printingId: historicalPrinting, cardName: "Only Old Fixture" }]);
      const pageSql = prepare.mock.calls.find(([sql]) => sql.includes("selected_lots AS MATERIALIZED"))?.[0];
      // The page never reads the printing union; the selection and the display each join the indexed copy (#1603).
      expect(pageSql?.match(/\b(?:FROM|JOIN) printings\b/g) ?? []).toHaveLength(0);
      expect(
        pageSql?.match(/\bJOIN held_printings printing ON printing\.printing_id ?= ?lot\.printing_id/g),
      ).toHaveLength(2);
    } finally {
      prepare.mockRestore();
    }
  });

  it("groups card sums and picks the dearest representative through the split store", () => {
    const page = getCollectionReviewPage(view, "grouped-split", { groupBy: "card", limit: 60 });
    expect(page).toMatchObject({
      matchingCards: 3,
      matchingLots: 6,
      matchingQuantity: 8,
      totalLots: 6,
      totalQuantity: 8,
    });
    expect(page.currentValue).toEqual({
      state: "known",
      amount: "26.00",
      currency: "USD",
      pricedLots: 3,
      pricedQuantity: 4,
    });
    expect(page.items).toHaveLength(3);
    const card = page.items.find((item) => item.oracleId === historicalOracle);
    expect(card).toMatchObject({
      lotId: "grouped-lot-3",
      printingId: groupedPrinting,
      finish: "foil",
      group: { lots: 4, quantity: 5, pricedQuantity: 4, value: "26.00" },
    });
    const unpricedCard = page.items.find((item) => item.oracleId === splitGroupOracle);
    expect(unpricedCard?.group).toEqual({ lots: 1, versions: 1, quantity: 2, pricedQuantity: 0, value: null });
    const unknownCard = page.items.find((item) => item.oracleId === undefined);
    expect(unknownCard).toMatchObject({
      lotId: "grouped-lot-6",
      group: { lots: 1, versions: 1, quantity: 1, pricedQuantity: 0, value: null },
    });
    expect(page.items.reduce((sum, item) => sum + (item.group ? Number(item.group.value ?? 0) : 0), 0)).toBeCloseTo(
      26,
      2,
    );
    const lotsForCard = getCollectionReviewPage(view, "grouped-split", { oracleId: historicalOracle });
    expect(lotsForCard).toMatchObject({ matchingLots: 4, matchingQuantity: 5 });
    expect(lotsForCard.items.map((item) => item.lotId).sort()).toEqual(
      ["grouped-lot-1", "grouped-lot-2", "grouped-lot-3", "grouped-lot-4"].sort(),
    );
  });

  it("pages grouped cards once through both store paths", () => {
    const expectedKeys = [historicalOracle, splitGroupOracle, "grouped-lot-6"];
    for (const sort of ["name", "set", "collector-number", "rarity", "quantity", "price"] as const) {
      for (const direction of ["asc", "desc"] as const) {
        const seen: string[] = [];
        let offset = 0;
        for (;;) {
          const page = getCollectionReviewPage(view, "grouped-split", {
            groupBy: "card",
            sort,
            direction,
            limit: 2,
            offset,
          });
          expect(page).toMatchObject({ matchingCards: 3, matchingLots: 6, matchingQuantity: 8 });
          for (const item of page.items) seen.push(item.oracleId ?? item.lotId);
          offset += page.items.length;
          if (offset >= 3 || page.items.length === 0) break;
        }
        expect(new Set(seen).size, `${sort} ${direction}`).toBe(3);
        expect([...seen].sort(), `${sort} ${direction}`).toEqual([...expectedKeys].sort());
      }
    }
  });
});
