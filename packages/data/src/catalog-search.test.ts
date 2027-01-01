import { createHash } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import type { CatalogExplorerFilter } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useBoosterContents } from "./booster-contents.js";
import { activateStagedCatalog } from "./catalog-activation.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import {
  cardKindFromTypeLine,
  catalogManaCosts,
  getDeckTokenRelations,
  getRelatedGamePiecesForOracle,
  listCatalogCardNames,
  listTokenPrintings,
  normalizeCatalogName,
  resolveCatalogReference,
  resolvePaperCatalogReference,
  searchCatalog,
  searchRelatedGamePieces,
  selectCatalogRepresentativePrinting,
} from "./catalog-search.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { cardVersionFacts } from "./card-version.js";
import type { AvailableCommanderCatalogContext } from "./commander-catalog-filter.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { previewDeckFileImport } from "./deck-file-import.js";
import { previewPlaintextDeckImport } from "./deck-import-preview.js";
import { migrateDatabase } from "./migrations.js";
import { getPrintingBrowser } from "./printing-browser.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const fixturePath = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
const temporaryDirectories: string[] = [];
let connection: DatabaseConnection;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-p1-06-"));
  temporaryDirectories.push(directory);
  const compressed = await gzipAsync(await readFile(fixturePath));
  const compressedPath = join(directory, "all-cards.jsonl.gz");
  const stagingPath = join(directory, "staging.sqlite");
  await writeFile(compressedPath, compressed);
  await stageScryfallCatalog({
    compressedFilePath: compressedPath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath: stagingPath,
    bulkItem: bulkItem(compressed.length),
  });
  connection = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(connection);
  activateStagedCatalog(connection, stagingPath);
});

afterEach(async () => {
  await useBoosterContents(null);
  connection.close();
  await Promise.all(temporaryDirectories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("catalog name normalization and search", () => {
  it("defaults the selected printing to Normal, then Foil, then Etched without guessing missing finishes", () => {
    const selected = searchCatalog(connection, "fixture dawn")[0]!;
    const id = selected.preview?.printingId ?? selected.printingId;
    expect(id).toBeDefined();
    connection.sqlite
      .prepare("INSERT OR IGNORE INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(id);
    expect(selected.defaultFinish).toBe("nonfoil");
    connection.sqlite.prepare("DELETE FROM printing_finishes WHERE printing_id = ? AND finish = 'nonfoil'").run(id);
    expect(searchCatalog(connection, "fixture dawn")[0]!.defaultFinish).toBe("foil");
    connection.sqlite.prepare("DELETE FROM printing_finishes WHERE printing_id = ?").run(id);
    connection.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'etched')").run(id);
    expect(searchCatalog(connection, "fixture dawn")[0]!.defaultFinish).toBe("etched");
    connection.sqlite.prepare("DELETE FROM printing_finishes WHERE printing_id = ?").run(id);
    expect(searchCatalog(connection, "fixture dawn")[0]!.defaultFinish).toBeUndefined();
    expect(searchCatalog(connection, "no matching card")).toEqual([]);
    const printed = searchCatalog(connection, "フィクスチャー")[0]!;
    const printedId = printed.preview?.printingId ?? printed.printingId;
    expect(printed.defaultFinish).toBe(printedId === id ? undefined : "nonfoil");
  });

  it("keeps a playable split card selectable when its only English scan is unsourced", () => {
    connection.sqlite.exec(`
      UPDATE printing_images
      SET small_uri = NULL, small_uri_state = 'unknown', small_uri_reason = 'fixture-missing',
          normal_uri = NULL, normal_uri_state = 'unknown', normal_uri_reason = 'fixture-missing'
      WHERE printing_id = '20000000-0000-4000-8000-000000000002'
    `);
    const [match] = searchCatalog(connection, "Fixture Dawn // Fixture Dusk");
    expect(match).toMatchObject({
      canonicalName: "Fixture Dawn // Fixture Dusk",
      printingId: "20000000-0000-4000-8000-000000000002",
      defaultFinish: "nonfoil",
    });
    expect(match?.preview).toBeUndefined();
  });

  it("returns sourced mana costs by Oracle id and omits unsourced ones", () => {
    const oracleIds = (
      connection.sqlite.prepare("SELECT oracle_id FROM oracle_cards").all() as Array<{ oracle_id: string }>
    ).map((row) => row.oracle_id);
    const costs = catalogManaCosts(connection, oracleIds);
    expect(Object.keys(costs).length).toBeGreaterThan(0);
    for (const cost of Object.values(costs)) expect(cost).toMatch(/{[^}]+}/);
    expect(catalogManaCosts(connection, [])).toEqual({});
    expect(catalogManaCosts(connection, ["00000000-0000-4000-8000-000000000000"])).toEqual({});
  });

  it("joins a transform card's face costs without a separator when the back has no cost (#1345)", () => {
    const oracleId = "10000000-0000-4000-8000-000000000001";
    expect(catalogManaCosts(connection, [oracleId])).toEqual({ [oracleId]: "{2}{W}" });
  });

  it("hides cards printed only in front-card sets from card search", () => {
    const oracleId = searchCatalog(connection, "fixture dawn")[0]!.oracleId;
    const printings = connection.sqlite
      .prepare("SELECT printing_id FROM printings WHERE oracle_id = ? ORDER BY printing_id")
      .all(oracleId) as Array<{ printing_id: string }>;
    connection.sqlite
      .prepare("UPDATE printings SET set_name = 'Fixture Front Cards' WHERE oracle_id = ?")
      .run(oracleId);
    expect(searchCatalog(connection, "fixture dawn").map((match) => match.oracleId)).not.toContain(oracleId);
    connection.sqlite
      .prepare("UPDATE printings SET set_name = 'Synthetic Set' WHERE printing_id = ?")
      .run(printings[0]!.printing_id);
    expect(searchCatalog(connection, "fixture dawn").map((match) => match.oracleId)).toContain(oracleId);
  });

  it("limits unfiltered printing detail lookups to the page's Oracle names", () => {
    const originalId = "10000000-0000-4000-8000-000000000001";
    const duplicateId = "10000000-0000-4000-8000-000000000009";
    const olderPrintingId = "20000000-0000-4000-8000-000000000002";
    const newerPrintingId = "20000000-0000-4000-8000-000000000001";
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      SELECT ?, name, layout, color_identity_json, schema_version, source_snapshot_id
      FROM oracle_cards WHERE oracle_id = ?
    `)
      .run(duplicateId, originalId);
    connection.sqlite
      .prepare(`
      UPDATE printings SET oracle_id = ?, language = 'en', released_at = '2030-01-01' WHERE printing_id = ?
    `)
      .run(duplicateId, newerPrintingId);

    const options = { groupPrintings: false, limit: 1 } as const;
    const prepare = vi.spyOn(connection.sqlite, "prepare");
    try {
      const second = listCatalogCardNames(connection, { ...options, offset: 1 });
      expect(second.totalCards).toBe(2);
      expect(second.cards.map((row) => row.printingId)).toEqual([olderPrintingId]);
      const selects = prepare.mock.calls.map(([sql]) => sql).filter((sql) => /^\s*SELECT\b/i.test(sql));
      // Totals, page names, page details, then which card versions exist and whether promo types are stored.
      expect(selects).toHaveLength(5);
      expect(selects.filter((sql) => sql.includes("printing_images"))).toEqual([selects[2]]);
      const detailPlan = connection.sqlite
        .prepare(`EXPLAIN QUERY PLAN ${selects[2]}`)
        .all(JSON.stringify([originalId, duplicateId]), 1, 1) as { detail: string }[];
      expect(detailPlan.some(({ detail }) => detail.includes("SEARCH printing USING INDEX printings_oracle_idx"))).toBe(
        true,
      );
    } finally {
      prepare.mockRestore();
    }
    expect(listCatalogCardNames(connection, options).cards[0]?.printingId).toBe(newerPrintingId);
    expect(listCatalogCardNames(connection, { ...options, offset: 2 })).toEqual({
      offset: 2,
      limit: 1,
      totalCards: 2,
      cards: [],
      digitalPlatforms: [],
    });
    expect(listCatalogCardNames(connection, { limit: 1 }).cards[0]?.oracleId).toBe(originalId);
  });

  it("reads filtered directory pages from the split store with the plain store's exact result", async () => {
    const directory = temporaryDirectories.at(-1)!;
    const source = (
      connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as { id: string }
    ).id;
    const first = connection.sqlite
      .prepare("SELECT oracle_id, name FROM oracle_cards ORDER BY oracle_id LIMIT 1")
      .get() as { oracle_id: string; name: string };
    connection.sqlite
      .prepare(
        "INSERT OR REPLACE INTO commander_catalog_fact_snapshots (source_snapshot_id, schema_version, fact_count) VALUES (?, 1, ?)",
      )
      .run(source, 1);
    const insertFacts = connection.sqlite.prepare(
      "INSERT OR REPLACE INTO commander_catalog_facts (source_snapshot_id, oracle_id, schema_version, facts_json) VALUES (?, ?, 1, ?)",
    );
    insertFacts.run(
      source,
      first.oracle_id,
      JSON.stringify({
        colorIdentity: { state: "known", value: ["W", "U"] },
        basicLandTypes: { state: "known", value: [] },
        preGameChoice: { state: "known", value: { kind: "none" } },
      }),
    );
    connection.sqlite
      .prepare(
        "UPDATE printings SET rarity_state = 'known', rarity = 'common', rarity_reason = NULL WHERE oracle_id = ?",
      )
      .run(first.oracle_id);
    connection.sqlite
      .prepare(
        "DELETE FROM printing_finishes WHERE printing_id IN (SELECT printing_id FROM printings WHERE oracle_id = ?)",
      )
      .run(first.oracle_id);
    connection.sqlite
      .prepare(
        "INSERT INTO printing_finishes (printing_id, finish) SELECT printing_id, 'nonfoil' FROM printings WHERE oracle_id = ?",
      )
      .run(first.oracle_id);

    const paths = [0, 1, 2].map((index) => join(directory, `directory-${index}.sqlite`));
    await connection.sqlite.backup(paths[0]!);
    await copyFile(paths[0]!, paths[1]!);
    await copyFile(paths[0]!, paths[2]!);
    const view = createCatalogReadView(
      openDatabase(paths[0]!, { readonly: true }).sqlite,
      paths.map((path, index) => ({ generationId: `directory-${index}`, path })),
      source,
    );
    try {
      const commanderFilter: CatalogExplorerFilter[] = [
        {
          kind: "commander-color",
          context: { commanderOracleIds: [first.oracle_id] },
          match: "any",
          outcomes: ["within"],
        },
      ];
      const context = {
        state: "available",
        selection: { commanderOracleIds: [first.oracle_id] },
        profileId: "fixture",
        effectiveDate: "2026-09-25",
        catalogSnapshotId: source,
        commanders: [{ oracleId: first.oracle_id, englishName: first.name }],
        colorIdentity: ["W", "U"],
        pairing: "single",
        profile: { bannedOracleIds: { state: "known", value: [] } },
      } as unknown as AvailableCommanderCatalogContext;
      const searchFilters: CatalogExplorerFilter[] = [
        {
          kind: "any-of",
          branches: [[{ kind: "finish", value: "foil", negated: true }], [{ kind: "rarity", value: "mythic" }]],
        },
      ];
      const prepare = view.sqlite.prepare.bind(view.sqlite);
      const plans: Array<{ sql: string; details: string[] }> = [];
      const spy = vi.spyOn(view.sqlite, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        for (const method of ["all", "get"] as const) {
          const run = statement[method].bind(statement);
          vi.spyOn(statement, method).mockImplementation((...args) => {
            if (!/^\s*EXPLAIN\b/i.test(sql)) {
              plans.push({
                sql,
                details: (prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map(
                  (row) => row.detail,
                ),
              });
            }
            return run(...args);
          });
        }
        return statement;
      });
      try {
        for (const options of [
          { filters: searchFilters },
          { filters: searchFilters, limit: 1, offset: 1 },
          { filters: commanderFilter, commanderContext: context },
          { filters: commanderFilter, commanderContext: context, offset: 99 },
        ])
          expect(listCatalogCardNames(view, options)).toEqual(listCatalogCardNames(connection, options));
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      const directoryPlans = plans.filter(({ sql }) => sql.includes("FROM oracle_cards oracle"));
      expect(directoryPlans.length).toBeGreaterThan(0);
      const commanderDirectoryPlans = directoryPlans.filter(({ sql }) => sql.includes("commander_catalog_facts"));
      expect(commanderDirectoryPlans.length).toBeGreaterThan(0);
      expect(commanderDirectoryPlans.every(({ sql }) => !sql.includes("candidate.oracle_id = oracle.oracle_id"))).toBe(
        true,
      );
      expect(
        commanderDirectoryPlans.every(({ details }) =>
          details.some((detail) => detail.includes("sqlite_autoindex_commander_catalog_facts_1")),
        ),
      ).toBe(true);
      expect(directoryPlans.some(({ sql }) => sql.includes("printings excluded"))).toBe(false);
    } finally {
      view.close();
    }
  });
  it("lists the active card directory alphabetically with stable pagination", () => {
    const page = listCatalogCardNames(connection, { offset: 0, limit: 2 });
    expect(page.totalCards).toBeGreaterThanOrEqual(1);
    expect(page.cards).toHaveLength(Math.min(2, page.totalCards));
    expect(page.cards.map((card) => card.canonicalName)).toEqual(
      [...page.cards.map((card) => card.canonicalName)].sort((a, b) => a.localeCompare(b)),
    );
    expect(page.cards.every((card) => card.matchKind === "primary")).toBe(true);
    expect(page.cards[0]).toHaveProperty("imageUri");
    for (const card of page.cards) {
      if (!card.imageUri) continue;
      expect(card.imageFace).toEqual(expect.any(Number));
      expect(["small", "normal"]).toContain(card.imageSize);
      expect(card.printingId).toBeTruthy();
    }
    const next = listCatalogCardNames(connection, { offset: page.cards.length, limit: 2 });
    expect(next.cards[0]?.oracleId).not.toBe(page.cards[0]?.oracleId);
    const individualPrintings = listCatalogCardNames(connection, { offset: 0, limit: 20, groupPrintings: false });
    expect(individualPrintings.totalCards).toBeGreaterThanOrEqual(page.totalCards);
    expect(individualPrintings.cards.every((card) => card.printingId)).toBe(true);
    expect(
      individualPrintings.cards
        .filter((card) => card.imageUri)
        .every((card) => card.imageFace !== undefined && card.imageSize !== undefined),
    ).toBe(true);
    expect(page.cards[0]).toHaveProperty("printingCount");

    connection.sqlite.exec(`
      UPDATE printings SET language = 'en', rarity = 'common', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      UPDATE printings SET rarity = 'mythic', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002';
    `);
    const rarityAscending = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: false,
      sort: "rarity",
      direction: "asc",
    });
    expect(rarityAscending.cards.slice(0, 2)).toEqual([
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001", rarity: "common", setCode: "tst" }),
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000002", rarity: "mythic", setCode: "tst" }),
    ]);
    const rarityDescending = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: false,
      sort: "rarity",
      direction: "desc",
    });
    expect(rarityDescending.cards[0]).toEqual(
      expect.objectContaining({
        printingId: "20000000-0000-4000-8000-000000000002",
        rarity: "mythic",
      }),
    );
    const groupedRarityDescending = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: true,
      sort: "rarity",
      direction: "desc",
    });
    expect(new Set(groupedRarityDescending.cards.map((card) => card.oracleId)).size).toBe(
      groupedRarityDescending.cards.length,
    );
    expect(groupedRarityDescending.cards[0]).toEqual(
      expect.objectContaining({
        oracleId: "10000000-0000-4000-8000-000000000001",
        printingId: "20000000-0000-4000-8000-000000000002",
        rarity: "mythic",
      }),
    );

    // Special printings do not outrank a standard rarity for the grouped card
    // or take part in the four-rarity sort. They remain visible in the exact
    // printing directory, where their sourced rarity belongs.
    connection.sqlite
      .prepare(`
      UPDATE printings SET rarity = 'special', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002'
    `)
      .run();
    const cappedGrouped = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: true,
      sort: "rarity",
      direction: "desc",
    });
    expect(cappedGrouped.cards[0]).toEqual(
      expect.objectContaining({
        printingId: "20000000-0000-4000-8000-000000000001",
        rarity: "common",
      }),
    );
    const cappedIndividual = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: false,
      sort: "rarity",
      direction: "desc",
    });
    expect(cappedIndividual.cards.slice(0, 2)).toEqual([
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001", rarity: "common" }),
      expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000002", rarity: "special" }),
    ]);

    connection.sqlite.exec(`
      UPDATE printings SET rarity = 'special', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      UPDATE printings SET rarity = 'bonus', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002';
    `);
    const specialOnlyGrouped = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: true,
      sort: "rarity",
      direction: "desc",
    });
    expect(specialOnlyGrouped.cards[0]).not.toHaveProperty("rarity");
  });

  it("applies sourced catalog-directory filters as an AND combination", () => {
    connection.sqlite
      .prepare(`
      UPDATE printings
      SET rarity = 'rare', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002'
    `)
      .run();
    const pricedFinish = connection.sqlite
      .prepare("SELECT printing_id, finish FROM printing_finishes LIMIT 1")
      .get() as { printing_id: string; finish: string };
    const activeSource = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    connection.sqlite
      .prepare(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
        provider, basis, provider_item_id, purchase_uri, availability_state, available,
        availability_reason, observed_at, source_snapshot_id
      ) VALUES (?, ?, NULL, 'USD', '4.25', 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'known', 1, NULL, '2026-09-14T12:00:00.000Z', ?)
    `)
      .run(pricedFinish.printing_id, pricedFinish.finish, activeSource.id);
    const matching = listCatalogCardNames(connection, {
      filters: [
        { kind: "language", value: "en" },
        { kind: "finish", value: "nonfoil" },
        { kind: "set", value: "tst" },
        { kind: "rarity", value: "rare" },
        { kind: "color-identity", mode: "at-most", colors: ["W", "U", "B", "R", "G"] },
        { kind: "color-count", value: 5 },
      ],
    });
    expect(matching.totalCards).toBeGreaterThan(0);
    expect(
      listCatalogCardNames(connection, {
        filters: [{ kind: "set", value: "missing" }],
      }).totalCards,
    ).toBe(0);
    expect(
      listCatalogCardNames(connection, {
        filters: [{ kind: "rarity", value: "mythic" }],
      }).totalCards,
    ).toBe(0);
    expect(
      listCatalogCardNames(connection, {
        filters: [{ kind: "color-count", value: 5 }],
      }).totalCards,
    ).toBeGreaterThan(0);
    expect(
      listCatalogCardNames(connection, {
        filters: [{ kind: "price", operator: "lt", value: "5" }],
      }).totalCards,
    ).toBeGreaterThan(0);
  });

  it("applies Scryfall-style search filters: negation, mana value, OR and unknown facts", () => {
    connection.sqlite
      .prepare(`
      UPDATE printings SET rarity = 'rare', rarity_state = 'known', rarity_reason = NULL
      WHERE printing_id = '20000000-0000-4000-8000-000000000002'
    `)
      .run();
    const count = (filters: CatalogExplorerFilter[]) =>
      listCatalogCardNames(connection, { query: "fixture dawn", filters }).totalCards;
    expect(count([{ kind: "rarity", value: "rare" }])).toBe(1);
    expect(count([{ kind: "rarity", value: "rare", negated: true }])).toBe(0);
    expect(count([{ kind: "rarity", value: "mythic", negated: true }])).toBe(1);
    expect(count([{ kind: "set", value: "tst", negated: true }])).toBe(0);
    expect(count([{ kind: "set", value: "nope", negated: true }])).toBe(1);
    expect(count([{ kind: "language", value: "ja", negated: true }])).toBe(0);
    expect(
      count([
        {
          kind: "any-of",
          branches: [
            [{ kind: "rarity", value: "mythic" }],
            [
              { kind: "rarity", value: "rare" },
              { kind: "set", value: "tst" },
            ],
          ],
        },
      ]),
    ).toBe(1);
    expect(
      count([
        { kind: "any-of", branches: [[{ kind: "rarity", value: "mythic" }], [{ kind: "rarity", value: "common" }]] },
      ]),
    ).toBe(0);
    connection.sqlite.exec(
      "UPDATE oracle_cards SET mana_value = NULL, mana_value_state = 'unknown', mana_value_reason = 'not-provided'",
    );
    expect(count([{ kind: "mana-value", operator: "gt", value: 3, negated: true }])).toBe(0);
    connection.sqlite.exec(
      "UPDATE oracle_cards SET mana_value = 3, mana_value_state = 'known', mana_value_reason = NULL",
    );
    expect(count([{ kind: "mana-value", operator: "gte", value: 3 }])).toBe(1);
    expect(count([{ kind: "mana-value", operator: "gt", value: 3, negated: true }])).toBe(1);
    expect(count([{ kind: "color-identity", mode: "exact", colors: ["W", "B"] }])).toBe(1);
    expect(count([{ kind: "color-identity", mode: "at-most", colors: ["W"], negated: true }])).toBe(1);
    // Two-faced cards have no single card color, so c: never matches them, positive or negated.
    expect(count([{ kind: "card-color", mode: "including", colors: ["W"] }])).toBe(0);
    expect(count([{ kind: "card-color", mode: "including", colors: ["W"], negated: true }])).toBe(0);
    connection.sqlite.exec(
      'UPDATE card_faces SET facts_json = json_set(facts_json, \'$.typeLine\', json(\'{"state":"known","value":"Creature"}\'))',
    );
    expect(count([{ kind: "type-line", value: "creature" }])).toBe(1);
    expect(count([{ kind: "type-line", value: "land", negated: true }])).toBe(1);
    expect(count([{ kind: "type-line", value: "creature", negated: true }])).toBe(0);
  });

  it("sorts by the default printing's lowest current known finish price", () => {
    const activeSource = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    connection.sqlite.exec(`
      UPDATE printings
      SET language = 'en'
      WHERE printing_id = '20000000-0000-4000-8000-000000000001';
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        rarity, rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000006',
        '10000000-0000-4000-8000-000000000001',
        'known', NULL, 'Fixture Dawn // Fixture Dusk', 'tst', 'Synthetic Set',
        '006', 'en', '2025-01-01', 'known', NULL,
        'common', 'known', NULL, '["paper"]', 1, '${activeSource.id}'
      );
      INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('20000000-0000-4000-8000-000000000006', 'nonfoil');
      -- As sharp as the other printings, so the earliest one stays the default (#2007).
      INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
        normal_uri, normal_uri_state, source_snapshot_id)
      VALUES ('20000000-0000-4000-8000-000000000006', -1, 'highres_scan', 'https://x/s.jpg', 'known',
        'https://x/n.jpg', 'known', '${activeSource.id}');
    `);
    const insertPrice = connection.sqlite.prepare(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
        provider, basis, provider_item_id, purchase_uri, availability_state, available,
        availability_reason, observed_at, source_snapshot_id
      ) VALUES (?, ?, NULL, 'USD', ?, ?, ?, 'scryfall', 'daily-estimate', NULL, NULL, 'known', 1, NULL, ?, ?)
    `);
    insertPrice.run(
      "20000000-0000-4000-8000-000000000001",
      "nonfoil",
      "2.50",
      "known",
      null,
      "2026-09-29T12:00:00.000Z",
      activeSource.id,
    );
    insertPrice.run(
      "20000000-0000-4000-8000-000000000001",
      "foil",
      "1.25",
      "known",
      null,
      "2026-09-29T12:00:00.000Z",
      activeSource.id,
    );
    insertPrice.run(
      "20000000-0000-4000-8000-000000000002",
      "nonfoil",
      "9.00",
      "known",
      null,
      "2026-09-29T12:00:00.000Z",
      activeSource.id,
    );
    insertPrice.run(
      "20000000-0000-4000-8000-000000000006",
      "nonfoil",
      "0.25",
      "known",
      null,
      "2026-09-28T12:00:00.000Z",
      activeSource.id,
    );
    insertPrice.run(
      "20000000-0000-4000-8000-000000000006",
      "nonfoil",
      null,
      "unknown",
      "not-provided",
      "2026-09-29T12:00:00.000Z",
      activeSource.id,
    );

    const ascending = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: false,
      sort: "price",
      direction: "asc",
    });
    expect(ascending.cards.slice(0, 3).map((card) => card.printingId)).toEqual([
      "20000000-0000-4000-8000-000000000001",
      "20000000-0000-4000-8000-000000000002",
      "20000000-0000-4000-8000-000000000006",
    ]);
    const descending = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      groupPrintings: false,
      sort: "price",
      direction: "desc",
    });
    expect(descending.cards.slice(0, 3).map((card) => card.printingId)).toEqual([
      "20000000-0000-4000-8000-000000000002",
      "20000000-0000-4000-8000-000000000001",
      "20000000-0000-4000-8000-000000000006",
    ]);

    const grouped = listCatalogCardNames(connection, {
      offset: 0,
      limit: 20,
      sort: "price",
      direction: "asc",
    });
    expect(grouped.cards[0]).toEqual(
      expect.objectContaining({
        oracleId: "10000000-0000-4000-8000-000000000001",
        printingId: "20000000-0000-4000-8000-000000000006",
      }),
    );
  });

  it("filters the directory by submitted canonical-name containment without alias-created identities", () => {
    expect(listCatalogCardNames(connection, { query: "fixture" }).cards.map((card) => card.canonicalName)).toEqual([
      "Fixture Dawn // Fixture Dusk",
    ]);
    expect(listCatalogCardNames(connection, { query: "FIXTURE" }).totalCards).toBe(1);
    expect(listCatalogCardNames(connection, { query: "dawn" }).cards.map((card) => card.canonicalName)).toEqual([
      "Fixture Dawn // Fixture Dusk",
    ]);
    // Face aliases do not add identities: the face-only term matches the same Oracle identity once.
    expect(listCatalogCardNames(connection, { query: "fixture dusk" }).totalCards).toBe(1);
    // The Japanese printed alias of a matching card never creates a separate identity.
    expect(listCatalogCardNames(connection, { query: "フィクスチャーの夜明け" }).totalCards).toBe(0);
    // The oracle-less "Fixture Extra" printing is not a playable identity and never matches.
    expect(listCatalogCardNames(connection, { query: "extra" }).totalCards).toBe(0);
    expect(listCatalogCardNames(connection, { query: "not a real card name" }).totalCards).toBe(0);
    expect(listCatalogCardNames(connection, { query: "fixture", limit: 1 }).totalCards).toBe(1);
    expect(listCatalogCardNames(connection, { query: "fixture", offset: 1, limit: 1 }).cards).toHaveLength(0);
  });

  it("pages submitted-name search results beyond one hundred matches with truthful totals", () => {
    const activeSource = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    const insertOracle = connection.sqlite.prepare(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES (?, ?, 'normal', '[]', 1, ?)
    `);
    const insertAlias = connection.sqlite.prepare(`
      INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
      VALUES (?, 'primary', -1, ?, ?, ?)
    `);
    const insertPrinting = connection.sqlite.prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        rarity, rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'known', NULL, ?, 'SYN', 'Synthetic Set', ?, 'en', '2026-01-01', 'known', NULL, 'common', 'known', NULL, '["paper"]', 1, ?)
    `);
    const insertMany = connection.sqlite.transaction(() => {
      for (let index = 0; index < 320; index++) {
        const suffix = String(index).padStart(3, "0");
        const oracleId = `30000000-0000-4000-8000-0000000${suffix}`;
        const printingId = `31000000-0000-4000-8000-0000000${suffix}`;
        const name = `Synthetic Crowd ${index}`;
        insertOracle.run(oracleId, name, activeSource.id);
        insertAlias.run(oracleId, name, name.toLocaleLowerCase("en-US"), activeSource.id);
        insertPrinting.run(printingId, oracleId, name, `S${suffix}`, activeSource.id);
      }
    });
    insertMany();

    for (const limit of [30, 60, 150, 300]) {
      const identities: string[] = [];
      for (let offset = 0; offset < 320; offset += limit) {
        const page = listCatalogCardNames(connection, { query: "synthetic crowd", offset, limit });
        expect(page.totalCards).toBe(320);
        expect(page.cards).toHaveLength(Math.min(limit, 320 - offset));
        expect(page.cards.every((card) => card.matchKind === "primary")).toBe(true);
        identities.push(...page.cards.map((card) => card.oracleId));
      }
      expect(new Set(identities).size).toBe(320);
    }
    const ungrouped = listCatalogCardNames(connection, { query: "synthetic crowd", groupPrintings: false, limit: 500 });
    expect(ungrouped.totalCards).toBe(320);
    expect(ungrouped.cards).toHaveLength(300);
    expect(ungrouped.cards.every((card) => card.printingId)).toBe(true);
  });

  describe("same-printing rule and sorts (#1942)", () => {
    const id = (suffix: number) => `32000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
    const list = (options: Parameters<typeof listCatalogCardNames>[1]) => {
      const page = listCatalogCardNames(connection, { query: "rule card", ...options });
      // The total always equals the rows a reader can page to.
      expect(page.totalCards).toBe(page.cards.length);
      return page.cards.map((card) => card.canonicalName.replace("Rule Card ", ""));
    };
    const listPrintings = (filters: CatalogExplorerFilter[]) =>
      listCatalogCardNames(connection, { query: "rule card", filters, groupPrintings: false })
        .cards.map((card) => card.printingId)
        .sort();
    const set = (value: string): CatalogExplorerFilter => ({ kind: "set", value });
    const rarity = (value: "common" | "uncommon" | "rare" | "mythic"): CatalogExplorerFilter => ({
      kind: "rarity",
      value,
    });

    beforeEach(() => {
      const source = activeSourceId(connection);
      const addCard = (oracleId: string, name: string, identity: string[]) => {
        connection.sqlite
          .prepare(
            `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
             VALUES (?, ?, 'normal', ?, 1, ?)`,
          )
          .run(oracleId, name, JSON.stringify(identity), source);
        connection.sqlite
          .prepare(
            `INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
             VALUES (?, 'primary', -1, ?, ?, ?)`,
          )
          .run(oracleId, name, name.toLowerCase(), source);
      };
      const addPrinting = (
        printing: number,
        oracle: number,
        name: string,
        setCode: string,
        rarityValue: string,
        extra: { language?: string; gamesJson?: string; finishes?: string[]; price?: string } = {},
      ) => {
        addPaperPrinting(connection, {
          printingId: id(printing),
          oracleId: id(oracle),
          name,
          setCode,
          collectorNumber: String(printing),
          ...extra,
        });
        connection.sqlite
          .prepare(
            "UPDATE printings SET rarity = ?, rarity_state = 'known', rarity_reason = NULL WHERE printing_id = ?",
          )
          .run(rarityValue, id(printing));
        if (extra.price) {
          connection.sqlite
            .prepare(
              `INSERT INTO price_observations (
                 printing_id, finish, condition, currency, amount_text, amount_state, amount_reason, provider, basis,
                 provider_item_id, purchase_uri, availability_state, available, availability_reason, observed_at, source_snapshot_id
               ) VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'known', 1, NULL,
                 '2026-09-14T12:00:00.000Z', ?)`,
            )
            .run(id(printing), extra.finishes?.[0] ?? "nonfoil", extra.price, source);
        }
      };
      addCard(id(1), "Rule Card Alpha", ["U", "W"]);
      addPrinting(11, 1, "Rule Card Alpha", "aaa", "rare", { price: "100" });
      addPrinting(12, 1, "Rule Card Alpha", "bbb", "common", { finishes: ["foil"], price: "1" });
      addCard(id(2), "Rule Card Beta", ["W"]);
      addPrinting(21, 2, "Rule Card Beta", "aaa", "common");
      addPrinting(22, 2, "Rule Card Beta", "bbb", "rare", { language: "ja" });
      addPrinting(23, 2, "Rule Card Beta", "ccc", "mythic", { gamesJson: '["mtgo"]' });
      addCard(id(3), "Rule Card Gamma", ["B", "R", "U", "W"]);
      addPrinting(31, 3, "Rule Card Gamma", "bbb", "rare");
    });

    it("counts colours as numbers in the exact, including and colour-count filters", () => {
      const color = (mode: "exact" | "including", maxColors: number): CatalogExplorerFilter => ({
        kind: "color",
        mode,
        colors: ["W", "U"],
        maxColors,
      });
      expect(list({ filters: [color("exact", 5)] })).toEqual(["Alpha"]);
      expect(list({ filters: [color("including", 2)] })).toEqual(["Alpha"]);
      expect(list({ filters: [color("including", 5)] })).toEqual(["Alpha", "Gamma"]);
      expect(list({ filters: [{ kind: "color-count", value: 2 }] })).toEqual(["Alpha", "Beta"]);
      expect(list({ filters: [{ kind: "color-count", value: 5 }] })).toEqual(["Alpha", "Beta", "Gamma"]);
    });

    it("returns the qualifying paper printing and finish for a grouped price match", async () => {
      const priced = (operator: "lte" | "gte", value: string, catalog = connection) =>
        listCatalogCardNames(catalog, {
          query: "rule card",
          includePriceMatch: true,
          filters: [{ kind: "price", operator, value }],
        });
      expect(priced("lte", "100").cards).toMatchObject([
        { printingId: id(11), priceMatch: { printingId: id(12), finish: "foil", amount: "1" } },
      ]);
      expect(priced("gte", "1").cards).toMatchObject([
        { printingId: id(11), priceMatch: { printingId: id(11), finish: "nonfoil", amount: "100" } },
      ]);
      expect(priced("gte", "101")).toMatchObject({ totalCards: 0, cards: [] });
      expect(
        listCatalogCardNames(connection, { query: "rule card alpha", includePriceMatch: true }).cards[0],
      ).not.toHaveProperty("priceMatch");

      const directory = temporaryDirectories.at(-1)!;
      const paths = [0, 1].map((index) => join(directory, `price-directory-${index}.sqlite`));
      await connection.sqlite.backup(paths[0]!);
      await copyFile(paths[0]!, paths[1]!);
      const view = createCatalogReadView(
        openDatabase(paths[0]!, { readonly: true }).sqlite,
        paths.map((path, index) => ({ generationId: `price-directory-${index}`, path })),
        activeSourceId(connection),
      );
      try {
        expect(priced("lte", "100", view)).toEqual(priced("lte", "100"));
      } finally {
        view.sqlite.close();
      }

      const db = connection.sqlite;
      db.prepare("UPDATE price_observations SET amount_text = '0.25' WHERE printing_id = ?").run(id(11));
      expect(priced("gte", "1").cards).toMatchObject([
        { printingId: id(11), priceMatch: { printingId: id(12), finish: "foil", amount: "1" } },
      ]);
    });

    it("lists only the printings that meet the filters when printings are not grouped", () => {
      expect(listPrintings([])).toEqual([id(11), id(12), id(21), id(31)]);
      expect(listPrintings([set("aaa")])).toEqual([id(11), id(21)]);
      expect(listPrintings([set("aaa"), rarity("rare")])).toEqual([id(11)]);
      expect(listPrintings([{ kind: "finish", value: "foil" }])).toEqual([id(12)]);
      expect(listPrintings([{ kind: "price", operator: "lt", value: "5" }])).toEqual([id(12)]);
      expect(listPrintings([{ kind: "price", operator: "lte", value: "1" }])).toEqual([id(12)]);
      expect(listPrintings([{ kind: "price", operator: "gte", value: "100" }])).toEqual([id(11)]);
      expect(listPrintings([{ kind: "price", operator: "lt", value: "1" }])).toEqual([]);
      expect(listPrintings([{ kind: "price", operator: "gt", value: "100" }])).toEqual([]);
      expect(listPrintings([set("ccc")])).toEqual([]);
      // A requested language is listed; without one only English is.
      expect(listPrintings([{ kind: "language", value: "ja" }])).toEqual([id(22)]);
      expect(listPrintings([rarity("rare")])).toEqual([id(11), id(31)]);
      expect(
        listPrintings([
          {
            kind: "any-of",
            branches: [
              [set("aaa"), rarity("rare")],
              [set("bbb"), rarity("common")],
            ],
          },
        ]),
      ).toEqual([id(11), id(12)]);
    });

    it("lists paper printings in a filtered set that has no English paper printing", () => {
      const add = (printing: number, setCode: string, language: string) => {
        addPaperPrinting(connection, {
          printingId: id(printing),
          oracleId: id(1),
          name: "Rule Card Alpha",
          setCode,
          collectorNumber: String(printing),
          language,
        });
      };
      add(41, "fff", "fr");
      add(42, "fff", "de");
      add(43, "eee", "en");
      add(44, "eee", "fr");
      const ungrouped = (filters: CatalogExplorerFilter[]) =>
        listCatalogCardNames(connection, { query: "rule card", filters, groupPrintings: false });

      const foreignOnly = ungrouped([set("fff")]);
      expect(foreignOnly.cards.map((card) => card.printingId).sort()).toEqual([id(41), id(42)]);
      expect(foreignOnly.totalCards).toBe(foreignOnly.cards.length);
      expect(foreignOnly.totalCards).toBe(2);

      const mixed = ungrouped([set("eee")]);
      expect(mixed.cards.map((card) => card.printingId).sort()).toEqual([id(43)]);
      expect(mixed.totalCards).toBe(mixed.cards.length);
      expect(mixed.totalCards).toBe(1);

      const anyOf = ungrouped([{ kind: "any-of", branches: [[set("fff")], [set("eee")]] }]);
      expect(anyOf.cards.map((card) => card.printingId).sort()).toEqual([id(41), id(42), id(43)]);
      expect(anyOf.totalCards).toBe(anyOf.cards.length);

      expect(listPrintings([])).toEqual([id(11), id(12), id(21), id(31), id(43)]);
      expect(listPrintings([])).not.toContain(id(41));
      expect(listPrintings([])).not.toContain(id(42));
    });

    it("needs one printing to meet every printing filter of a grouped card", () => {
      // Each filter alone keeps every card that has such a printing.
      expect(list({ filters: [set("aaa")] })).toEqual(["Alpha", "Beta"]);
      expect(list({ filters: [set("bbb")] })).toEqual(["Alpha", "Beta", "Gamma"]);
      expect(list({ filters: [rarity("rare")] })).toEqual(["Alpha", "Beta", "Gamma"]);
      expect(list({ filters: [{ kind: "language", value: "ja" }] })).toEqual(["Beta"]);
      expect(list({ filters: [{ kind: "finish", value: "foil" }] })).toEqual(["Alpha"]);
      expect(list({ filters: [{ kind: "price", operator: "lt", value: "5" }] })).toEqual(["Alpha"]);
      expect(list({ filters: [{ ...set("aaa"), negated: true } as CatalogExplorerFilter] })).toEqual(["Gamma"]);
      expect(list({ filters: [{ kind: "finish", value: "foil", negated: true }] })).toEqual(["Beta", "Gamma"]);

      expect(list({ filters: [set("aaa"), rarity("rare")] })).toEqual(["Alpha"]);
      expect(list({ filters: [set("aaa"), { kind: "language", value: "ja" }] })).toEqual([]);
      expect(list({ filters: [set("aaa"), { kind: "finish", value: "foil" }] })).toEqual([]);
      expect(list({ filters: [set("aaa"), { kind: "price", operator: "lt", value: "5" }] })).toEqual([]);
      expect(list({ filters: [set("bbb"), { kind: "price", operator: "lt", value: "5" }] })).toEqual(["Alpha"]);
      expect(list({ filters: [{ kind: "any-of", branches: [[set("aaa"), rarity("rare")], [set("zzz")]] }] })).toEqual([
        "Alpha",
      ]);
      expect(
        list({ filters: [set("aaa"), { kind: "any-of", branches: [[rarity("rare")], [rarity("mythic")]] }] }),
      ).toEqual(["Alpha"]);
    });

    it("sorts names Z to A with the same rows and no repeats across pages", () => {
      for (const groupPrintings of [true, false]) {
        for (const query of [undefined, "rule card"]) {
          const names = (direction: "asc" | "desc") =>
            listCatalogCardNames(connection, { query, groupPrintings, direction }).cards.map(
              (card) => card.canonicalName,
            );
          expect(names("desc")).toEqual(names("asc").reverse());
          const paged = Array.from({ length: names("desc").length }, (_, offset) =>
            listCatalogCardNames(connection, { query, groupPrintings, direction: "desc", offset, limit: 1 }).cards.map(
              (card) => (groupPrintings ? card.oracleId : card.printingId),
            ),
          ).flat();
          expect(new Set(paged).size).toBe(names("desc").length);
        }
      }
    });

    it("ranks a grouped card's rarity by its paper printings only", () => {
      connection.sqlite.prepare("UPDATE printings SET rarity = 'uncommon' WHERE printing_id = ?").run(id(22));
      // Beta's online-only mythic no longer lifts it above the paper rares.
      expect(list({ sort: "rarity", direction: "desc" })).toEqual(["Alpha", "Gamma", "Beta"]);
      expect(list({ sort: "rarity", direction: "asc" })).toEqual(["Beta", "Alpha", "Gamma"]);
    });
  });

  it("counts distinct set/collector printings and finish choices for grouped tiles", () => {
    const activeSource = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    // Fixture baseline: printings 001★ (-01) and 002a (-02) are two distinct prints;
    // -01 lists three finishes and -02 lists one.
    expect(listCatalogCardNames(connection, { query: "fixture" }).cards[0]).toMatchObject({
      printCount: 2,
      finishChoiceCount: 4,
    });
    const insertPrinting = connection.sqlite.prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
        collector_number, language, released_at, released_at_state, released_at_reason,
        rarity, rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'known', NULL, ?, 'tst', 'Synthetic Set', ?, ?, '2026-01-01', 'known', NULL, 'common', 'known', NULL, ?, 1, ?)
    `);
    const insertFinish = connection.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)");
    // A Japanese printing sharing 002a adds finishes without adding a print.
    insertPrinting.run(
      "20000000-0000-4000-8000-000000000004",
      "10000000-0000-4000-8000-000000000001",
      "Fixture Dawn // Fixture Dusk",
      "002a",
      "ja",
      '["paper"]',
      activeSource.id,
    );
    insertFinish.run("20000000-0000-4000-8000-000000000004", "nonfoil");
    insertFinish.run("20000000-0000-4000-8000-000000000004", "foil");
    expect(listCatalogCardNames(connection, { query: "fixture" }).cards[0]).toMatchObject({
      printCount: 2,
      finishChoiceCount: 6,
    });
    // A digital-only printing with finishes changes neither count.
    insertPrinting.run(
      "20000000-0000-4000-8000-000000000005",
      "10000000-0000-4000-8000-000000000001",
      "Fixture Dawn // Fixture Dusk",
      "003",
      "en",
      '["mtgo"]',
      activeSource.id,
    );
    insertFinish.run("20000000-0000-4000-8000-000000000005", "nonfoil");
    expect(listCatalogCardNames(connection, { query: "fixture" }).cards[0]).toMatchObject({
      printCount: 2,
      finishChoiceCount: 6,
    });
  });

  it("normalizes case, punctuation, spacing, and combining marks deterministically", () => {
    expect(normalizeCatalogName("  ÁYLI,  Eternal—Pilgrim  ")).toBe("ayli eternal pilgrim");
    expect(normalizeCatalogName("Fixture Dawn // Fixture Dusk")).toBe("fixture dawn fixture dusk");
    expect(normalizeCatalogName("_____")).toBe("_____");
  });

  it("labels non-ordinary card kinds from the first face type line", () => {
    const labels: Array<[string, string | undefined]> = [
      ["Token Creature — Human", "Token"],
      ["Emblem — Fixture", "Emblem"],
      ["Plane — Fixture", "Plane"],
      ["Phenomenon", "Phenomenon"],
      ["Scheme — Fixture", "Scheme"],
      ["Vanguard — Fixture", "Vanguard"],
      ["Conspiracy — Fixture", "Conspiracy"],
      ["Dungeon — Fixture", "Dungeon"],
      ["Stickers — Fixture", "Sticker sheet"],
      ["Hero — Fixture", "Hero card"],
      ["Rank — Fixture", "Rank card"],
      ["Card", "Game piece"],
      ["Creature — Attraction", "Attraction"],
      ["Creature — Contraption", "Contraption"],
      ["Planeswalker — Jace", undefined],
      ["Legendary Creature — Human Hero", undefined],
      ["Creature — Fixture // Plane — Fixture", undefined],
      ["Plane — Fixture // Creature — Fixture", "Plane"],
    ];
    for (const [typeLine, label] of labels) expect(cardKindFromTypeLine(typeLine), typeLine).toBe(label);
  });

  it("labels a plane match with its card kind and leaves an ordinary card unlabelled", () => {
    const source = activeSourceId(connection);
    const planeId = "10000000-0000-4000-8000-000000000041";
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
         VALUES (?, 'Fixture Plane', 'normal', '[]', 1, ?)`,
      )
      .run(planeId, source);
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
         VALUES (?, 'primary', -1, 'Fixture Plane', 'fixture plane', ?)`,
      )
      .run(planeId, source);
    connection.sqlite
      .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, 0, ?, ?)")
      .run(planeId, "Fixture Plane", JSON.stringify({ typeLine: { state: "known", value: "Plane — Fixture" } }));
    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000041",
      oracleId: planeId,
      name: "Fixture Plane",
      collectorNumber: "041",
    });
    expect(searchCatalog(connection, "fixture plane")[0]?.cardKind).toBe("Plane");
    expect(searchCatalog(connection, "fixture dawn")[0]?.cardKind).toBeUndefined();
  });

  it("resolves exact Oracle IDs, printing IDs, canonical names, faces, and printed names", () => {
    expect(
      resolveCatalogReference(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
      matchedBy: ["oracle-id"],
    });
    expect(
      resolveCatalogReference(connection, {
        printingId: "20000000-0000-4000-8000-000000000001",
        name: "フィクスチャーの夜明け",
      }),
    ).toMatchObject({
      state: "resolved",
      printingId: "20000000-0000-4000-8000-000000000001",
      oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
      matchedBy: ["printing-id", "name"],
    });
    expect(resolveCatalogReference(connection, { name: "Fixture Dusk" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000001" },
      matchedBy: ["name"],
    });

    expect(searchCatalog(connection, "fixture dus")).toEqual([
      expect.objectContaining({
        canonicalName: "Fixture Dawn // Fixture Dusk",
        matchedName: "Fixture Dusk",
        matchKind: "face",
        faceIndex: 1,
      }),
    ]);
    expect(searchCatalog(connection, "フィクスチャー")).toEqual([
      expect.objectContaining({
        matchKind: "printed",
        printingId: "20000000-0000-4000-8000-000000000001",
      }),
    ]);
  });

  it("prefers exact canonical spelling before punctuation or Unicode-normalized fallback", () => {
    const source = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as {
      id: string;
    };
    const insertOracle = connection.sqlite.prepare(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'normal', '[]', 1, ?)
    `);
    const insertAlias = connection.sqlite.prepare(`
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      ) VALUES (?, 'primary', -1, ?, ?, ?)
    `);
    const cards = [
      ["10000000-0000-4000-8000-000000000010", "Rampant Growth"],
      ["10000000-0000-4000-8000-000000000011", "Rampant, Growth"],
      ["10000000-0000-4000-8000-000000000012", "Áether Adept"],
      ["10000000-0000-4000-8000-000000000013", "Aether Adept"],
    ] as const;
    for (const [oracleId, name] of cards) {
      insertOracle.run(oracleId, name, source.id);
      insertAlias.run(oracleId, name, normalizeCatalogName(name), source.id);
    }

    expect(resolveCatalogReference(connection, { name: "rAmPaNt GrOwTh" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000010" },
      canonicalName: "Rampant Growth",
      matchedBy: ["name"],
    });
    expect(resolveCatalogReference(connection, { name: "RAMPANT, GROWTH" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000011" },
      canonicalName: "Rampant, Growth",
    });
    expect(resolveCatalogReference(connection, { name: "Rampant—Growth" })).toMatchObject({
      state: "ambiguous",
      candidates: expect.arrayContaining([
        expect.objectContaining({ oracleId: "10000000-0000-4000-8000-000000000010" }),
        expect.objectContaining({ oracleId: "10000000-0000-4000-8000-000000000011" }),
      ]),
    });
    expect(resolveCatalogReference(connection, { name: "A\u0301ether Adept" })).toMatchObject({
      state: "resolved",
      oracleId: { state: "known", value: "10000000-0000-4000-8000-000000000012" },
      canonicalName: "Áether Adept",
    });
  });

  it("reports conflicts, non-playable pieces, missing IDs, and ambiguous names explicitly", () => {
    expect(
      resolveCatalogReference(connection, {
        printingId: "20000000-0000-4000-8000-000000000001",
        name: "Different Fixture",
      }),
    ).toMatchObject({ state: "conflict", reason: "name-mismatch" });
    expect(resolveCatalogReference(connection, { name: "Fixture Extra" })).toEqual({
      state: "unresolved",
      reason: "name-matches-non-playable-piece",
      relatedPrintingIds: ["20000000-0000-4000-8000-000000000003"],
    });
    expect(
      resolveCatalogReference(connection, {
        printingId: "99999999-9999-4999-8999-999999999999",
      }),
    ).toEqual({ state: "unresolved", reason: "printing-id-not-found" });

    connection.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '40000000-0000-4000-8000-000000000099', 'scryfall', 'all_cards',
        NULL, 'unknown', 'not-in-source', '2026-09-12T00:00:00.000Z',
        '${"9".repeat(64)}', 'scryfall-card-object-v1', 'superseded'
      );
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      ) VALUES (
        '10000000-0000-4000-8000-000000000099', 'Superseded Extra', 'token', '[]', 1,
        '40000000-0000-4000-8000-000000000099'
      );
    `);
    expect(
      resolveCatalogReference(connection, {
        oracleId: "10000000-0000-4000-8000-000000000099",
      }),
    ).toEqual({ state: "unresolved", reason: "oracle-id-not-found" });

    connection.sqlite.exec(`
      INSERT INTO oracle_cards (
        oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id
      )
      SELECT
        '10000000-0000-4000-8000-000000000002', 'Other Fixture', 'normal', '[]', 1, id
      FROM source_snapshots WHERE status = 'active';
      INSERT INTO oracle_name_aliases (
        oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id
      )
      SELECT
        '10000000-0000-4000-8000-000000000002', 'primary', -1,
        'Fixture Dawn // Fixture Dusk', 'fixture dawn fixture dusk', id
      FROM source_snapshots WHERE status = 'active';
    `);
    expect(resolveCatalogReference(connection, { name: "Fixture Dawn // Fixture Dusk" })).toMatchObject({
      state: "ambiguous",
      reason: "name-matches-multiple-oracle-identities",
      candidates: expect.arrayContaining([
        expect.objectContaining({ oracleId: "10000000-0000-4000-8000-000000000001" }),
        expect.objectContaining({ oracleId: "10000000-0000-4000-8000-000000000002" }),
      ]),
    });
  });
});

describe("collection representative printing selection", () => {
  it("uses active paper English printings, earliest known release, and stable ties without artwork", () => {
    const baseline = selectCatalogRepresentativePrinting(connection, {
      oracleId: "10000000-0000-4000-8000-000000000001",
    });
    expect(baseline).toMatchObject({
      state: "selected",
      policy: "catalog-representative-v1",
      requestedLanguage: "en",
      languageDefaulted: true,
      printingId: "20000000-0000-4000-8000-000000000002",
      setCode: "tst",
      collectorNumber: "002a",
      language: "en",
    });
    connection.sqlite
      .prepare("DELETE FROM printing_images WHERE printing_id = ?")
      .run("20000000-0000-4000-8000-000000000002");
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000002" });

    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000010",
      collectorNumber: "010",
      releasedAt: "2025-01-01",
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000010" });

    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000011",
      collectorNumber: "011",
      setCode: "zzz",
      releasedAt: "2024-01-01",
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000011" });

    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000012",
      releasedAt: "2020-01-01",
      gamesJson: '["mtgo"]',
    });
    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000013",
      releasedAt: "2020-01-01",
      setName: "Fixture Front Card Set",
    });
    const supersededSourceId = addSupersededSource(connection);
    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000014",
      releasedAt: "2020-01-01",
      sourceSnapshotId: supersededSourceId,
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000011" });

    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000016",
      collectorNumber: "001",
      setCode: "aaa",
      releasedAt: "2024-01-01",
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000016" });
    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000015",
      collectorNumber: "001",
      setCode: "aaa",
      releasedAt: "2024-01-01",
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000015" });
  });

  it("uses a digital printing in the same order only when the card has no paper printing in any language", () => {
    const oracleId = "10000000-0000-4000-8000-000000000030";
    connection.sqlite
      .prepare(
        "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Digital Fixture', 'normal', '[]', 1, ?)",
      )
      .run(oracleId, activeSourceId(connection));
    const add = (suffix: string, releasedAt: string, gamesJson: string, language = "en") =>
      addPaperPrinting(connection, {
        printingId: `20000000-0000-4000-8000-0000000000${suffix}`,
        oracleId,
        name: "Digital Fixture",
        collectorNumber: suffix,
        releasedAt,
        gamesJson,
        language,
      });
    add("31", "2025-01-01", '["arena"]');
    add("32", "2024-01-01", '["mtgo"]');
    expect(selectCatalogRepresentativePrinting(connection, { oracleId })).toMatchObject({
      state: "selected",
      printingId: "20000000-0000-4000-8000-000000000032",
    });
    expect(selectCatalogRepresentativePrinting(connection, { oracleId, finish: "foil" })).toMatchObject({
      state: "unavailable",
      reason: "finish-not-supported",
    });
    expect(selectCatalogRepresentativePrinting(connection, { oracleId, paperOnly: true })).toMatchObject({
      state: "unavailable",
      reason: "no-eligible-printing",
    });
    add("33", "2026-01-01", '["paper"]', "ja");
    expect(selectCatalogRepresentativePrinting(connection, { oracleId })).toMatchObject({
      state: "unavailable",
      reason: "no-eligible-printing",
    });
  });

  it("honors explicit language and finish filters without falling back to English", () => {
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
        language: "ja",
      }),
    ).toMatchObject({
      state: "selected",
      printingId: "20000000-0000-4000-8000-000000000001",
      requestedLanguage: "ja",
      languageDefaulted: false,
      language: "ja",
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
        language: "ja",
        finish: "foil",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000001" });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
        language: "ko",
      }),
    ).toMatchObject({
      state: "unavailable",
      reason: "language-not-supported",
      requestedLanguage: "ko",
      languageDefaulted: false,
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
        finish: "foil",
      }),
    ).toMatchObject({
      state: "unavailable",
      reason: "finish-not-supported",
      requestedLanguage: "en",
      languageDefaulted: true,
      requestedFinish: "foil",
    });

    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000020",
      collectorNumber: "020",
      releasedAt: "2025-01-01",
      finishes: ["nonfoil", "foil"],
    });
    expect(
      selectCatalogRepresentativePrinting(connection, {
        oracleId: "10000000-0000-4000-8000-000000000001",
        finish: "foil",
      }),
    ).toMatchObject({ state: "selected", printingId: "20000000-0000-4000-8000-000000000020" });
  });
});

describe("sharp pictures first (#2007)", () => {
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const older = "20000000-0000-4000-8000-000000000040";
  const newer = "20000000-0000-4000-8000-000000000041";
  const addPicture = (printingId: string, status: string) =>
    connection.sqlite
      .prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri, small_uri_state,
        normal_uri, normal_uri_state, source_snapshot_id)
        VALUES (?, -1, ?, 'https://x/s.jpg', 'known', 'https://x/n.jpg', 'known', ?)`)
      .run(printingId, status, activeSourceId(connection));
  const directoryPick = (options: Parameters<typeof listCatalogCardNames>[1] = {}) =>
    listCatalogCardNames(connection, options).cards.find((card) => card.oracleId === oracleId)?.printingId;

  beforeEach(() => {
    connection.sqlite.exec(
      "UPDATE printing_images SET image_status = 'lowres' WHERE printing_id = '20000000-0000-4000-8000-000000000002'",
    );
    addPaperPrinting(connection, { printingId: older, collectorNumber: "040", releasedAt: "2020-01-01" });
    addPaperPrinting(connection, { printingId: newer, collectorNumber: "041", releasedAt: "2024-01-01" });
    addPicture(older, "lowres");
  });

  it("shows a newer printing with a sharp picture before an older low-resolution one", () => {
    addPicture(newer, "highres_scan");
    expect(directoryPick()).toBe(newer);
    expect(directoryPick({ sort: "price" })).toBe(newer);
    expect(selectCatalogRepresentativePrinting(connection, { oracleId })).toMatchObject({ printingId: newer });
    expect(searchCatalog(connection, "fixture dawn")[0]?.preview?.printingId).toBe(newer);
  });

  it("keeps the earliest printing when no printing has a sharp picture", () => {
    addPicture(newer, "placeholder");
    expect(directoryPick()).toBe(older);
    expect(selectCatalogRepresentativePrinting(connection, { oracleId })).toMatchObject({ printingId: older });
  });

  it("keeps the highest rarity first in the rarity sort, and the sharp picture only within it", () => {
    addPicture(newer, "highres_scan");
    const setRarity = connection.sqlite.prepare(
      "UPDATE printings SET rarity = ?, rarity_state = 'known', rarity_reason = NULL WHERE printing_id = ?",
    );
    setRarity.run("mythic", older);
    setRarity.run("common", newer);
    expect(directoryPick({ sort: "rarity", direction: "desc" })).toBe(older);
    setRarity.run("mythic", newer);
    expect(directoryPick({ sort: "rarity", direction: "desc" })).toBe(newer);
  });
});

describe("related token and game-piece links", () => {
  const tokenPrintingId = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
  const addTokenPrinting = (printingId: string, language: string, collectorNumber = "T9") => {
    const source = tokenPrintingId(3);
    connection.sqlite.exec("DROP TABLE IF EXISTS temp.token_printing_clone");
    connection.sqlite.exec(
      `CREATE TEMP TABLE token_printing_clone AS SELECT * FROM printings WHERE printing_id = '${source}'`,
    );
    connection.sqlite
      .prepare(
        "UPDATE token_printing_clone SET printing_id = ?, language = ?, collector_number = ?, oracle_id = NULL, oracle_id_state = 'unknown', oracle_id_reason = 'not-applicable'",
      )
      .run(printingId, language, collectorNumber);
    connection.sqlite.exec("INSERT INTO printings SELECT * FROM token_printing_clone");
    connection.sqlite.exec("DROP TABLE temp.token_printing_clone");
    connection.sqlite
      .prepare(
        `INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
         VALUES (?, 'Fixture Extra', 'fixture extra', ?, ?)`,
      )
      .run(printingId, language, activeSourceId(connection));
    connection.sqlite
      .prepare(
        `INSERT INTO printing_images (
          printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
          normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
        ) SELECT ?, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
          normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
        FROM printing_images WHERE printing_id = ?`,
      )
      .run(printingId, source);
  };
  const relateToken = (sourcePrintingId: string, relatedPrintingId: string, typeLine = "Token Creature — Fixture") => {
    connection.sqlite
      .prepare(
        `INSERT INTO card_relations (
          source_printing_id, related_scryfall_id, component, related_name, related_normalized_name,
          related_type_line, related_printing_id, resolution_state, resolution_reason, source_snapshot_id
        ) VALUES (?, ?, 'token', 'Fixture Extra', 'fixture extra', ?, ?, 'resolved', NULL, ?)`,
      )
      .run(sourcePrintingId, relatedPrintingId, typeLine, relatedPrintingId, activeSourceId(connection));
  };

  it("keeps resolved and unresolved related pieces with every producing printing", () => {
    const pieces = getRelatedGamePiecesForOracle(connection, "10000000-0000-4000-8000-000000000001");
    expect(pieces).toEqual([
      expect.objectContaining({
        relatedScryfallId: "20000000-0000-4000-8000-000000000003",
        component: "token",
        name: "Fixture Extra",
        resolution: {
          state: "resolved",
          printingId: "20000000-0000-4000-8000-000000000003",
        },
        producers: expect.arrayContaining([
          expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000001" }),
          expect.objectContaining({ printingId: "20000000-0000-4000-8000-000000000002" }),
        ]),
      }),
      expect.objectContaining({
        relatedScryfallId: "20000000-0000-4000-8000-000000000099",
        name: "Missing Fixture Token",
        resolution: { state: "unresolved", reason: "not-in-snapshot" },
      }),
    ]);
    // The deck read keeps the resolved token with its printing and the unresolved one with no printing (no image).
    const tokens = getDeckTokenRelations(connection, ["10000000-0000-4000-8000-000000000001"]);
    expect(tokens).toHaveLength(2);
    expect(tokens[0]).toMatchObject({
      name: "Fixture Extra",
      typeLine: "Token Creature — Fixture",
      image: { printingId: "20000000-0000-4000-8000-000000000003", faceIndex: -1 },
      creators: [{ oracleId: "10000000-0000-4000-8000-000000000001" }],
    });
    expect(tokens[1]).toMatchObject({ name: "Missing Fixture Token" });
    expect(tokens[1]).not.toHaveProperty("image");
    expect(getDeckTokenRelations(connection, [])).toEqual([]);
    expect(getDeckTokenRelations(connection, ["00000000-0000-4000-8000-000000000000"])).toEqual([]);
    expect(searchRelatedGamePieces(connection, "fixture extra")).toEqual([
      expect.objectContaining({
        name: "Fixture Extra",
        resolution: expect.objectContaining({ state: "resolved" }),
      }),
    ]);
  });

  it("lists token printings by name and type line for the saved-token picker", () => {
    expect(listTokenPrintings(connection, { name: "fixture extra", typeLine: "Token Creature — Fixture" })).toEqual([
      {
        printingId: "20000000-0000-4000-8000-000000000003",
        name: "Fixture Extra",
        typeLine: "Token Creature — Fixture",
        setCode: "tst",
        setName: "Test Fixture Set",
        collectorNumber: "T1",
        lang: "en",
        faceIndex: -1,
      },
    ]);
    // The catalog language reaches the picker so it can hide other-language printings.
    connection.sqlite
      .prepare("UPDATE printings SET language = 'ja' WHERE printing_id = ?")
      .run("20000000-0000-4000-8000-000000000003");
    expect(listTokenPrintings(connection, { name: "fixture extra" })[0]).toMatchObject({ lang: "ja" });
    // The token relation knows this printing's type line, so a different type does not match it.
    expect(listTokenPrintings(connection, { name: "Fixture Extra", typeLine: "Token Artifact — Treasure" })).toEqual(
      [],
    );
    expect(listTokenPrintings(connection, { name: "Missing Fixture Token" })).toEqual([]);
    expect(listTokenPrintings(connection, { name: "  " })).toEqual([]);
  });

  it("lists one deck token per identity, merging creators and printings", () => {
    const oracleA = "10000000-0000-4000-8000-000000000001";
    const oracleB = "10000000-0000-4000-8000-000000000002";
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
         VALUES (?, 'Other Fixture', 'normal', '[]', 1, ?)`,
      )
      .run(oracleB, activeSourceId(connection));
    addPaperPrinting(connection, { printingId: "20000000-0000-4000-8000-000000000030", collectorNumber: "030" });
    addPaperPrinting(connection, {
      printingId: "20000000-0000-4000-8000-000000000031",
      oracleId: oracleB,
      name: "Other Fixture",
      collectorNumber: "031",
    });
    const relate = connection.sqlite.prepare(
      `INSERT INTO card_relations (
        source_printing_id, related_scryfall_id, component, related_name, related_normalized_name,
        related_type_line, resolution_state, resolution_reason, source_snapshot_id
      ) VALUES (?, ?, 'token', 'Fixture Extra', 'fixture extra', ?, 'unresolved', 'not-in-snapshot', ?)`,
    );
    // Another printing of the same card and another card both create "Fixture Extra" through
    // different Scryfall ids; the stored type line differs only in case and spacing.
    relate.run(
      "20000000-0000-4000-8000-000000000030",
      "20000000-0000-4000-8000-000000000050",
      "Token Creature — Fixture",
      activeSourceId(connection),
    );
    relate.run(
      "20000000-0000-4000-8000-000000000031",
      "20000000-0000-4000-8000-000000000051",
      "token creature —  fixture",
      activeSourceId(connection),
    );

    const tokens = getDeckTokenRelations(connection, [oracleB, oracleA]);
    expect(tokens.map((token) => token.name)).toEqual(["Fixture Extra", "Missing Fixture Token"]);
    expect(tokens[0]).toMatchObject({
      // The id that has an image wins over the unresolved ones.
      relatedScryfallId: "20000000-0000-4000-8000-000000000003",
      image: { printingId: "20000000-0000-4000-8000-000000000003", faceIndex: -1 },
      creators: [{ oracleId: oracleA }, { oracleId: oracleB, name: "Other Fixture" }],
    });
    expect(tokens[0]!.creators).toHaveLength(2);
  });

  it("prefers an English related token printing over a non-English one", () => {
    const japanese = tokenPrintingId(3);
    const english = tokenPrintingId(4);
    connection.sqlite.prepare("UPDATE printings SET language = 'ja' WHERE printing_id = ?").run(japanese);
    addTokenPrinting(english, "en", "T4");
    relateToken(tokenPrintingId(2), english);
    const tokens = getDeckTokenRelations(connection, ["10000000-0000-4000-8000-000000000001"]);
    expect(tokens[0]).toMatchObject({
      name: "Fixture Extra",
      relatedScryfallId: english,
      image: { printingId: english, faceIndex: -1 },
    });
  });

  it("falls back to an English printing of the same token when only a non-English related printing exists", () => {
    const japanese = tokenPrintingId(3);
    const english = tokenPrintingId(4);
    connection.sqlite.prepare("UPDATE printings SET language = 'ja' WHERE printing_id = ?").run(japanese);
    addTokenPrinting(english, "en", "T4");
    // The relation carries the printing's type line without making it a token of the requested card.
    relateToken(japanese, english);
    const tokens = getDeckTokenRelations(connection, ["10000000-0000-4000-8000-000000000001"]);
    expect(tokens[0]).toMatchObject({
      name: "Fixture Extra",
      relatedScryfallId: english,
      image: { printingId: english, faceIndex: -1 },
    });
  });

  it("keeps a non-English related token printing when no English printing has the same name and type line", () => {
    const japanese = tokenPrintingId(3);
    connection.sqlite.prepare("UPDATE printings SET language = 'ja' WHERE printing_id = ?").run(japanese);
    const tokens = getDeckTokenRelations(connection, ["10000000-0000-4000-8000-000000000001"]);
    expect(tokens[0]).toMatchObject({
      relatedScryfallId: japanese,
      image: { printingId: japanese, faceIndex: -1 },
    });
    const english = tokenPrintingId(4);
    addTokenPrinting(english, "en", "T4");
    relateToken(japanese, english, "Token Artifact — Treasure");
    const stillJapanese = getDeckTokenRelations(connection, ["10000000-0000-4000-8000-000000000001"]);
    expect(stillJapanese[0]).toMatchObject({
      relatedScryfallId: japanese,
      image: { printingId: japanese, faceIndex: -1 },
    });
  });
});

function bulkItem(compressedSize: number): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000002",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}

describe("card versions (#463)", () => {
  const oracle = (suffix: string) => `10000000-0000-4000-8000-0000000000${suffix}`;
  const printing = (suffix: string) => `20000000-0000-4000-8000-0000000000${suffix}`;
  const addCard = (suffix: string, name: string) => {
    const source = activeSourceId(connection);
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
         VALUES (?, ?, 'normal', '[]', 1, ?)`,
      )
      .run(oracle(suffix), name, source);
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
         VALUES (?, 'primary', -1, ?, ?, ?)`,
      )
      .run(oracle(suffix), name, normalizeCatalogName(name), source);
  };
  const addPrinting = (suffix: string, card: string, name: string, gamesJson: string, promoTypes?: string) => {
    addPaperPrinting(connection, {
      printingId: printing(suffix),
      oracleId: oracle(card),
      name,
      collectorNumber: suffix,
      gamesJson,
    });
    connection.sqlite
      .prepare("UPDATE printings SET promo_types_json = ? WHERE printing_id = ?")
      .run(promoTypes ?? null, printing(suffix));
  };
  const list = (version?: "all" | "arena" | "mtgo", groupPrintings = true) =>
    listCatalogCardNames(connection, {
      groupPrintings,
      query: "version",
      filters: version ? [{ kind: "card-version", value: version }] : [],
    }).cards.map(({ canonicalName, platforms, versionKind }) => [canonicalName, versionKind, ...(platforms ?? [])]);

  const addVersions = () => {
    addCard("51", "Version Original");
    addPrinting("51", "51", "Version Original", '["arena","paper"]');
    // Digital printings of a paper card: never a card of their own.
    addPrinting("52", "51", "Version Original", '["mtgo"]');
    addCard("53", "A-Version Original");
    // Scryfall's marker for a rebalance is the promo type "rebalanced".
    addPrinting("53", "53", "A-Version Original", '["arena"]', '["rebalanced"]');
    addCard("54", "Version Arena");
    addPrinting("54", "54", "Version Arena", '["arena"]', "[]");
    addCard("55", "Version Online");
    addPrinting("55", "55", "Version Online", '["mtgo"]');
    addCard("56", "Version Nowhere");
    addPrinting("56", "56", "Version Nowhere", "[]");
    addCard("57", "A-Version Named Only");
    addPrinting("57", "57", "A-Version Named Only", '["arena"]');
  };

  it("lists paper cards by default and digital cards, with their facts, only when asked", () => {
    addVersions();
    expect(list()).toEqual([["Version Original", "paper", "paper", "arena", "mtgo"]]);
    expect(list("all")).toEqual([
      // The name alone never marks a rebalance.
      ["A-Version Named Only", "digital-only", "arena"],
      ["A-Version Original", "rebalanced", "arena"],
      ["Version Arena", "digital-only", "arena"],
      ["Version Nowhere", "unknown"],
      ["Version Online", "digital-only", "mtgo"],
      ["Version Original", "paper", "paper", "arena", "mtgo"],
    ]);
    expect(list("arena").map(([name]) => name)).toEqual([
      "A-Version Named Only",
      "A-Version Original",
      "Version Arena",
    ]);
    expect(list("mtgo").map(([name]) => name)).toEqual(["Version Online"]);
    // The paper card's tile reads the same in All: its own paper printing and counts.
    const [paperTile] = listCatalogCardNames(connection, { query: "version" }).cards;
    expect(
      listCatalogCardNames(connection, { query: "version", filters: [{ kind: "card-version", value: "all" }] }).cards,
    ).toContainEqual(paperTile);
  });

  it("reads each printing's own facts in the one-tile-per-printing list", () => {
    addVersions();
    expect(list(undefined, false)).toEqual([["Version Original", "paper", "paper", "arena"]]);
    expect(list("mtgo", false)).toEqual([
      ["Version Online", "digital-only", "mtgo"],
      ["Version Original", "digital-only", "mtgo"],
    ]);
    expect(list("all", false)).toHaveLength(7);
  });

  it("keeps a lone version choice on the same list as the filtered path", () => {
    addVersions();
    for (const groupPrintings of [true, false])
      for (const value of ["all", "arena", "mtgo"] as const) {
        const ids = (filters: CatalogExplorerFilter[]) => {
          const page = listCatalogCardNames(connection, { groupPrintings, filters });
          return [page.totalCards, ...page.cards.map((card) => card.printingId)];
        };
        const version = { kind: "card-version", value } as const;
        expect(ids([version])).toEqual(ids([version, { kind: "color-count", value: 5 }]));
      }
  });

  it("offers only the platforms that have something to list", () => {
    const platforms = (groupPrintings = true) => listCatalogCardNames(connection, { groupPrintings }).digitalPlatforms;
    expect(platforms()).toEqual([]);
    addCard("51", "Version Original");
    addPrinting("51", "51", "Version Original", '["paper"]');
    addPrinting("52", "51", "Version Original", '["mtgo"]');
    expect(platforms()).toEqual([]);
    expect(platforms(false)).toEqual(["mtgo"]);
    addCard("54", "Version Arena");
    addPrinting("54", "54", "Version Arena", '["arena"]');
    expect(platforms()).toEqual(["arena"]);
  });

  it("lists a digital card's own printings and still leaves a paper card's digital ones out", () => {
    addVersions();
    const browse = (suffix: string) => {
      const result = getPrintingBrowser(connection, { oracleId: oracle(suffix) });
      if (result.state !== "resolved") throw new Error("Fixture card did not resolve");
      return {
        card: [result.card.versionKind, ...result.card.platforms],
        eligible: result.variants.filter((variant) => variant.eligible).map((variant) => variant.printingId),
        excluded: result.variants.filter((variant) => !variant.eligible).map((variant) => variant.versionKind),
      };
    };
    expect(browse("54")).toEqual({ card: ["digital-only", "arena"], eligible: [printing("54")], excluded: [] });
    expect(browse("53").card).toEqual(["rebalanced", "arena"]);
    expect(browse("56")).toEqual({ card: ["unknown"], eligible: [printing("56")], excluded: [] });
    expect(browse("51")).toEqual({
      card: ["paper", "paper", "arena", "mtgo"],
      eligible: [printing("51")],
      excluded: ["digital-only"],
    });
  });

  it("never resolves a digital card for a paper deck or a paper search", () => {
    addVersions();
    expect(searchCatalog(connection, "version").map((match) => match.canonicalName)).toEqual(["Version Original"]);
    expect(resolveCatalogReference(connection, { name: "Version Arena" }).state).toBe("resolved");
    for (const name of ["Version Arena", "Version Online", "A-Version Original", "Version Nowhere"]) {
      const refused = { state: "unresolved", reason: "no-paper-printing" };
      expect(resolvePaperCatalogReference(connection, { name })).toEqual(refused);
      expect(previewPlaintextDeckImport(connection, `1 ${name}`).rows[0]?.resolution).toEqual(refused);
      expect(previewDeckFileImport(connection, `1 ${name}`, "manabox-deck-text-v1").rows[0]?.resolution).toEqual(
        refused,
      );
    }
    // One wrong letter does not reach a digital card either.
    expect(previewDeckFileImport(connection, "1 Version Arenn", "manabox-deck-text-v1").rows[0]?.state).toBe(
      "unresolved",
    );
    expect(resolvePaperCatalogReference(connection, { name: "Version Original" })).toMatchObject({
      state: "resolved",
      oracleId: { value: oracle("51") },
    });
  });

  it("prefers the paper card when a digital card shares its name", () => {
    addVersions();
    addCard("58", "Version Original");
    addPrinting("58", "58", "Version Original", '["arena"]');
    expect(resolveCatalogReference(connection, { name: "Version Original" }).state).toBe("ambiguous");
    expect(resolvePaperCatalogReference(connection, { name: "Version Original" })).toMatchObject({
      state: "resolved",
      oracleId: { value: oracle("51") },
    });
  });

  it("reads card data that stores no promo types", () => {
    addVersions();
    connection.sqlite.exec("ALTER TABLE printings DROP COLUMN promo_types_json");
    const facts = cardVersionFacts(connection, "oracle_id", [oracle("53"), oracle("51"), oracle("99")]);
    expect(facts.get(oracle("53"))).toEqual({ platforms: ["arena"], versionKind: "digital-only" });
    expect(facts.get(oracle("51"))?.versionKind).toBe("paper");
    expect(facts.has(oracle("99"))).toBe(false);
  });
});

function addPaperPrinting(
  connection: DatabaseConnection,
  options: {
    printingId: string;
    oracleId?: string;
    name?: string;
    setCode?: string;
    setName?: string;
    collectorNumber?: string;
    language?: string;
    releasedAt?: string;
    gamesJson?: string;
    sourceSnapshotId?: string;
    finishes?: readonly string[];
  },
): void {
  connection.sqlite
    .prepare(`
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at, released_at_state, released_at_reason,
      games_json, schema_version, source_snapshot_id
    ) VALUES (?, ?, 'known', NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `)
    .run(
      options.printingId,
      options.oracleId ?? "10000000-0000-4000-8000-000000000001",
      options.name ?? "Fixture Dawn // Fixture Dusk",
      options.setCode ?? "tst",
      options.setName ?? "Synthetic Set",
      options.collectorNumber ?? "900",
      options.language ?? "en",
      options.releasedAt ?? null,
      options.releasedAt ? "known" : "unknown",
      options.releasedAt ? null : "not-in-source",
      options.gamesJson ?? '["paper"]',
      options.sourceSnapshotId ?? activeSourceId(connection),
    );
  const insertFinish = connection.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)");
  for (const finish of options.finishes ?? ["nonfoil"]) insertFinish.run(options.printingId, finish);
}

function activeSourceId(connection: DatabaseConnection): string {
  return (connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status = 'active'").get() as { id: string })
    .id;
}

function addSupersededSource(connection: DatabaseConnection): string {
  const id = "40000000-0000-4000-8000-000000000098";
  connection.sqlite.exec(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    )
    SELECT
      '${id}', provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, '${"9".repeat(64)}', source_schema, 'superseded'
    FROM source_snapshots WHERE status = 'active'
  `);
  return id;
}

describe("search ranking under many printings", () => {
  it("keeps other cards in the result when one name has hundreds of printed aliases", () => {
    const zeta = "10000000-0000-4000-8000-0000000000ff";
    connection.sqlite.pragma("foreign_keys = OFF");
    connection.sqlite.exec(
      "CREATE TEMP TABLE zeta_oracle AS SELECT * FROM oracle_cards WHERE oracle_id = '10000000-0000-4000-8000-000000000001'",
    );
    connection.sqlite.exec(`UPDATE zeta_oracle SET oracle_id = '${zeta}', name = 'Fixture Zeta'`);
    connection.sqlite.exec("INSERT INTO oracle_cards SELECT * FROM zeta_oracle");
    connection.sqlite.exec(
      "CREATE TEMP TABLE zeta_alias AS SELECT * FROM oracle_name_aliases WHERE oracle_id = '10000000-0000-4000-8000-000000000001' AND alias_kind = 'primary'",
    );
    connection.sqlite.exec(
      `UPDATE zeta_alias SET oracle_id = '${zeta}', name = 'Fixture Zeta', normalized_name = 'fixture zeta'`,
    );
    connection.sqlite.exec("INSERT INTO oracle_name_aliases SELECT * FROM zeta_alias");
    connection.sqlite.exec(
      `UPDATE printings SET oracle_id = '${zeta}', oracle_id_state = 'known', oracle_id_reason = NULL, games_json = '["paper"]' WHERE name = 'Fixture Extra'`,
    );
    connection.sqlite.pragma("foreign_keys = ON");
    const base = searchCatalog(connection, "fixture").map((match) => match.oracleId);
    expect(base.length).toBeGreaterThan(1);
    const source = connection.sqlite
      .prepare("SELECT printing_id FROM printings WHERE oracle_id = ? LIMIT 1")
      .get(base[0]) as {
      printing_id: string;
    };
    connection.sqlite.pragma("foreign_keys = OFF");
    for (let index = 0; index < 300; index++) {
      const clone = `30000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
      connection.sqlite.exec("DROP TABLE IF EXISTS temp.clone_row");
      connection.sqlite.exec(
        `CREATE TEMP TABLE clone_row AS SELECT * FROM printings WHERE printing_id = '${source.printing_id}'`,
      );
      connection.sqlite.exec(`UPDATE clone_row SET printing_id = '${clone}', collector_number = 'c${index}'`);
      connection.sqlite.exec("INSERT INTO printings SELECT * FROM clone_row");
      connection.sqlite.exec(
        `CREATE TEMP TABLE IF NOT EXISTS clone_alias AS SELECT * FROM printing_name_aliases WHERE 0`,
      );
      connection.sqlite.exec("DELETE FROM clone_alias");
      connection.sqlite.exec(
        `INSERT INTO clone_alias SELECT * FROM printing_name_aliases WHERE printing_id = '${source.printing_id}'`,
      );
      connection.sqlite.exec(`UPDATE clone_alias SET printing_id = '${clone}', normalized_name = 'fixture'`);
      connection.sqlite.exec("INSERT INTO printing_name_aliases SELECT * FROM clone_alias");
    }
    connection.sqlite.pragma("foreign_keys = ON");
    expect(
      searchCatalog(connection, "fixture")
        .map((match) => match.oracleId)
        .sort(),
    ).toEqual([...base].sort());
  });

  it("fills the page from exact/prefix names before scanning containment-only aliases", () => {
    const names = [
      "Fixture Kiwi",
      ...Array.from({ length: 12 }, (_, index) => `Fixture Kiwi ${String(index).padStart(2, "0")}`),
    ];
    const containsOnly = ["A Fixture Kiwi Contains", "Zz Fixture Kiwi Later"];
    connection.sqlite.pragma("foreign_keys = OFF");
    try {
      const seedOracle = "10000000-0000-4000-8000-000000000001";
      const seedPrinting = "20000000-0000-4000-8000-000000000001";
      const insertOracle = (name: string, index: number) => {
        // Descending ids so an implementation that orders by oracle id cannot
        // pass the rank/name-order assertions below.
        const oracleId = `10000000-0000-4000-8000-${String(5000 - index).padStart(12, "0")}`;
        const printingId = `20000000-0000-4000-8000-${String(5000 - index).padStart(12, "0")}`;
        connection.sqlite.exec("DROP TABLE IF EXISTS temp.clone_name");
        connection.sqlite.exec(
          `CREATE TEMP TABLE clone_name AS SELECT * FROM oracle_name_aliases WHERE oracle_id = '${seedOracle}' AND alias_kind = 'primary'`,
        );
        connection.sqlite
          .prepare("UPDATE clone_name SET oracle_id = ?, name = ?, normalized_name = ?")
          .run(oracleId, name, normalizeCatalogName(name));
        connection.sqlite.exec("DROP TABLE IF EXISTS temp.clone_oracle");
        connection.sqlite.exec(
          `CREATE TEMP TABLE clone_oracle AS SELECT * FROM oracle_cards WHERE oracle_id = '${seedOracle}'`,
        );
        connection.sqlite.prepare("UPDATE clone_oracle SET oracle_id = ?, name = ?").run(oracleId, name);
        connection.sqlite.exec("INSERT INTO oracle_cards SELECT * FROM clone_oracle");
        connection.sqlite.exec("INSERT INTO oracle_name_aliases SELECT * FROM clone_name");
        connection.sqlite.exec("DROP TABLE IF EXISTS temp.clone_printing");
        connection.sqlite.exec(
          `CREATE TEMP TABLE clone_printing AS SELECT * FROM printings WHERE printing_id = '${seedPrinting}'`,
        );
        connection.sqlite
          .prepare("UPDATE clone_printing SET printing_id = ?, oracle_id = ?, name = ?")
          .run(printingId, oracleId, name);
        connection.sqlite.exec("INSERT INTO printings SELECT * FROM clone_printing");
      };
      [...names, ...containsOnly].forEach((name, index) => insertOracle(name, index));
    } finally {
      connection.sqlite.pragma("foreign_keys = ON");
    }
    // A full prefix page never contains a containment-only match, whatever the
    // full alias scan would have found later.
    expect(searchCatalog(connection, "fixture kiwi", { limit: 6 }).map((match) => match.canonicalName)).toEqual([
      "Fixture Kiwi",
      "Fixture Kiwi 00",
      "Fixture Kiwi 01",
      "Fixture Kiwi 02",
      "Fixture Kiwi 03",
      "Fixture Kiwi 04",
    ]);
    // A short prefix set still falls back to the complete containment scan.
    expect(searchCatalog(connection, "fixture kiwi", { limit: 20 }).map((match) => match.canonicalName)).toEqual([
      ...names,
      ...containsOnly,
    ]);
  });
});

const binderOracle = "10000000-0000-4000-8000-000000000001";
const binderPrinting = "20000000-0000-4000-8000-000000000001";
const binderTimestamp = "2026-10-10T12:00:00.000Z";

function seedBinderGraph(sql: string): void {
  connection.sqlite.exec(sql);
}

it("finds a typed card in a non-primary binder without a primary collection", () => {
  seedBinderGraph(`
    CREATE TABLE named_collections(source_namespace TEXT, retired_at TEXT);
    INSERT INTO named_collections VALUES ('collection-aaaa',NULL),('collection-bbbb',NULL);
    INSERT INTO collection_sources VALUES
      ('collection-aaaa','import','${binderTimestamp}','${binderTimestamp}'),
      ('collection-bbbb','import','${binderTimestamp}','${binderTimestamp}');
    INSERT INTO collection_snapshots VALUES
      ('snap-alpha','collection-aaaa',NULL,NULL,'manual-edit','${binderTimestamp}'),
      ('snap-bravo','collection-bbbb',NULL,NULL,'manual-edit','${binderTimestamp}');
    INSERT INTO collection_source_heads VALUES
      ('collection-aaaa','snap-alpha'),('collection-bbbb','snap-bravo');
    INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
      purchase_price_currency, acquired_at, created_at) VALUES
      ('20000000-0000-4000-8000-0000000000b1','${binderOracle}','${binderPrinting}','nonfoil','near_mint','en',1,'manual','collection-bbbb',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}');
    INSERT INTO collection_snapshot_lots VALUES ('snap-bravo','20000000-0000-4000-8000-0000000000b1');
  `);
  expect(
    connection.sqlite.prepare("SELECT 1 FROM collection_sources WHERE namespace='primary-collection'").get(),
  ).toBeUndefined();
  expect(searchCatalog(connection, "fixture dawn", { collectionOnly: true }).map((match) => match.oracleId)).toEqual([
    binderOracle,
  ]);
});

it("ignores retired binders and a registered deck's hidden source in collection search", () => {
  seedBinderGraph(`
    CREATE TABLE named_collections(source_namespace TEXT, retired_at TEXT);
    INSERT INTO named_collections VALUES ('collection-retired','${binderTimestamp}');
    INSERT INTO collection_sources VALUES
      ('collection-retired','import','${binderTimestamp}','${binderTimestamp}'),
      ('deck-owned-10000000-0000-4000-8000-0000000000c1','manual','${binderTimestamp}','${binderTimestamp}');
    INSERT INTO collection_snapshots VALUES
      ('snap-retired','collection-retired',NULL,NULL,'manual-edit','${binderTimestamp}'),
      ('snap-hidden','deck-owned-10000000-0000-4000-8000-0000000000c1',NULL,NULL,'manual-edit','${binderTimestamp}');
    INSERT INTO collection_source_heads VALUES
      ('collection-retired','snap-retired'),
      ('deck-owned-10000000-0000-4000-8000-0000000000c1','snap-hidden');
    INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
      purchase_price_currency, acquired_at, created_at) VALUES
      ('20000000-0000-4000-8000-0000000000c1','${binderOracle}','${binderPrinting}','nonfoil','near_mint','en',1,'manual','collection-retired',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}'),
      ('20000000-0000-4000-8000-0000000000c2','${binderOracle}','${binderPrinting}','nonfoil','near_mint','en',1,'manual','deck-owned-10000000-0000-4000-8000-0000000000c1',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}');
    INSERT INTO collection_snapshot_lots VALUES
      ('snap-retired','20000000-0000-4000-8000-0000000000c1'),
      ('snap-hidden','20000000-0000-4000-8000-0000000000c2');
  `);
  expect(searchCatalog(connection, "fixture dawn", { collectionOnly: true })).toEqual([]);
  expect(searchCatalog(connection, "fixture dawn").map((match) => match.oracleId)).toEqual([binderOracle]);
});

it("probes owned identities through the materialized set and returns the same owned results", () => {
  const splitOracle = "10000000-0000-4000-8000-000000000001";
  const binders = `
    CREATE TABLE named_collections(source_namespace TEXT, retired_at TEXT);
    INSERT INTO named_collections VALUES
      ('collection-alpha',NULL),('collection-bravo',NULL),('collection-empty',NULL),
      ('collection-retired','${binderTimestamp}'),
      ('deck-owned-10000000-0000-4000-8000-0000000000d1',NULL);
    INSERT INTO collection_sources VALUES
      ('collection-alpha','manual','${binderTimestamp}','${binderTimestamp}'),
      ('collection-bravo','manual','${binderTimestamp}','${binderTimestamp}'),
      ('collection-empty','manual','${binderTimestamp}','${binderTimestamp}'),
      ('collection-retired','import','${binderTimestamp}','${binderTimestamp}'),
      ('deck-owned-10000000-0000-4000-8000-0000000000d1','manual','${binderTimestamp}','${binderTimestamp}');
    INSERT INTO collection_snapshots VALUES
      ('snap-alpha','collection-alpha',NULL,NULL,'manual-edit','${binderTimestamp}'),
      ('snap-bravo','collection-bravo',NULL,NULL,'manual-edit','${binderTimestamp}'),
      ('snap-empty','collection-empty',NULL,NULL,'manual-edit','${binderTimestamp}'),
      ('snap-retired','collection-retired',NULL,NULL,'manual-edit','${binderTimestamp}'),
      ('snap-hidden','deck-owned-10000000-0000-4000-8000-0000000000d1',NULL,NULL,'manual-edit','${binderTimestamp}');
    INSERT INTO collection_source_heads VALUES
      ('collection-alpha','snap-alpha'),('collection-bravo','snap-bravo'),('collection-empty','snap-empty'),
      ('collection-retired','snap-retired'),
      ('deck-owned-10000000-0000-4000-8000-0000000000d1','snap-hidden');
  `;
  seedBinderGraph(binders);
  // Only empty binders so far: no owned cards can match.
  expect(searchCatalog(connection, "fixture", { collectionOnly: true })).toEqual([]);
  // A distinct playable identity whose lots exist only in excluded binders.
  const source = connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").get() as {
    id: string;
  };
  const ghostOracle = "10000000-0000-4000-8000-000000000004";
  const ghostPrinting = "20000000-0000-4000-8000-000000000004";
  seedBinderGraph(`
    INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${ghostOracle}', 'Fixture Ghost', 'normal', '[]', 1, '${source.id}');
    INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
      VALUES ('${ghostOracle}', 'primary', -1, 'Fixture Ghost', 'fixture ghost', '${source.id}');
    INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
      language, released_at, released_at_state, rarity, rarity_state, games_json, schema_version, source_snapshot_id)
      VALUES ('${ghostPrinting}', '${ghostOracle}', 'known', 'Fixture Ghost', 'tst', 'Fixture Set', 'G1',
        'en', '2020-01-01', 'known', 'common', 'known', '["paper"]', 1, '${source.id}');
    INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
      VALUES ('${ghostPrinting}', 'Fixture Ghost', 'fixture ghost', 'en', '${source.id}');
    INSERT INTO printing_finishes (printing_id, finish) VALUES ('${ghostPrinting}', 'nonfoil');
    INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity,
      source_kind, source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount,
      purchase_price_currency, acquired_at, created_at) VALUES
      ('lot-split-foil','${splitOracle}','20000000-0000-4000-8000-000000000001','foil','near_mint','en',1,'manual','collection-alpha',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}'),
      ('lot-split-nonfoil','${splitOracle}','20000000-0000-4000-8000-000000000002','nonfoil','near_mint','en',1,'manual','collection-bravo',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}'),
      ('lot-ghost-retired','${ghostOracle}','${ghostPrinting}','nonfoil','near_mint','en',1,'manual','collection-retired',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}'),
      ('lot-ghost-hidden','${ghostOracle}','${ghostPrinting}','nonfoil','near_mint','en',1,'manual','deck-owned-10000000-0000-4000-8000-0000000000d1',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}'),
      ('lot-ghost-removed','${ghostOracle}','${ghostPrinting}','nonfoil','near_mint','en',1,'manual','collection-alpha',NULL,NULL,NULL,NULL,NULL,'${binderTimestamp}');
    INSERT INTO collection_snapshot_lots VALUES
      ('snap-alpha','lot-split-foil'),('snap-bravo','lot-split-nonfoil'),
      ('snap-retired','lot-ghost-retired'),('snap-hidden','lot-ghost-hidden');
  `);
  // Both owned printings of one identity collapse to one row; the retired,
  // hidden and removed Ghost lots never count.
  expect(searchCatalog(connection, "fixture", { collectionOnly: true })).toMatchObject([
    { oracleId: splitOracle, defaultFinish: "nonfoil" },
  ]);
  expect(searchCatalog(connection, "fixture ghost", { collectionOnly: true })).toEqual([]);
  expect(searchCatalog(connection, "fixture").map((match) => match.oracleId)).toEqual([splitOracle, ghostOracle]);
  expect(searchCatalog(connection, "fixture ghost").map((match) => match.oracleId)).toEqual([ghostOracle]);

  const prepare = connection.sqlite.prepare.bind(connection.sqlite);
  let searchSql = "";
  connection.sqlite.prepare = ((text: string) => {
    if (text.includes("collection_identities")) searchSql = text;
    return prepare(text);
  }) as typeof connection.sqlite.prepare;
  try {
    searchCatalog(connection, "fixture", { collectionOnly: true });
  } finally {
    connection.sqlite.prepare = prepare;
  }
  expect(searchSql).toContain("collection_identities AS MATERIALIZED");
  const plan = prepare(`EXPLAIN QUERY PLAN ${searchSql}`).all("fixture", "fixture%", "%fixture%", 10) as {
    detail: string;
  }[];
  expect(plan.filter((row) => row.detail === "MATERIALIZE collection_identities")).toHaveLength(1);
  // The probe reads the owned identity set through its index; a list scan per
  // candidate is the regression this test protects against.
  expect(plan.some((row) => /^SEARCH identity USING .*INDEX/u.test(row.detail))).toBe(true);
  expect(plan.some((row) => /^SCAN (?:identity|collection_identities|member)\b/u.test(row.detail))).toBe(false);
});

describe("booster filters (#1611)", () => {
  const id = (suffix: number) => `20000000-0000-4000-8000-${String(suffix).padStart(12, "0")}`;
  const writeBoosterFile = async (
    printings: Record<string, Record<string, string>>,
    setsWithBoosters: string[] = ["tst"],
  ) => {
    const path = join(temporaryDirectories.at(-1)!, "booster-contents.json");
    await writeFile(
      path,
      JSON.stringify({
        format: 1,
        mtgjsonDate: "2026-12-25",
        mtgjsonVersion: "5.3.0+test",
        savedAt: "2026-12-25T00:00:00.000Z",
        setsWithBoosters,
        printings,
      }),
    );
    await useBoosterContents(path);
  };
  const addOracle = (oracleId: string, name: string) => {
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
         VALUES (?, ?, 'normal', '[]', 1, ?)`,
      )
      .run(oracleId, name, activeSourceId(connection));
    connection.sqlite
      .prepare(
        `INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
         VALUES (?, 'primary', -1, ?, ?, ?)`,
      )
      .run(oracleId, name, name.toLowerCase(), activeSourceId(connection));
  };
  const printingKind = (printingId: string) =>
    connection.sqlite
      .prepare("SELECT booster_kind(set_code, collector_number) FROM printings WHERE printing_id = ?")
      .pluck()
      .get(printingId);

  it("filters every booster value ungrouped and grouped, and grouped tiles show a matching printing", async () => {
    addPaperPrinting(connection, { printingId: id(51), collectorNumber: "003", language: "en" });
    addPaperPrinting(connection, { printingId: id(52), collectorNumber: "004", language: "en" });
    addPaperPrinting(connection, { printingId: id(53), collectorNumber: "001", setCode: "old", language: "en" });
    await writeBoosterFile({ tst: { "001★": "r", "002a": "c", "003": "r", "004": "o" } });
    // The boiler contents file is keyed by set code and collector number, so the Japanese printing gets the English answer.
    expect(printingKind(id(1))).toBe("regular");
    const ungrouped = (value: "regular" | "collector" | "not-in-boosters" | "unknown") =>
      listCatalogCardNames(connection, {
        groupPrintings: false,
        filters: [{ kind: "booster", value }],
      })
        .cards.map((card) => card.printingId)
        .sort();
    expect(ungrouped("regular")).toEqual([id(51)]);
    expect(ungrouped("collector")).toEqual([id(2)]);
    expect(ungrouped("not-in-boosters")).toEqual([id(52)]);
    expect(ungrouped("unknown")).toEqual([id(53)]);
    expect(
      listCatalogCardNames(connection, {
        groupPrintings: false,
        filters: [
          { kind: "language", value: "ja" },
          { kind: "booster", value: "regular" },
        ],
      }).cards.map((card) => card.printingId),
    ).toEqual(expect.arrayContaining([id(1)]));
    for (const value of ["regular", "collector", "not-in-boosters", "unknown"] as const) {
      const grouped = listCatalogCardNames(connection, {
        groupPrintings: true,
        filters: [{ kind: "booster", value }],
      });
      expect(grouped.cards).toHaveLength(1);
      expect(grouped.cards[0]!.oracleId).toBe("10000000-0000-4000-8000-000000000001");
      expect(printingKind(grouped.cards[0]!.printingId!)).toBe(value);
    }
  });

  it("shows an English printing on a grouped tile when a Japanese one matches too", async () => {
    addPaperPrinting(connection, { printingId: id(51), collectorNumber: "003", language: "en" });
    addPaperPrinting(connection, {
      printingId: id(50),
      collectorNumber: "000",
      language: "ja",
      releasedAt: "1990-01-01",
    });
    await writeBoosterFile({ tst: { "000": "r", "003": "r" } });
    const tile = (filters: CatalogExplorerFilter[]) =>
      listCatalogCardNames(connection, { groupPrintings: true, filters }).cards.map((card) => card.printingId);
    expect(tile([{ kind: "booster", value: "regular" }])).toEqual([id(51)]);
    // A choice without a booster in it keeps the English-only tile.
    const finishes = tile([
      { kind: "any-of", branches: [[{ kind: "finish", value: "nonfoil" }], [{ kind: "finish", value: "foil" }]] },
    ]);
    expect(finishes.length).toBeGreaterThan(0);
    expect(finishes).not.toContain(id(50));
  });

  it("applies any-of, negation and missing booster data without treating unknown as known", async () => {
    const oracle2 = "10000000-0000-4000-8000-000000000052";
    const oracle3 = "10000000-0000-4000-8000-000000000053";
    addOracle(oracle2, "Booster Negated");
    addOracle(oracle3, "Booster Old");
    addPaperPrinting(connection, { printingId: id(51), collectorNumber: "003", language: "en" });
    addPaperPrinting(connection, { printingId: id(52), collectorNumber: "004", language: "en" });
    addPaperPrinting(connection, { printingId: id(53), collectorNumber: "001", setCode: "old", language: "en" });
    addPaperPrinting(connection, {
      printingId: id(54),
      oracleId: oracle2,
      name: "Booster Negated",
      collectorNumber: "006",
      language: "en",
    });
    addPaperPrinting(connection, {
      printingId: id(55),
      oracleId: oracle3,
      name: "Booster Old",
      collectorNumber: "002",
      setCode: "old",
      language: "en",
    });
    await writeBoosterFile({ tst: { "001★": "r", "002a": "c", "003": "r", "004": "o", "006": "c" } });
    const ungrouped = (filters: CatalogExplorerFilter[]) =>
      listCatalogCardNames(connection, { groupPrintings: false, filters })
        .cards.map((card) => card.printingId)
        .sort();
    expect(
      ungrouped([
        {
          kind: "any-of",
          branches: [[{ kind: "booster", value: "regular" }], [{ kind: "booster", value: "collector" }]],
        },
      ]),
    ).toEqual([id(2), id(51), id(54)]);
    expect(ungrouped([{ kind: "booster", value: "regular", negated: true }])).toEqual([id(54)]);
    expect(ungrouped([{ kind: "booster", value: "unknown", negated: true }])).toEqual([id(54)]);
    const negatedGrouped = listCatalogCardNames(connection, {
      groupPrintings: true,
      filters: [{ kind: "booster", value: "regular", negated: true }],
    });
    expect(negatedGrouped.cards.map((card) => card.oracleId)).toEqual([oracle2]);
    expect(negatedGrouped.cards[0]!.printingId).toBe(id(54));
    await writeBoosterFile({ tst: { "002a": "r", "003": "c" } });
    expect(
      listCatalogCardNames(connection, {
        groupPrintings: false,
        filters: [{ kind: "booster", value: "regular" }],
      }).cards.map((card) => card.printingId),
    ).toEqual([id(2)]);
    await useBoosterContents(null);
    expect(ungrouped([{ kind: "booster", value: "regular" }])).toEqual([]);
    expect(ungrouped([{ kind: "booster", value: "collector" }])).toEqual([]);
    expect(ungrouped([{ kind: "booster", value: "not-in-boosters" }])).toEqual([]);
    expect(ungrouped([{ kind: "booster", value: "regular", negated: true }])).toEqual([]);
    expect(ungrouped([{ kind: "booster", value: "unknown" }])).toHaveLength(6);
    expect(
      listCatalogCardNames(connection, {
        groupPrintings: true,
        filters: [{ kind: "booster", value: "regular" }],
      }).totalCards,
    ).toBe(0);
    expect(
      listCatalogCardNames(connection, {
        groupPrintings: true,
        filters: [{ kind: "booster", value: "regular", negated: true }],
      }).totalCards,
    ).toBe(0);
    expect(
      listCatalogCardNames(connection, {
        groupPrintings: true,
        filters: [{ kind: "booster", value: "unknown" }],
      }).totalCards,
    ).toBeGreaterThan(0);
  });
});
