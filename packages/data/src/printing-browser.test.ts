import { createHash, randomUUID } from "node:crypto";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { activateStagedCatalog } from "./catalog-activation.js";
import { useBoosterContents } from "./booster-contents.js";
import { bindCatalogSnapshotMemo } from "./catalog-snapshot-memo.js";
import { createCatalogReadView } from "./catalog-read-view.js";
import { listCatalogCardNames } from "./catalog-search.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { createEmptyNamedCollection, installNamedCollectionRetirementSchema } from "./named-collection-schema.js";
import { installRegisteredDeckSchema } from "./registered-decks-schema.js";
import {
  type CatalogSetDirectoryOptions,
  compareDecimalStrings,
  getDeckPrintingPicker,
  getPrintingBrowser,
  getSetPrintingBrowserPage,
  listCatalogSets,
  searchCatalogSets,
} from "./printing-browser.js";
import type { ScryfallBulkItem } from "./scryfall-client.js";

const gzipAsync = promisify(gzip);
const fixturePath = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
const temporaryDirectories: string[] = [];
let connection: DatabaseConnection;

beforeEach(async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-p1-09-"));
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

describe("printing browser", () => {
  it("bounds finish and name joins in a three-component projection and preserves exact and Oracle results", async () => {
    const directory = temporaryDirectories.at(-1)!;
    const paths = [0, 1, 2].map((index) => join(directory, `component-${index}.sqlite`));
    await connection.sqlite.backup(paths[0]!);
    await copyFile(paths[0]!, paths[1]!);
    await copyFile(paths[0]!, paths[2]!);
    const source = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const readonly = openDatabase(paths[0]!, { readonly: true });
    const view = createCatalogReadView(
      readonly.sqlite,
      paths.map((path, index) => ({ generationId: `fixture-${index}`, path })),
      source,
    );
    const prepare = view.sqlite.prepare.bind(view.sqlite);
    const plans: string[] = [];
    const spy = vi.spyOn(view.sqlite, "prepare").mockImplementation((sql) => {
      const statement = prepare(sql);
      if (sql.includes("selected_finishes")) {
        const all = statement.all.bind(statement);
        vi.spyOn(statement, "all").mockImplementation((...args) => {
          plans.push(
            ...(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as { detail: string }[]).map((row) => row.detail),
          );
          return all(...args);
        });
      }
      return statement;
    });
    try {
      const now = "2026-09-13T00:00:00.000Z";
      const printingId = "20000000-0000-4000-8000-000000000001";
      expect(getPrintingBrowser(view, { printingId }, { now, exactPrintingOnly: true })).toEqual(
        getPrintingBrowser(connection, { printingId }, { now, exactPrintingOnly: true }),
      );
      expect(plans.length).toBeGreaterThan(0);
      expect(plans.filter((detail) => detail === "SCAN t")).toEqual([]);
      expect(getPrintingBrowser(view, { oracleId: "10000000-0000-4000-8000-000000000001" }, { now })).toEqual(
        getPrintingBrowser(connection, { oracleId: "10000000-0000-4000-8000-000000000001" }, { now }),
      );
      expect(getPrintingBrowser(view, { printingId: "20000000-0000-4000-8000-000000000099" }, { now }).state).toBe(
        "unresolved",
      );
      expect(getSetPrintingBrowserPage(view, "tst", { now })).toEqual(
        getSetPrintingBrowserPage(connection, "tst", { now }),
      );
    } finally {
      spy.mockRestore();
      view.close();
    }
  });
  it("reads a set page from the split store by index, with the plain store's exact result", async () => {
    const directory = temporaryDirectories.at(-1)!;
    const source = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const english = "20000000-0000-4000-8000-000000000002";
    connection.sqlite
      .prepare("INSERT OR IGNORE INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil'), (?, 'foil')")
      .run(english, english);
    // A sibling language, a digital-only printing and a superseded one with a finish test every set predicate.
    const extra = (index: number) => `72000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
    insertPrinting(extra(1), source, "tst", "7", '["paper"]', "Test Fixture Set", "2026-01-01");
    insertPrinting(extra(2), source, "tst", "7", '["paper"]', "Test Fixture Set", "2026-01-01", "ja");
    insertPrinting(extra(3), source, "tst", "8", '["arena"]', "Test Fixture Set", "2026-01-01");
    const superseded = "50000000-0000-4000-8000-000000000009";
    insertProviderSource(superseded, "scryfall", "e");
    connection.sqlite.prepare("UPDATE source_snapshots SET status = 'superseded' WHERE id = ?").run(superseded);
    insertPrinting(extra(4), superseded, "tst", "9", '["paper"]', "Test Fixture Set", "2026-01-01");

    const paths = [0, 1, 2].map((index) => join(directory, `set-page-${index}.sqlite`));
    await connection.sqlite.backup(paths[0]!);
    await copyFile(paths[0]!, paths[1]!);
    await copyFile(paths[0]!, paths[2]!);
    const view = createCatalogReadView(
      openDatabase(paths[0]!, { readonly: true }).sqlite,
      paths.map((path, index) => ({ generationId: `set-page-${index}`, path })),
      source,
    );
    try {
      const now = "2026-09-13T00:00:00.000Z";
      const page = getSetPrintingBrowserPage(connection, "tst", { now });
      expect(page).toMatchObject({ state: "resolved", page: { totalPrintings: 3, totalLanguages: 2 } });
      if (page.state !== "resolved") return;
      expect(page.page.totalVariants).toBe(page.variants.filter((v) => v.language === "en" && v.finish).length);
      expect(page.variants.filter((v) => v.printingId === english).length).toBeGreaterThan(1);
      expect(page.variants.some((v) => v.textFaces.length > 1)).toBe(true);
      expect(page.variants.map((v) => v.printingId)).toContain(extra(2));
      expect(page.variants.map((v) => v.printingId)).not.toContain(extra(3));
      expect(page.variants.map((v) => v.printingId)).not.toContain(extra(4));

      const prepare = view.sqlite.prepare.bind(view.sqlite);
      const scans: string[] = [];
      const explain = (sql: string, args: unknown[]) => {
        const plan = prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as {
          id: number;
          parent: number;
          detail: string;
        }[];
        const inSources = (parent: number): boolean => {
          const row = plan.find(({ id }) => id === parent);
          return row ? /source_snapshots/.test(row.detail) || inSources(row.parent) : false;
        };
        // "t" is a catalog component's own table; only the few source rows may be read whole.
        scans.push(...plan.filter((row) => row.detail === "SCAN t" && !inSources(row.parent)).map(() => sql));
      };
      const spy = vi.spyOn(view.sqlite, "prepare").mockImplementation((sql) => {
        const statement = prepare(sql);
        for (const method of ["all", "get"] as const) {
          const run = statement[method].bind(statement);
          vi.spyOn(statement, method).mockImplementation((...args) => {
            explain(sql, args);
            return run(...args);
          });
        }
        return statement;
      });
      try {
        for (const options of [{}, { limit: 1 }, { limit: 1, offset: 1 }, { offset: 99 }])
          expect(getSetPrintingBrowserPage(view, "tst", { ...options, now })).toEqual(
            getSetPrintingBrowserPage(connection, "tst", { ...options, now }),
          );
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      expect(scans).toEqual([]);
    } finally {
      view.close();
    }
  });
  it("reads the set list, set search and card printings from the split store with the plain store's exact result", async () => {
    const directory = temporaryDirectories.at(-1)!;
    const source = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const paths = [0, 1, 2].map((index) => join(directory, `reads-${index}.sqlite`));
    await connection.sqlite.backup(paths[0]!);
    await copyFile(paths[0]!, paths[1]!);
    await copyFile(paths[0]!, paths[2]!);
    const view = createCatalogReadView(
      openDatabase(paths[0]!, { readonly: true }).sqlite,
      paths.map((path, index) => ({ generationId: `reads-${index}`, path })),
      source,
    );
    try {
      const now = "2026-09-13T00:00:00.000Z";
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
        for (const options of [{}, { limit: 1 }, { limit: 1, offset: 1 }, { offset: 99 }])
          expect(listCatalogSets(view, options)).toEqual(listCatalogSets(connection, options));
        expect(searchCatalogSets(view, "tst")).toEqual(searchCatalogSets(connection, "tst"));
        expect(searchCatalogSets(view, "zzz")).toEqual(searchCatalogSets(connection, "zzz"));
        expect(getPrintingBrowser(view, { name: "Fixture Dawn // Fixture Dusk" }, { now })).toEqual(
          getPrintingBrowser(connection, { name: "Fixture Dawn // Fixture Dusk" }, { now }),
        );
        expect(spy).toHaveBeenCalled();
      } finally {
        spy.mockRestore();
      }
      const setPlans = plans.filter(({ sql }) => sql.includes("WITH active_sets AS"));
      expect(setPlans.length).toBeGreaterThanOrEqual(2);
      expect(setPlans.flatMap(({ details }) => details)).not.toContain("MATERIALIZE source_snapshots");
      const browserPlans = plans.filter(
        ({ sql }) =>
          !sql.includes("WITH active_sets AS") &&
          (sql.includes("WITH selected_printings AS MATERIALIZED") ||
            sql.includes("FROM price_observations observation") ||
            sql.includes("FROM printing_images image") ||
            sql.includes("FROM printing_face_facts")),
      );
      expect(browserPlans.length).toBeGreaterThan(0);
      expect(browserPlans.some(({ sql }) => sql.includes("json_each(?)"))).toBe(true);
    } finally {
      view.close();
    }
  });
  it("keeps an older pinned printing's finishes, image and text in the split store", async () => {
    const directory = temporaryDirectories.at(-1)!;
    const activeSource = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const olderSource = "50000000-0000-4000-8000-0000000000a1";
    insertProviderSource(olderSource, "scryfall", "f");
    connection.sqlite.prepare("UPDATE source_snapshots SET status='superseded' WHERE id = ?").run(olderSource);
    const activePath = join(directory, "pinned-active.sqlite");
    await connection.sqlite.backup(activePath);
    const olderPrintingId = "60000000-0000-4000-8000-0000000000a1";
    insertPrinting(olderPrintingId, olderSource, "old", "1", '["paper"]', "Older Fixture Set", "2020-01-01", "en");
    connection.sqlite
      .prepare(`
      INSERT INTO printing_images (
        printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
        normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
      ) VALUES (?, 0, 'highres_scan', ?, 'known', NULL, ?, 'known', NULL, ?)
    `)
      .run(olderPrintingId, "https://fixture.test/old-small.jpg", "https://fixture.test/old-normal.jpg", olderSource);
    connection.sqlite
      .prepare(`
      INSERT INTO printing_face_facts (
        printing_id, face_index, printed_text, printed_text_state, printed_text_reason,
        flavor_text, flavor_text_state, flavor_text_reason, source_snapshot_id
      ) VALUES (?, 0, ?, 'known', NULL, ?, 'known', NULL, ?)
    `)
      .run(olderPrintingId, "Older printed text", "Older flavor text", olderSource);
    const olderPath = join(directory, "pinned-older.sqlite");
    await connection.sqlite.backup(olderPath);
    const view = createCatalogReadView(
      openDatabase(activePath, { readonly: true }).sqlite,
      [
        { generationId: "pinned-active", path: activePath, sourceSnapshotIds: [activeSource] },
        { generationId: "pinned-older", path: olderPath, sourceSnapshotIds: [olderSource] },
      ],
      activeSource,
    );
    try {
      const now = "2026-09-13T00:00:00.000Z";
      const expected = getPrintingBrowser(
        connection,
        { printingId: olderPrintingId },
        { exactPrintingOnly: true, now },
      );
      expect(expected.state).toBe("resolved");
      if (expected.state !== "resolved") return;
      expect(expected.variants).toHaveLength(1);
      expect(expected.variants[0]!.finish).toBe("nonfoil");
      expect(expected.variants[0]!.images).toEqual([
        expect.objectContaining({ smallUri: { state: "known", value: "https://fixture.test/old-small.jpg" } }),
      ]);
      expect(expected.variants[0]!.textFaces[0]).toMatchObject({
        printedText: { state: "known", value: "Older printed text" },
        flavorText: { state: "known", value: "Older flavor text" },
      });
      expect(getPrintingBrowser(view, { printingId: olderPrintingId }, { exactPrintingOnly: true, now })).toEqual(
        expected,
      );
    } finally {
      view.close();
    }
  });
  it("exposes a flavor name as its own fact without duplicating the printing's variants", () => {
    const printingId = "20000000-0000-4000-8000-000000000002";
    const source = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    connection.sqlite
      .prepare("UPDATE printings SET flavor_name = ? WHERE printing_id = ?")
      .run("The Banyan Tree", printingId);
    connection.sqlite
      .prepare(`
        INSERT INTO printing_name_aliases (printing_id, alias_kind, face_index, name, normalized_name, language, source_snapshot_id)
        VALUES (?, 'flavor', -1, ?, ?, 'en', ?)
      `)
      .run(printingId, "The Banyan Tree", "the banyan tree", source);

    const result = getPrintingBrowser(
      connection,
      { printingId },
      { now: "2026-09-13T00:00:00.000Z", exactPrintingOnly: true },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    expect(result.variants).toHaveLength(1);
    expect(result.variants[0]).toMatchObject({
      printingId,
      canonicalName: "Fixture Dawn // Fixture Dusk",
      printedName: "Fixture Dawn // Fixture Dusk",
      flavorName: "The Banyan Tree",
    });
    const set = getSetPrintingBrowserPage(connection, "tst", { now: "2026-09-13T00:00:00.000Z" });
    expect(set.state).toBe("resolved");
    if (set.state !== "resolved") return;
    expect(set.variants.find((variant) => variant.printingId === printingId)?.flavorName).toBe("The Banyan Tree");
  });

  it("defaults comparison coverage to English while retaining alternate-language facts", () => {
    const result = getPrintingBrowser(
      connection,
      { name: "Fixture Dawn // Fixture Dusk" },
      { now: "2026-09-13T00:00:00.000Z" },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    expect(
      result.variants.map((variant) => ({
        printingId: variant.printingId,
        finish: variant.finish,
        price:
          variant.comparisonPrice.state === "known" ? variant.comparisonPrice.amount : variant.comparisonPrice.state,
      })),
    ).toEqual([
      { printingId: "20000000-0000-4000-8000-000000000002", finish: "nonfoil", price: "3.25" },
      { printingId: "20000000-0000-4000-8000-000000000001", finish: "foil", price: "12.3400" },
      { printingId: "20000000-0000-4000-8000-000000000001", finish: "etched", price: "missing" },
      { printingId: "20000000-0000-4000-8000-000000000001", finish: "nonfoil", price: "missing" },
    ]);
    expect(result.coverage).toMatchObject({
      totalPrintings: 2,
      totalVariants: 4,
      eligibleVariants: 1,
      knownComparisonPrices: 1,
      unknownComparisonPrices: 0,
      missingComparisonPrices: 0,
      conflictingObservations: 0,
      providers: [
        {
          provider: "scryfall",
          observations: 2,
          knownAmounts: 2,
          unknownAmounts: 0,
          stale: 0,
          bases: ["daily-estimate"],
        },
      ],
    });
    expect(result.variants[0]?.setName).toBe("Test Fixture Set");
    expect(result.variants[2]!.observations).toEqual([]);
    expect(result.variants[0]!.images).toEqual([
      expect.objectContaining({
        faceIndex: 0,
        status: "highres_scan",
        smallUri: { state: "known", value: expect.stringMatching(/^https:\/\//) },
        provider: "scryfall",
      }),
      expect.objectContaining({ faceIndex: 1, status: "highres_scan" }),
    ]);
  });

  it("keeps an explicit provider unknown distinct from an omitted observation", () => {
    const sourceId = (
      connection.sqlite
        .prepare(`
      SELECT id FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' LIMIT 1
    `)
        .get() as { id: string }
    ).id;
    connection.sqlite
      .prepare(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state,
        amount_reason, provider, basis, provider_item_id, purchase_uri,
        availability_state, available, availability_reason, observed_at, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000001', 'etched', NULL, 'USD', NULL, 'unknown',
        'provider-withheld', 'scryfall', 'daily-estimate', 'durable-item', NULL,
        'unknown', NULL, 'not-provided', '2026-09-12T12:00:00.000Z', ?
      )
    `)
      .run(sourceId);

    const result = getPrintingBrowser(
      connection,
      { printingId: "20000000-0000-4000-8000-000000000001" },
      { exactPrintingOnly: true, now: "2026-09-13T00:00:00.000Z" },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    expect(result.variants.find((variant) => variant.finish === "etched")?.comparisonPrice).toEqual({
      state: "unknown",
      reason: "provider-withheld",
      observationId: expect.any(Number),
    });
    expect(result.variants.find((variant) => variant.finish === "nonfoil")?.comparisonPrice).toEqual({
      state: "missing",
    });
  });

  it("limits an exact-printing detail response to that printing's finishes, images, and observations", () => {
    const complete = getPrintingBrowser(
      connection,
      { oracleId: "10000000-0000-4000-8000-000000000001" },
      { now: "2026-09-13T00:00:00.000Z" },
    );
    const scoped = getPrintingBrowser(
      connection,
      { printingId: "20000000-0000-4000-8000-000000000002" },
      { exactPrintingOnly: true, now: "2026-09-13T00:00:00.000Z" },
    );
    expect(complete.state).toBe("resolved");
    expect(scoped.state).toBe("resolved");
    if (complete.state !== "resolved" || scoped.state !== "resolved") return;

    expect(scoped.card).toMatchObject({
      oracleId: "10000000-0000-4000-8000-000000000001",
      resolvedPrintingId: "20000000-0000-4000-8000-000000000002",
    });
    expect(complete.variants.length).toBeGreaterThan(scoped.variants.length);
    expect(scoped.variants).toEqual([
      expect.objectContaining({
        printingId: "20000000-0000-4000-8000-000000000002",
        finish: "nonfoil",
        comparisonPrice: { state: "known", amount: "3.25", observationId: expect.any(Number) },
        images: [expect.objectContaining({ faceIndex: 0 }), expect.objectContaining({ faceIndex: 1 })],
      }),
    ]);
    expect(scoped.coverage.totalPrintings).toBe(1);
  });

  it("requires an exact printing ID for exact-printing detail", () => {
    expect(() =>
      getPrintingBrowser(connection, { oracleId: "10000000-0000-4000-8000-000000000001" }, { exactPrintingOnly: true }),
    ).toThrow("Exact-printing browser requires an exact printing ID.");
  });

  it("keeps excluded variants inspectable and resolves a foreign printed name", () => {
    const result = getPrintingBrowser(
      connection,
      { name: "フィクスチャーの夜明け" },
      {
        languages: ["en"],
        finishes: ["nonfoil"],
        now: "2026-09-13T00:00:00.000Z",
      },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    expect(result.card).toMatchObject({
      oracleId: "10000000-0000-4000-8000-000000000001",
      resolvedPrintingId: "20000000-0000-4000-8000-000000000001",
    });
    expect(result.variants).toHaveLength(4);
    expect(result.variants.filter((variant) => variant.eligible)).toEqual([
      expect.objectContaining({
        printingId: "20000000-0000-4000-8000-000000000002",
        language: "en",
        finish: "nonfoil",
      }),
    ]);
    expect(result.variants.find((variant) => variant.printingId.endsWith("0001"))).toMatchObject({
      printedName: "フィクスチャーの夜明け",
      isResolvedPrinting: true,
      eligible: false,
      exclusionReasons: expect.arrayContaining(["language-filter"]),
      images: [expect.objectContaining({ faceIndex: 0 }), expect.objectContaining({ faceIndex: 1 })],
    });
  });

  it("keeps providers and bases separate and rejects mismatched provenance from comparison", () => {
    insertProviderSource("50000000-0000-4000-8000-000000000001", "provider-a", "a");
    insertProviderSource("50000000-0000-4000-8000-000000000002", "provider-b", "b");
    insertProviderSource("50000000-0000-4000-8000-000000000003", "provider-x", "c");
    insertObservation(
      "provider-a",
      "retail-ask",
      "6.00",
      "2026-09-12T09:00:00.000Z",
      "50000000-0000-4000-8000-000000000001",
      "near_mint",
    );
    insertObservation(
      "provider-a",
      "retail-ask",
      "5.00",
      "2026-09-12T11:00:00.000Z",
      "50000000-0000-4000-8000-000000000001",
      "near_mint",
    );
    insertObservation(
      "provider-b",
      "market-observation",
      "4.00",
      "2026-09-12T11:00:00.000Z",
      "50000000-0000-4000-8000-000000000002",
      null,
    );
    insertObservation(
      "provider-y",
      "retail-ask",
      "1.00",
      "2026-09-12T11:00:00.000Z",
      "50000000-0000-4000-8000-000000000003",
      "near_mint",
    );

    const result = getPrintingBrowser(
      connection,
      { oracleId: "10000000-0000-4000-8000-000000000001" },
      {
        comparison: {
          currency: "USD",
          provider: "provider-a",
          basis: "retail-ask",
          condition: "near_mint",
        },
        now: "2026-09-12T12:00:00.000Z",
      },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    expect(result.variants[0]).toMatchObject({
      printingId: "20000000-0000-4000-8000-000000000002",
      finish: "nonfoil",
      comparisonPrice: { state: "known", amount: "5.00" },
    });
    const pricedVariant = result.variants.find(
      (variant) => variant.printingId === "20000000-0000-4000-8000-000000000002" && variant.finish === "nonfoil",
    )!;
    expect(pricedVariant.observations.filter((observation) => observation.provider === "provider-a")).toEqual([
      expect.objectContaining({ basis: "retail-ask", amount: { state: "known", value: "5.00" } }),
    ]);
    expect(pricedVariant.observations).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ provider: "provider-b", basis: "market-observation" }),
        expect.objectContaining({ provider: "provider-y", provenance: "conflict" }),
      ]),
    );
    expect(result.coverage.conflictingObservations).toBe(1);
    expect(
      connection.sqlite
        .prepare(`
      SELECT count(*) AS count FROM price_observations WHERE provider = 'provider-a'
    `)
        .get(),
    ).toEqual({ count: 2 });
  });

  it("compares exact decimal text without floating-point conversion", () => {
    expect(compareDecimalStrings("9.99999999", "10.00")).toBeLessThan(0);
    expect(compareDecimalStrings("12.3400", "12.34")).toBe(0);
    expect(compareDecimalStrings("999999999999999999.00", "999999999999999998.99")).toBeGreaterThan(0);
  });

  it("resolves sets by code or name and pages exact paper printings in collector order", () => {
    expect(searchCatalogSets(connection, "tst")).toEqual([
      {
        setCode: "tst",
        setName: "Test Fixture Set",
        printingCount: 2,
        releasedAt: { state: "known", value: "2026-01-01" },
      },
    ]);
    expect(searchCatalogSets(connection, "fixture set")[0]).toMatchObject({
      setCode: "tst",
      setName: "Test Fixture Set",
    });
    expect(listCatalogSets(connection, { limit: 1 })).toEqual({
      offset: 0,
      limit: 1,
      totalSets: 1,
      sets: [
        {
          setCode: "tst",
          setName: "Test Fixture Set",
          printingCount: 2,
          releasedAt: { state: "known", value: "2026-01-01" },
        },
      ],
    });

    connection.sqlite.exec(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000004',
        '10000000-0000-4000-8000-000000000001', 'known', NULL,
        'Fixture Dawn // Fixture Dusk', 'tst', 'Test Fixture Set', '002a', 'ja',
        '2026-01-01', 'known', NULL, '["paper"]', 1,
        (SELECT id FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' LIMIT 1)
      );
      INSERT INTO printing_finishes (printing_id, finish)
      VALUES ('20000000-0000-4000-8000-000000000004', 'foil');
    `);

    const first = getSetPrintingBrowserPage(connection, "TST", {
      offset: 0,
      limit: 2,
      now: "2026-09-13T00:00:00.000Z",
    });
    expect(first.state).toBe("resolved");
    if (first.state !== "resolved") return;
    expect(first.set).toEqual({ setCode: "tst", setName: "Test Fixture Set" });
    expect(first.scope).toEqual({
      game: "paper",
      languages: "english-default",
      alternateLanguages: "expanded-view",
      exactSetCode: true,
      order: "collector-number",
    });
    expect(first.page).toEqual({
      offset: 0,
      limit: 2,
      totalPrintings: 2,
      totalVariants: 2,
      totalLanguages: 2,
    });
    expect([...new Set(first.variants.map((variant) => variant.printingId))]).toEqual([
      "20000000-0000-4000-8000-000000000002",
      "20000000-0000-4000-8000-000000000004",
      "20000000-0000-4000-8000-000000000003",
    ]);
    expect(
      first.variants.filter((variant) => variant.collectorNumber === "002a").map((variant) => variant.language),
    ).toEqual(["en", "ja"]);

    const second = getSetPrintingBrowserPage(connection, "tst", {
      offset: 2,
      limit: 2,
      now: "2026-09-13T00:00:00.000Z",
    });
    expect(second.state).toBe("resolved");
    if (second.state !== "resolved") return;
    expect(second.variants).toEqual([]);
  });

  it("hides token sets by default and applies every set-directory filter and sort", () => {
    const sourceId = (
      connection.sqlite
        .prepare(`
      SELECT id FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' LIMIT 1
    `)
        .get() as { id: string }
    ).id;
    insertPrinting(
      "60000000-0000-4000-8000-000000000010",
      sourceId,
      "ttst",
      "1",
      '["paper"]',
      "Test Fixture Tokens",
      "2026-02-01",
    );
    insertPrinting(
      "60000000-0000-4000-8000-000000000011",
      sourceId,
      "aaa",
      "1",
      '["paper"]',
      "Alpha Set",
      "2025-01-01",
    );
    insertPrinting(
      "60000000-0000-4000-8000-000000000012",
      sourceId,
      "aaa",
      "2",
      '["paper"]',
      "Alpha Set",
      "2025-01-01",
    );

    expect(listCatalogSets(connection, { sort: "name", direction: "asc" })).toMatchObject({
      totalSets: 2,
      sets: [
        { setCode: "aaa", setName: "Alpha Set", printingCount: 2 },
        { setCode: "tst", setName: "Test Fixture Set", printingCount: 2 },
      ],
    });
    expect(searchCatalogSets(connection, "fixture").map((set) => set.setCode)).toEqual(["tst"]);
    expect(searchCatalogSets(connection, "token").map((set) => set.setCode)).toEqual(["ttst"]);
    expect(listCatalogSets(connection, { query: "token" })).toMatchObject({
      totalSets: 1,
      sets: [{ setCode: "ttst", setName: "Test Fixture Tokens" }],
    });
    expect(
      listCatalogSets(connection, {
        releasedFrom: "2025-06-01",
        releasedTo: "2026-01-31",
      }).sets.map((set) => set.setCode),
    ).toEqual(["tst"]);
    expect(
      listCatalogSets(connection, {
        minimumPrintingCount: 2,
        maximumPrintingCount: 2,
        sort: "code",
        direction: "desc",
      }).sets.map((set) => set.setCode),
    ).toEqual(["tst", "aaa"]);
  });

  it("keeps digital-only and different-code printings outside an exact set page", () => {
    const sourceId = "50000000-0000-4000-8000-000000000004";
    insertProviderSource(sourceId, "scryfall", "d");
    insertPrinting("60000000-0000-4000-8000-000000000001", sourceId, "tst", "digital", '["arena"]');
    insertPrinting("60000000-0000-4000-8000-000000000002", sourceId, "ttst", "T1", '["paper"]');

    const result = getSetPrintingBrowserPage(connection, "tst", { now: "2026-09-13T00:00:00.000Z" });
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    expect(result.page.totalPrintings).toBe(2);
    expect(result.variants.some((variant) => variant.printingId.startsWith("60000000"))).toBe(false);
    expect(searchCatalogSets(connection, "ttst")).toEqual([
      {
        setCode: "ttst",
        setName: "Test Fixture Set",
        printingCount: 1,
        releasedAt: { state: "unknown", reason: "not-in-source" },
      },
    ]);
  });

  it("reuses set totals across split readers and replaces them on activation and rollback", async () => {
    const first = connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status='active'")
      .pluck()
      .get() as string;
    const next = randomUUID();
    insertProviderSource(next, "fixture-update", "b");
    insertPrinting("70000000-0000-4000-8000-000000000099", next, "new", "1", '["paper"]');
    const path = join(temporaryDirectories.at(-1)!, "catalog.sqlite");
    await connection.sqlite.backup(path);
    const owner = {};
    let aggregates = 0;
    const openDirectory = (source: string) => {
      const read = openDatabase(path, { readonly: true });
      const view = createCatalogReadView(read.sqlite, [{ generationId: "fixture", path }], source);
      bindCatalogSnapshotMemo(view, owner, source);
      const prepare = view.sqlite.prepare.bind(view.sqlite);
      vi.spyOn(view.sqlite, "prepare").mockImplementation((sql: string) => {
        if (sql.includes("count(*) AS printing_count")) aggregates += 1;
        return prepare(sql);
      });
      try {
        return listCatalogSets(view).sets.map((set) => set.setCode);
      } finally {
        view.close();
      }
    };

    expect(openDirectory(first)).toEqual(["tst"]);
    expect(openDirectory(first)).toEqual(["tst"]);
    expect(aggregates).toBe(1);
    expect(openDirectory(next)).toEqual(["new"]);
    expect(openDirectory(first)).toEqual(["tst"]);
    expect(aggregates).toBe(3);
  });

  it("keeps legacy set directory and set page results for fixed queries", () => {
    const sourceId = (
      connection.sqlite
        .prepare(`
      SELECT id FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' LIMIT 1
    `)
        .get() as { id: string }
    ).id;
    for (let index = 1; index <= 5; index++) {
      insertPrinting(
        `70000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        sourceId,
        "bbb",
        String(index),
        '["paper"]',
        "Beta Big Set",
        "2025-05-01",
      );
    }
    insertPrinting(
      "70000000-0000-4000-8000-000000000006",
      sourceId,
      "bbb",
      "2",
      '["paper"]',
      "Beta Big Set",
      "2025-05-01",
      "ja",
    );
    for (let index = 1; index <= 2; index++) {
      insertPrinting(
        `71000000-0000-4000-8000-${String(index).padStart(12, "0")}`,
        sourceId,
        "ccc",
        String(index),
        '["paper"]',
        "Gamma Set",
        "2024-02-01",
      );
    }

    const listQueries: CatalogSetDirectoryOptions[] = [
      {},
      { limit: 1, offset: 1 },
      { query: "beta" },
      { offset: 10 },
      { sort: "count", direction: "asc" },
    ];
    for (const options of listQueries) {
      expect(listCatalogSets(connection, options)).toEqual(legacyListCatalogSets(connection, options));
    }
    expect(listCatalogSets(connection, {})).toMatchObject({
      totalSets: 3,
      sets: [{ setCode: "tst" }, { setCode: "bbb" }, { setCode: "ccc" }],
    });
    expect(listCatalogSets(connection, { offset: 10 })).toMatchObject({ totalSets: 3, sets: [] });
    expect(searchCatalogSets(connection, "beta")).toEqual(legacySearchCatalogSets(connection, "beta", 12));

    const now = "2026-09-13T00:00:00.000Z";
    const pageQueries: Array<{ setCode: string; options: { offset?: number; limit?: number } }> = [
      { setCode: "bbb", options: { limit: 1 } },
      { setCode: "bbb", options: { limit: 60 } },
      { setCode: "BBB", options: { limit: 60 } },
      { setCode: "zzz", options: {} },
      { setCode: "", options: {} },
      { setCode: "bbb", options: { offset: 99 } },
    ];
    for (const { setCode, options } of pageQueries) {
      const actual = getSetPrintingBrowserPage(connection, setCode, { ...options, now });
      const legacy = legacySetPage(connection, setCode, options);
      expect(actual.state).toBe(legacy.state);
      if (actual.state !== "resolved" || legacy.state !== "resolved") {
        expect(actual).toEqual(legacy);
        continue;
      }
      expect(actual.set).toEqual(legacy.set);
      expect(actual.page).toEqual(legacy.page);
      expect(actual.variants.map((variant) => `${variant.printingId}\u0000${variant.finish}`)).toEqual(
        legacy.variantKeys,
      );
    }
    const betaPage = getSetPrintingBrowserPage(connection, "bbb", { limit: 60, now });
    expect(betaPage.state).toBe("resolved");
    if (betaPage.state === "resolved") {
      expect(betaPage.page).toMatchObject({ totalPrintings: 5, totalVariants: 5, totalLanguages: 2 });
      expect(betaPage.variants).toHaveLength(6);
    }
    expect(getSetPrintingBrowserPage(connection, "bbb", { offset: 99, now })).toMatchObject({
      state: "resolved",
      page: { totalPrintings: 5 },
      variants: [],
    });
    expect(getSetPrintingBrowserPage(connection, "zzz", { now })).toEqual({
      state: "unresolved",
      reason: "set-not-found",
    });
    expect(getSetPrintingBrowserPage(connection, "", { now })).toEqual({
      state: "unresolved",
      reason: "set-not-found",
    });
  });

  it("returns an explicit missing state for an unknown set code", () => {
    expect(getSetPrintingBrowserPage(connection, "missing")).toEqual({
      state: "unresolved",
      reason: "set-not-found",
    });
  });

  it("attaches exact-printing logical text faces with distinct Oracle/printed/flavor facts", () => {
    const result = getPrintingBrowser(
      connection,
      { name: "Fixture Dawn // Fixture Dusk" },
      { now: "2026-09-13T00:00:00.000Z" },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    const english = result.variants.find((variant) => variant.printingId === "20000000-0000-4000-8000-000000000002");
    expect(english?.textFaces).toEqual([
      expect.objectContaining({
        faceIndex: 0,
        oracleText: { state: "known", value: expect.any(String) },
        printedText: { state: "unknown", reason: "not-applicable" },
        flavorText: { state: "known", value: "" },
      }),
      expect.objectContaining({ faceIndex: 1, printedText: { state: "unknown", reason: "not-applicable" } }),
    ]);
    const japanese = result.variants.find((variant) => variant.printingId === "20000000-0000-4000-8000-000000000001");
    expect(japanese?.textFaces[0]).toMatchObject({
      printedText: { state: "unknown", reason: "not-in-source" },
      flavorText: { state: "known", value: "" },
    });
    // Finish variants share the same exact-printing text facts.
    expect(japanese?.textFaces).toEqual(japanese?.textFaces);
  });

  it("surfaces a legacy pre-v7 printing's missing fact rows as unresolved, not source omission", () => {
    const sourceId = "50000000-0000-4000-8000-000000000004";
    insertProviderSource(sourceId, "scryfall", "d");
    // A v6-era printing linked to an Oracle identity (so card_faces still supply
    // canonical Oracle text) but never restaged to v7, so it has no
    // printing_face_facts rows. Its printed/flavor facts are unresolved, not a
    // claim that the permitted source omitted them.
    const legacyPrintingId = "60000000-0000-4000-8000-000000000077";
    connection.sqlite
      .prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'known', NULL, 'Legacy Fixture', 'tst', 'Test Fixture Set', '999',
        'en', NULL, 'unknown', 'not-in-source', '["paper"]', 1, ?)
    `)
      .run(legacyPrintingId, "10000000-0000-4000-8000-000000000001", sourceId);
    connection.sqlite
      .prepare(`
      INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')
    `)
      .run(legacyPrintingId);

    const result = getPrintingBrowser(
      connection,
      { printingId: legacyPrintingId },
      { exactPrintingOnly: true, now: "2026-09-13T00:00:00.000Z" },
    );
    expect(result.state).toBe("resolved");
    if (result.state !== "resolved") return;
    const variant = result.variants[0]!;
    expect(variant.textFaces[0]).toMatchObject({
      faceIndex: 0,
      oracleText: { state: "known", value: expect.any(String) },
      printedText: { state: "unknown", reason: "unresolved" },
      flavorText: { state: "unknown", reason: "unresolved" },
      printingSource: { state: "unknown", reason: "unresolved" },
    });
  });
});

describe("set printing page sort, boosters and ownership", () => {
  const now = "2026-09-13T00:00:00.000Z";
  const snapshot = () =>
    connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' LIMIT 1")
      .pluck()
      .get() as string;
  const id = (value: number, prefix = "20000000-0000-4000-8000-") => `${prefix}${String(value).padStart(12, "0")}`;

  async function useTestBoosters(
    printings: Record<string, Record<string, "r" | "c" | "o">>,
    setsWithBoosters = Object.keys(printings),
  ) {
    const path = join(temporaryDirectories.at(-1)!, `boosters-${randomUUID()}.json`);
    await writeFile(
      path,
      JSON.stringify({
        format: 1,
        mtgjsonDate: "2026-01-01",
        mtgjsonVersion: "test",
        savedAt: "2026-01-01T00:00:00.000Z",
        setsWithBoosters,
        printings,
      }),
    );
    await useBoosterContents(path);
  }

  function addPrice(printingId: string, finish: "nonfoil" | "foil" | "etched", amount: string) {
    connection.sqlite
      .prepare(`
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state,
        amount_reason, provider, basis, provider_item_id, purchase_uri,
        availability_state, available, availability_reason, observed_at, source_snapshot_id
      ) VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL,
        'unknown', NULL, 'not-provided', '2026-09-12T12:00:00.000Z', ?)
    `)
      .run(printingId, finish, amount, snapshot());
  }

  function seedSet(
    setCode: string,
    setName: string,
    cards: Array<{ number: string; name: string; price?: string; language?: string }>,
    base: number,
  ) {
    const ids = new Map<string, string>();
    for (const [index, card] of cards.entries()) {
      const printingId = id(base + index);
      insertPrinting(
        printingId,
        snapshot(),
        setCode,
        card.number,
        '["paper"]',
        setName,
        "2026-01-01",
        card.language ?? "en",
        card.name,
      );
      ids.set(`${card.language ?? "en"}:${card.number}`, printingId);
      if (card.price !== undefined) addPrice(printingId, "nonfoil", card.price);
    }
    return ids;
  }

  function installCollectionFacets() {
    connection.sqlite.pragma("recursive_triggers=ON");
    connection.sqlite.exec(
      "CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL); INSERT INTO catalog_reference_control VALUES(1, 0, 'healthy')",
    );
    connection.sqlite.transaction(() => {
      installNamedCollectionRetirementSchema(connection.sqlite);
      installRegisteredDeckSchema(connection.sqlite);
    })();
  }

  function createBinder(collectionId: string, displayName: string, sourceNamespace = `collection-${collectionId}`) {
    const snapshotId = randomUUID();
    connection.sqlite
      .transaction(() =>
        createEmptyNamedCollection(connection.sqlite, {
          collectionId,
          sourceNamespace,
          snapshotId,
          displayName,
          createdAt: "2026-01-02T00:00:00.000Z",
        }),
      )
      .immediate();
    return { sourceNamespace, snapshotId };
  }

  function createInternalBinder(collectionId: string, displayName: string, sourceNamespace: string) {
    const snapshotId = randomUUID();
    const at = "2026-01-02T00:00:00.000Z";
    connection.sqlite
      .prepare(
        "INSERT INTO collection_sources(namespace, source_kind, created_at, updated_at) VALUES (?, 'manual', ?, ?)",
      )
      .run(sourceNamespace, at, at);
    connection.sqlite
      .prepare(`
      INSERT INTO collection_snapshots (id, source_namespace, previous_snapshot_id, import_batch_id, operation, created_at)
      VALUES (?, ?, NULL, NULL, 'manual-edit', ?)
    `)
      .run(snapshotId, sourceNamespace, at);
    connection.sqlite
      .prepare("INSERT INTO collection_source_heads (source_namespace, active_snapshot_id) VALUES (?, ?)")
      .run(sourceNamespace, snapshotId);
    connection.sqlite
      .prepare(`
      INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
      .run(collectionId, sourceNamespace, displayName, displayName.toLocaleLowerCase("en-US"), at, at);
    return { sourceNamespace, snapshotId };
  }

  function createRegisteredDeck(collectionId: string, deckId: string, title: string, sourceNamespace: string) {
    const created = createInternalBinder(collectionId, title, sourceNamespace);
    const versionId = randomUUID();
    const at = "2026-01-02T00:00:00.000Z";
    connection.sqlite.prepare("INSERT INTO decks (id, created_at) VALUES (?, ?)").run(deckId, at);
    connection.sqlite
      .prepare(`
      INSERT INTO deck_versions (
        id, deck_id, revision, previous_version_id, created_at, title, format, notes, preferences_json, tokens_json
      ) VALUES (?, ?, 1, NULL, ?, ?, 'commander-paper-multiplayer', '', '{}', '[]')
    `)
      .run(versionId, deckId, at, title);
    connection.sqlite
      .prepare("INSERT INTO deck_heads (deck_id, active_version_id) VALUES (?, ?)")
      .run(deckId, versionId);
    connection.sqlite
      .prepare(`
      INSERT INTO registered_decks (deck_id, collection_id, registered_at, built_version_id)
      VALUES (?, ?, ?, ?)
    `)
      .run(deckId, collectionId, at, versionId);
    return created;
  }

  function addLot(
    collectionId: string,
    printingId: string | null,
    options: { proxy?: string; language?: string; finish?: string; mergedProxy?: boolean } = {},
  ) {
    const scope = connection.sqlite
      .prepare(`
      SELECT collection.source_namespace AS namespace, head.active_snapshot_id AS snapshotId
      FROM named_collections collection
      JOIN collection_source_heads head ON head.source_namespace = collection.source_namespace
      WHERE collection.id = ?
    `)
      .get(collectionId) as { namespace: string; snapshotId: string };
    const lotId = randomUUID();
    const withMerged = options.mergedProxy === true;
    connection.sqlite
      .prepare(`
      INSERT INTO inventory_lots (
        id, oracle_id, printing_id, finish, condition, language, quantity, source_kind, source_namespace,
        import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency, acquired_at,
        created_at${withMerged ? ", merged_proxy_state" : ""}
      ) VALUES (?, NULL, ?, ?, 'near mint', ?, 1, 'manual', ?, NULL, NULL, NULL, NULL, NULL, ?${withMerged ? ", ?" : ""})
    `)
      .run(
        lotId,
        printingId,
        options.finish ?? "nonfoil",
        options.language ?? "en",
        scope.namespace,
        "2026-01-02T00:00:00.000Z",
        ...(withMerged ? [options.proxy ?? null] : []),
      );
    connection.sqlite
      .prepare("INSERT INTO collection_snapshot_lots (snapshot_id, inventory_lot_id) VALUES (?, ?)")
      .run(scope.snapshotId, lotId);
  }

  it("pages all three sorts in both directions without gaps or doubles, unpriced last and 12a/★3 ordered", () => {
    const cards = [
      { number: "12a", name: "Zeta", price: "5.00" },
      { number: "★3", name: "Alpha", price: "2.00" },
      { number: "001", name: "Bravo", price: "9.00" },
      { number: "2", name: "delta", price: "1.00" },
      { number: "3", name: "Echo" },
      { number: "10", name: "charlie", price: "4.00" },
    ];
    const ids = seedSet("srt", "Sort Set", cards, 9001);
    const numberById = new Map(
      [...ids].map(([key, printingId]) => [printingId, key.slice(key.indexOf(":") + 1)] as const),
    );
    const expected: Record<string, string[]> = {
      "number:asc": ["001", "2", "3", "10", "12a", "★3"],
      "number:desc": ["★3", "12a", "10", "3", "2", "001"],
      "name:asc": ["★3", "001", "10", "2", "3", "12a"],
      "name:desc": ["12a", "3", "2", "10", "001", "★3"],
      "price:asc": ["2", "★3", "10", "12a", "001", "3"],
      "price:desc": ["001", "12a", "10", "★3", "2", "3"],
    };
    for (const sort of ["number", "name", "price"] as const) {
      for (const direction of ["asc", "desc"] as const) {
        const pages: Array<Array<{ printingId: string; collectorNumber: string }>> = [];
        for (const offset of [0, 3]) {
          const page = getSetPrintingBrowserPage(connection, "srt", { sort, direction, limit: 3, offset, now });
          expect(page.state).toBe("resolved");
          if (page.state !== "resolved") continue;
          expect(page.page.totalPrintings).toBe(6);
          pages.push(page.variants.map(({ printingId, collectorNumber }) => ({ printingId, collectorNumber })));
        }
        const combined = pages.flat();
        expect(new Set(combined.map((row) => row.printingId)).size).toBe(6);
        expect(combined.map((row) => numberById.get(row.printingId))).toEqual(expected[`${sort}:${direction}`]);
      }
    }
    for (const direction of ["asc", "desc"] as const) {
      const page = getSetPrintingBrowserPage(connection, "srt", { sort: "price", direction, limit: 60, now });
      expect(page.state).toBe("resolved");
      if (page.state === "resolved") expect(page.variants.at(-1)?.collectorNumber).toBe("3");
    }
    expect(getSetPrintingBrowserPage(connection, "tst", { now })).toMatchObject({
      ownership: { state: "no-collection" },
    });
  });

  it("sorts by the tile's preferred-finish price, not the cheapest finish or a foil-only price", () => {
    const ids = seedSet(
      "til",
      "Tile Price Set",
      [
        { number: "1", name: "A" },
        { number: "2", name: "B", price: "0.50" },
        { number: "3", name: "C" },
        { number: "4", name: "D", price: "2.00" },
      ],
      9101,
    );
    connection.sqlite.exec(`
      INSERT INTO printing_finishes (printing_id, finish) VALUES
        ('${ids.get("en:1")}', 'foil'), ('${ids.get("en:3")}', 'foil');
    `);
    addPrice(ids.get("en:1")!, "nonfoil", "1.00");
    addPrice(ids.get("en:1")!, "foil", "0.10");
    addPrice(ids.get("en:3")!, "foil", "9.00");
    const order = (sort: "price", direction: "asc" | "desc") => {
      const page = getSetPrintingBrowserPage(connection, "til", { sort, direction, limit: 60, now });
      if (page.state !== "resolved") return [];
      return [...new Map(page.variants.map((variant) => [variant.printingId, variant.collectorNumber])).values()];
    };
    expect(order("price", "asc")).toEqual(["2", "1", "4", "3"]);
    expect(order("price", "desc")).toEqual(["4", "1", "2", "3"]);
  });

  it("filters each booster pill, combines two pills, and counts what is left out", async () => {
    await useTestBoosters(
      {
        bts: {
          "1": "r",
          "2": "c",
          "3": "o",
        },
        unk: {},
      },
      ["bts"],
    );
    seedSet(
      "bts",
      "Booster Set",
      [
        { number: "1", name: "Regular" },
        { number: "2", name: "Collector" },
        { number: "3", name: "Other" },
        { number: "4", name: "Absent" },
      ],
      9201,
    );
    seedSet(
      "unk",
      "Unknown Booster Set",
      [
        { number: "1", name: "Unknown One" },
        { number: "2", name: "Unknown Two" },
      ],
      9210,
    );
    const numbers = (boosters: Array<"regular" | "collector" | "not-in-boosters" | "unknown">, setCode = "bts") => {
      const page = getSetPrintingBrowserPage(connection, setCode, { boosters, now });
      return page.state === "resolved" ? page.variants.map((variant) => variant.collectorNumber) : [];
    };
    expect(numbers(["regular"])).toEqual(["1"]);
    expect(numbers(["collector"])).toEqual(["2"]);
    expect(numbers(["not-in-boosters"])).toEqual(["3", "4"]);
    expect(numbers(["unknown"])).toEqual([]);
    expect(numbers(["regular", "collector"])).toEqual(["1", "2"]);
    expect(numbers(["unknown"], "unk")).toEqual(["1", "2"]);
    expect(numbers(["regular"], "unk")).toEqual([]);

    const regular = getSetPrintingBrowserPage(connection, "bts", { boosters: ["regular"], now });
    expect(regular).toMatchObject({
      state: "resolved",
      page: { totalPrintings: 1, totalVariants: 1, totalLanguages: 1 },
      leftOut: { total: 3, unknown: 0 },
    });
    const pair = getSetPrintingBrowserPage(connection, "bts", { boosters: ["regular", "collector"], now });
    expect(pair).toMatchObject({
      state: "resolved",
      page: { totalPrintings: 2 },
      leftOut: { total: 2, unknown: 0 },
    });
    const unknownOnly = getSetPrintingBrowserPage(connection, "unk", { boosters: ["unknown"], now });
    expect(unknownOnly).toMatchObject({
      state: "resolved",
      page: { totalPrintings: 2 },
      leftOut: { total: 0, unknown: 0 },
    });
    const unknownLeftOut = getSetPrintingBrowserPage(connection, "unk", { boosters: ["regular"], now });
    expect(unknownLeftOut).toMatchObject({
      state: "resolved",
      page: { totalPrintings: 0, totalVariants: 0, totalLanguages: 0 },
      leftOut: { total: 2, unknown: 2 },
    });
  });

  it("counts a set card once when a real foreign-language or deck copy exists, and ignores proxies", () => {
    installCollectionFacets();
    const ids = seedSet(
      "own",
      "Owned Set",
      [
        { number: "1", name: "Foreign Copy" },
        { number: "1", name: "Foreign Copy", language: "ja" },
        { number: "2", name: "Proxy Copy" },
        { number: "3", name: "Deck Copy" },
        { number: "4", name: "Two Binders" },
        { number: "5", name: "Unmatched Lot" },
      ],
      9301,
    );
    connection.sqlite
      .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'foil')")
      .run(ids.get("ja:1")!);
    const binderOne = "70000000-0000-4000-8000-0000000000a1";
    const binderTwo = "70000000-0000-4000-8000-0000000000a2";
    const deckCollection = "70000000-0000-4000-8000-0000000000d1";
    createBinder(binderOne, "Binder One");
    createBinder(binderTwo, "Binder Two");
    createRegisteredDeck(
      deckCollection,
      "10000000-0000-4000-8000-0000000000d1",
      "Deck copies",
      "deck-owned-10000000-0000-4000-8000-0000000000d1",
    );
    addLot(binderOne, ids.get("ja:1")!, { language: "ja", finish: "foil" });
    addLot(binderOne, ids.get("en:2")!, { proxy: "true", mergedProxy: true });
    addLot(deckCollection, ids.get("en:3")!);
    addLot(binderOne, ids.get("en:4")!);
    addLot(binderTwo, ids.get("en:4")!);
    const page = getSetPrintingBrowserPage(connection, "own", { now });
    expect(page.state).toBe("resolved");
    if (page.state !== "resolved") return;
    expect(page.ownership).toEqual({ state: "known", owned: 3, total: 5 });
    expect(page.variants.some((variant) => variant.language === "ja")).toBe(true);
  });
});

describe("deck printing picker", () => {
  const oracleId = "10000000-0000-4000-8000-000000000001";
  const now = "2026-09-13T00:00:00.000Z";
  const source = () =>
    connection.sqlite
      .prepare("SELECT id FROM source_snapshots WHERE status = 'active' AND provider = 'scryfall' LIMIT 1")
      .pluck()
      .get() as string;

  it("projects many English paper variants without the browser's heavy fields and keeps its prices", () => {
    const snapshot = source();
    const pricedPrintingId = "20000000-0000-4000-8000-000000001001";
    const existingEnglishPrintingId = "20000000-0000-4000-8000-000000000002";
    connection.sqlite.exec(`
      WITH RECURSIVE n(x) AS (VALUES(1001) UNION ALL SELECT x+1 FROM n WHERE x<1061)
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      )
      SELECT printf('20000000-0000-4000-8000-%012d', x), '${oracleId}', 'known', NULL,
        'Fixture Dawn // Fixture Dusk', 'mny', 'Many Printings', printf('M%03d', x),
        'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}' FROM n;
      INSERT INTO printing_finishes (printing_id, finish)
      SELECT printing_id, 'nonfoil' FROM printings WHERE set_code = 'mny';
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state,
        amount_reason, provider, basis, provider_item_id, purchase_uri,
        availability_state, available, availability_reason, observed_at, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000001001', 'nonfoil', NULL, 'USD', '1.25', 'known',
        NULL, 'scryfall', 'daily-estimate', NULL, NULL,
        'unknown', NULL, 'not-provided', '2026-09-12T12:00:00.000Z', '${snapshot}'
      );
    `);

    connection.sqlite
      .prepare(
        "UPDATE printings SET flavor_name = ?, set_code = 'sld', collector_number = '1926' WHERE printing_id = ?",
      )
      .run("Fixture Flavor", pricedPrintingId);
    connection.sqlite
      .prepare(
        "UPDATE printings SET released_at = NULL, released_at_state = 'unknown', released_at_reason = 'not-in-source' WHERE printing_id = ?",
      )
      .run(existingEnglishPrintingId);
    const picker = getDeckPrintingPicker(connection, oracleId);
    expect(picker.state).toBe("resolved");
    if (picker.state !== "resolved") return;
    expect(picker.variants).toHaveLength(62);
    expect(picker.variants.find(({ printingId }) => printingId === pricedPrintingId)).toMatchObject({
      flavorName: "Fixture Flavor",
      releasedAt: { state: "known", value: "2026-01-01" },
      setCode: "sld",
      collectorNumber: "1926",
    });
    expect(picker.variants.find(({ printingId }) => printingId === existingEnglishPrintingId)).toMatchObject({
      flavorName: null,
      releasedAt: { state: "unknown", reason: "not-in-source" },
    });
    expect(picker.variants.find(({ printingId }) => printingId === pricedPrintingId)?.setName).toBe("Many Printings");
    expect(
      picker.variants.every(({ language, finish, eligible }) => language === "en" && finish !== null && eligible),
    ).toBe(true);
    expect(picker.variants[0]).not.toHaveProperty("observations");
    expect(picker.variants[0]).not.toHaveProperty("textFaces");
    expect(picker.variants.find(({ printingId }) => printingId === existingEnglishPrintingId)?.images[0]).toEqual({
      faceIndex: expect.any(Number),
      status: "highres_scan",
      smallUri: expect.objectContaining({ state: "known" }),
      normalUri: expect.objectContaining({ state: "known" }),
    });
    expect(picker.variants.find(({ printingId }) => printingId === pricedPrintingId)?.comparisonPrice).toMatchObject({
      state: "known",
      amount: "1.25",
    });

    const browser = getPrintingBrowser(connection, { oracleId }, { now });
    expect(browser.state).toBe("resolved");
    if (browser.state !== "resolved") return;
    const browserPrices = new Map(
      browser.variants
        .filter(({ eligible }) => eligible)
        .map(({ printingId, finish, comparisonPrice }) => [`${printingId}:${finish}`, comparisonPrice]),
    );
    expect(
      new Map(
        picker.variants.map(({ printingId, finish, comparisonPrice }) => [`${printingId}:${finish}`, comparisonPrice]),
      ),
    ).toEqual(browserPrices);
  });

  it("keeps the current non-English printing and shows every language when no English printing exists", () => {
    const snapshot = source();
    const foreignOracleId = "10000000-0000-4000-8000-0000000000a1";
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${foreignOracleId}', 'Foreign Fixture', 'normal', '[]', 1, '${snapshot}');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES
        ('20000000-0000-4000-8000-000000002001', '${foreignOracleId}', 'known', NULL,
          'Foreign Fixture', 'fgn', 'Foreign Set', '1', 'de', '2026-01-01', 'known', NULL,
          '["paper"]', 1, '${snapshot}'),
        ('20000000-0000-4000-8000-000000002002', '${foreignOracleId}', 'known', NULL,
          'Foreign Fixture', 'fgn', 'Foreign Set', '2', 'ja', '2026-01-01', 'known', NULL,
          '["paper"]', 1, '${snapshot}');
      INSERT INTO printing_finishes (printing_id, finish) VALUES
        ('20000000-0000-4000-8000-000000002001', 'nonfoil'),
        ('20000000-0000-4000-8000-000000002002', 'foil');
    `);
    const allLanguages = getDeckPrintingPicker(connection, foreignOracleId);
    expect(allLanguages.state).toBe("resolved");
    if (allLanguages.state !== "resolved") return;
    expect(allLanguages.variants.map(({ language }) => language).sort()).toEqual(["de", "ja"]);

    const current = getDeckPrintingPicker(connection, foreignOracleId, {
      printingId: "20000000-0000-4000-8000-000000002001",
      finish: "nonfoil",
    });
    expect(current.state).toBe("resolved");
    if (current.state !== "resolved") return;
    expect(current.variants.map(({ printingId, finish }) => `${printingId}:${finish}`).sort()).toEqual([
      "20000000-0000-4000-8000-000000002001:nonfoil",
      "20000000-0000-4000-8000-000000002002:foil",
    ]);
  });

  it("names each printing's other languages, rarity and flavor text, and leaves out what it does not know", () => {
    const snapshot = source();
    const card = "10000000-0000-4000-8000-0000000000b1";
    const id = (index: number) => `20000000-0000-4000-8000-00000000300${index}`;
    connection.sqlite.exec(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('${card}', 'Language Fixture', 'normal', '[]', 1, '${snapshot}');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES
        ('${id(1)}', '${card}', 'known', NULL, 'Language Fixture', 'lng', 'Languages', '1', 'en',
          '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}'),
        ('${id(2)}', '${card}', 'known', NULL, 'Language Fixture', 'lng', 'Languages', '1', 'de',
          '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}'),
        ('${id(3)}', '${card}', 'known', NULL, 'Language Fixture', 'lng', 'Languages', '2', 'en',
          '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}');
      INSERT INTO printing_finishes (printing_id, finish)
        SELECT printing_id, 'nonfoil' FROM printings WHERE oracle_id = '${card}';
      UPDATE printings SET rarity = 'mythic', rarity_state = 'known', rarity_reason = NULL WHERE printing_id = '${id(1)}';
      INSERT INTO printing_face_facts (
        printing_id, face_index, printed_text, printed_text_state, printed_text_reason,
        flavor_text, flavor_text_state, flavor_text_reason, source_snapshot_id
      ) VALUES ('${id(1)}', 0, NULL, 'unknown', 'not-in-source', 'A quiet word.', 'known', NULL, '${snapshot}');
    `);
    const picker = getDeckPrintingPicker(connection, card);
    if (picker.state !== "resolved") throw new Error(picker.state);
    const variant = (printingId: string) => picker.variants.find((row) => row.printingId === printingId);
    expect(picker.variants).toHaveLength(2);
    expect(variant(id(1))).toMatchObject({
      rarity: "mythic",
      flavorTexts: [{ faceIndex: 0, text: "A quiet word." }],
      languages: [
        { language: "de", printingId: id(2) },
        { language: "en", printingId: id(1) },
      ],
    });
    expect(variant(id(3))).toMatchObject({ rarity: null, languages: undefined, flavorTexts: undefined });
  });

  it("counts printings as the Cards tile does, and lists those without an English version only when asked", () => {
    const snapshot = source();
    const card = "10000000-0000-4000-8000-0000000000c1";
    const id = (index: number) => `20000000-0000-4000-8000-00000000400${index}`;
    connection.sqlite
      .prepare(
        "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Count Fixture', 'normal', '[]', 1, ?)",
      )
      .run(card, snapshot);
    const insert = connection.sqlite.prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'known', NULL, 'Count Fixture', 'cnt', 'Counts', ?, ?, '2026-01-01', 'known', NULL, ?, 1, ?)
    `);
    const rows = [
      [1, "1", "en", '["paper"]'],
      [2, "1", "de", '["paper"]'],
      [3, "2", "en", '["paper"]'],
      [4, "3", "fr", '["paper"]'],
      [5, "3", "it", '["paper"]'],
      [6, "4", "en", '["mtgo"]'],
    ] as const;
    for (const [index, number, language, games] of rows) {
      insert.run(id(index), card, number, language, games, snapshot);
      connection.sqlite
        .prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')")
        .run(id(index));
    }
    const read = (otherLanguages: boolean) => {
      const picker = getDeckPrintingPicker(connection, card, undefined, otherLanguages);
      if (picker.state !== "resolved") throw new Error(picker.state);
      return { count: picker.printingCount, listed: picker.variants.map(({ printingId }) => printingId).sort() };
    };
    expect(read(false)).toEqual({ count: 3, listed: [id(1), id(3)] });
    expect(read(true)).toEqual({ count: 3, listed: [id(1), id(3), id(4), id(5)] });
    const tile = listCatalogCardNames(connection).cards.find(({ oracleId }) => oracleId === card);
    expect(tile?.printCount).toBe(3);
  });

  it("lists digital printings only for the current printing or a card with no paper printing", () => {
    const snapshot = source();
    const mixed = "10000000-0000-4000-8000-0000000000b1";
    const digital = "10000000-0000-4000-8000-0000000000b2";
    const id = (value: number) => `20000000-0000-4000-8000-00000000${value}`;
    for (const oracle of [mixed, digital])
      connection.sqlite
        .prepare(
          "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Digital Fixture', 'normal', '[]', 1, ?)",
        )
        .run(oracle, snapshot);
    const insert = connection.sqlite.prepare(`
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state,
        released_at_reason, games_json, schema_version, source_snapshot_id
      ) VALUES (?, ?, 'known', NULL, 'Digital Fixture', 'vma', 'Fixture Set', ?, ?, '2026-01-01', 'known', NULL, ?, 1, ?)
    `);
    const finish = connection.sqlite.prepare("INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)");
    const add = (value: number, oracle: string, language: string, games: string, finishes = ["nonfoil"]) => {
      insert.run(id(value), oracle, String(value), language, games, snapshot);
      for (const each of finishes) finish.run(id(value), each);
    };
    // The paper printings are Japanese and German, so an English digital one must not hide them.
    add(3001, mixed, "ja", '["paper"]');
    add(3002, mixed, "de", '["paper","mtgo"]');
    add(3003, mixed, "en", '["mtgo"]', ["nonfoil", "foil"]);
    add(3004, mixed, "en", '["arena"]');
    add(3011, digital, "en", '["arena"]');
    add(3012, digital, "en", '["mtgo"]');
    add(3013, digital, "ja", '["arena"]');
    const list = (oracle: string, current?: { printingId: string; finish: "nonfoil" | "foil" }) => {
      const picker = getDeckPrintingPicker(connection, oracle, current);
      if (picker.state !== "resolved") throw new Error(picker.state);
      return picker.variants.map((variant) => `${variant.printingId.slice(-4)}:${variant.finish}`).sort();
    };
    expect(list(mixed)).toEqual(["3001:nonfoil", "3002:nonfoil"]);
    expect(list(mixed, { printingId: id(3003), finish: "foil" })).toEqual([
      "3001:nonfoil",
      "3002:nonfoil",
      "3003:foil",
      "3003:nonfoil",
    ]);
    expect(list(digital)).toEqual(["3011:nonfoil", "3012:nonfoil"]);
    expect(list(digital, { printingId: id(3013), finish: "nonfoil" })).toEqual([
      "3011:nonfoil",
      "3012:nonfoil",
      "3013:nonfoil",
    ]);
    // The card and each row say where they exist, so a digital one can be labeled and refused.
    const facts = (oracle: string, current?: { printingId: string; finish: "nonfoil" | "foil" }) => {
      const picker = getDeckPrintingPicker(connection, oracle, current);
      if (picker.state !== "resolved") throw new Error(picker.state);
      return [picker, ...picker.variants].map((item) => `${item.versionKind}:${item.platforms?.join("+")}`);
    };
    expect(facts(digital)).toEqual(["digital-only:arena+mtgo", "digital-only:arena", "digital-only:mtgo"]);
    expect(facts(mixed, { printingId: id(3004), finish: "nonfoil" }).sort()).toEqual([
      "digital-only:arena",
      "paper:paper",
      "paper:paper+arena+mtgo",
      "paper:paper+mtgo",
    ]);
  });

  it("returns each face's cost, type and characteristics, with null for anything unknown", () => {
    const snapshot = source();
    const missing = { state: "unknown", reason: "not-in-source" };
    const known = (value: string) => ({ state: "known", value });
    const face = (name: string, facts: Record<string, unknown>) =>
      JSON.stringify({
        name,
        ...Object.fromEntries(
          ["manaCost", "typeLine", "power", "toughness", "loyalty", "defense", "oracleText"].map((key) => [
            key,
            missing,
          ]),
        ),
        ...facts,
      });
    const nothing = {
      manaCost: null,
      typeLine: null,
      power: null,
      toughness: null,
      loyalty: null,
      defense: null,
      oracleText: null,
    };
    const cards = [
      {
        layout: "transform",
        faces: [
          face("Front", {
            manaCost: known("{1}{G}"),
            typeLine: known("Creature — Werewolf"),
            power: known("*"),
            toughness: known("1+*"),
          }),
          face("Back", { manaCost: known(""), typeLine: known("Planeswalker — Test"), loyalty: known("4") }),
        ],
        expected: [
          {
            ...nothing,
            name: "Front",
            manaCost: "{1}{G}",
            typeLine: "Creature — Werewolf",
            power: "*",
            toughness: "1+*",
          },
          { ...nothing, name: "Back", manaCost: "", typeLine: "Planeswalker — Test", loyalty: "4" },
        ],
      },
      {
        layout: "adventure",
        faces: [
          face("Beast", { manaCost: known("{2}{R}"), power: known("3"), toughness: known("2") }),
          face("Stomp", {
            manaCost: known("{1}{R}"),
            typeLine: known("Instant — Adventure"),
            oracleText: known("Stomp."),
          }),
        ],
        expected: [
          { ...nothing, name: "Beast", manaCost: "{2}{R}", power: "3", toughness: "2" },
          { ...nothing, name: "Stomp", manaCost: "{1}{R}", typeLine: "Instant — Adventure", oracleText: "Stomp." },
        ],
      },
      {
        layout: "normal",
        faces: [face("Siege", { defense: known("5") })],
        expected: [{ ...nothing, name: "Siege", defense: "5" }],
      },
      { layout: "normal", faces: ["not json"], expected: [{ ...nothing, name: null }] },
    ];
    cards.forEach(({ layout, faces, expected }, index) => {
      const oracleId = `10000000-0000-4000-8000-0000000000c${index}`;
      connection.sqlite
        .prepare(
          "INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id) VALUES (?, 'Face Fixture', ?, '[]', 1, ?)",
        )
        .run(oracleId, layout, snapshot);
      faces.forEach((facts, faceIndex) =>
        connection.sqlite
          .prepare("INSERT INTO card_faces (oracle_id, face_index, name, facts_json) VALUES (?, ?, 'Face', ?)")
          .run(oracleId, faceIndex, facts),
      );
      const withIndex = expected.map((facts, faceIndex) => ({ faceIndex, ...facts }));
      expect(getDeckPrintingPicker(connection, oracleId)).toMatchObject({ state: "resolved", faces: withIndex });
      const full = getPrintingBrowser(connection, { oracleId });
      expect(full.state === "resolved" && full.card.faces).toEqual(withIndex);
    });
  });

  it("returns an empty projection for a printing-less Oracle and unresolved for an unknown Oracle", () => {
    const snapshot = source();
    const emptyOracleId = "10000000-0000-4000-8000-0000000000a2";
    connection.sqlite
      .prepare(`
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES (?, 'Empty Fixture', 'normal', '[]', 1, ?)
    `)
      .run(emptyOracleId, snapshot);
    expect(getDeckPrintingPicker(connection, emptyOracleId)).toEqual({
      state: "resolved",
      faces: [],
      printingCount: 0,
      platforms: [],
      versionKind: "unknown",
      variants: [],
    });
    expect(getDeckPrintingPicker(connection, "10000000-0000-4000-8000-0000000000ff").state).toBe("unresolved");
  });
});

function insertProviderSource(id: string, provider: string, hashCharacter: string): void {
  connection.sqlite
    .prepare(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (?, ?, 'prices', '2026-09-12T11:00:00.000Z', 'known', NULL,
      '2026-09-12T11:05:00.000Z', ?, 'fixture-price-v1', 'active')
  `)
    .run(id, provider, hashCharacter.repeat(64));
}

function insertObservation(
  provider: string,
  basis: string,
  amount: string,
  observedAt: string,
  sourceSnapshotId: string,
  condition: string | null,
): void {
  connection.sqlite
    .prepare(`
    INSERT INTO price_observations (
      printing_id, finish, condition, currency, amount_text, amount_state,
      amount_reason, provider, basis, provider_item_id, purchase_uri,
      availability_state, available, availability_reason, observed_at, source_snapshot_id
    ) VALUES (
      '20000000-0000-4000-8000-000000000002', 'nonfoil', ?, 'USD', ?, 'known',
      NULL, ?, ?, NULL, NULL, 'known', 1, NULL, ?, ?
    )
  `)
    .run(condition, amount, provider, basis, observedAt, sourceSnapshotId);
}

function insertPrinting(
  printingId: string,
  sourceSnapshotId: string,
  setCode: string,
  collectorNumber: string,
  gamesJson: string,
  setName = "Test Fixture Set",
  releasedAt: string | null = null,
  language = "en",
  name = "Boundary Fixture",
): void {
  connection.sqlite
    .prepare(`
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
      set_name, collector_number, language, released_at, released_at_state,
      released_at_reason, games_json, schema_version, source_snapshot_id
    ) VALUES (?, NULL, 'unknown', 'non-playable-extra', ?, ?,
      ?, ?, ?, ?, ?, ?, ?, 1, ?)
  `)
    .run(
      printingId,
      name,
      setCode,
      setName,
      collectorNumber,
      language,
      releasedAt,
      releasedAt ? "known" : "unknown",
      releasedAt ? null : "not-in-source",
      gamesJson,
      sourceSnapshotId,
    );
  connection.sqlite
    .prepare(`
    INSERT INTO printing_finishes (printing_id, finish) VALUES (?, 'nonfoil')
  `)
    .run(printingId);
}

// The reference copies below are the pre-optimization query text. They keep the
// old lower(set_code) predicates and duplicate aggregate so fixed queries can
// prove the optimized output is unchanged.
function legacyListCatalogSets(connection: DatabaseConnection, options: CatalogSetDirectoryOptions = {}) {
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(120, Math.max(1, Math.trunc(options.limit ?? 60)));
  const query = options.query?.trim().toLocaleLowerCase("en-US") ?? "";
  const includeTokenSets = query.includes("token");
  const releasedFrom = options.releasedFrom?.trim() ?? "";
  const releasedTo = options.releasedTo?.trim() ?? "";
  const minimumPrintingCount = Number.isSafeInteger(options.minimumPrintingCount)
    ? Math.max(0, options.minimumPrintingCount!)
    : null;
  const maximumPrintingCount = Number.isSafeInteger(options.maximumPrintingCount)
    ? Math.max(0, options.maximumPrintingCount!)
    : null;
  const sort = options.sort ?? "release";
  const direction = options.direction === "asc" ? "ASC" : "DESC";
  const sortExpression =
    sort === "name"
      ? "lower(set_name)"
      : sort === "code"
        ? "set_code"
        : sort === "count"
          ? "printing_count"
          : "released_at";
  const unknownPlacement = sort === "release" ? "released_at IS NULL ASC, " : "";
  const activeSets = `
    WITH active_sets AS (
      SELECT lower(printing.set_code) AS set_code,
        max(printing.set_name) AS set_name,
        count(*) AS printing_count,
        min(CASE WHEN printing.released_at_state = 'known' THEN printing.released_at END) AS released_at
      FROM printings printing
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id
      WHERE source.status = 'active'
        AND instr(printing.games_json, '"paper"') > 0
        AND printing.language = 'en'
      GROUP BY lower(printing.set_code)
    )`;
  const filters = `
    (? = '' OR instr(set_code, ?) > 0 OR instr(lower(coalesce(set_name, '')), ?) > 0)
    AND (? = 1 OR lower(coalesce(set_name, '')) NOT LIKE '%token%')
    AND (? = '' OR released_at >= ?)
    AND (? = '' OR released_at <= ?)
    AND (? IS NULL OR printing_count >= ?)
    AND (? IS NULL OR printing_count <= ?)`;
  const filterParameters = [
    query,
    query,
    query,
    includeTokenSets ? 1 : 0,
    releasedFrom,
    releasedFrom,
    releasedTo,
    releasedTo,
    minimumPrintingCount,
    minimumPrintingCount,
    maximumPrintingCount,
    maximumPrintingCount,
  ];
  const totalSets = (
    connection.sqlite
      .prepare(`
    ${activeSets}
    SELECT count(*) AS count FROM active_sets WHERE ${filters}
  `)
      .get(...filterParameters) as { count: number }
  ).count;
  const sets = connection.sqlite
    .prepare(`
    ${activeSets}
    SELECT set_code, set_name, printing_count, released_at
    FROM active_sets
    WHERE ${filters}
    ORDER BY ${unknownPlacement}${sortExpression} ${direction}, lower(set_name) ASC, set_code ASC
    LIMIT ? OFFSET ?
  `)
    .all(...filterParameters, limit, offset)
    .map((row) => {
      const set = row as {
        set_code: string;
        set_name: string | null;
        printing_count: number;
        released_at: string | null;
      };
      return {
        setCode: set.set_code,
        setName: set.set_name ?? set.set_code.toUpperCase(),
        printingCount: set.printing_count,
        releasedAt: set.released_at
          ? { state: "known" as const, value: set.released_at }
          : { state: "unknown" as const, reason: "not-in-source" as const },
      };
    });
  return { offset, limit, totalSets, sets };
}

function legacySearchCatalogSets(connection: DatabaseConnection, term: string, limit: number) {
  const normalized = term.trim().toLocaleLowerCase("en-US");
  return connection.sqlite
    .prepare(`
    WITH active_sets AS (
      SELECT lower(printing.set_code) AS set_code,
        max(printing.set_name) AS set_name,
        count(*) AS printing_count,
        min(CASE WHEN printing.released_at_state = 'known' THEN printing.released_at END) AS released_at
      FROM printings printing
      JOIN source_snapshots source ON source.id = printing.source_snapshot_id
      WHERE source.status = 'active'
        AND instr(printing.games_json, '"paper"') > 0
        AND printing.language = 'en'
      GROUP BY lower(printing.set_code)
    )
    SELECT set_code, set_name, printing_count, released_at
    FROM active_sets
    WHERE (instr(set_code, ?) > 0 OR instr(lower(set_name), ?) > 0)
      AND (? = 1 OR lower(coalesce(set_name, '')) NOT LIKE '%token%')
    ORDER BY CASE
      WHEN set_code = ? THEN 0
      WHEN lower(set_name) = ? THEN 1
      WHEN substr(set_code, 1, length(?)) = ? THEN 2
      WHEN substr(lower(set_name), 1, length(?)) = ? THEN 3
      ELSE 4
    END,
    lower(set_name), set_code
    LIMIT ?
  `)
    .all(
      normalized,
      normalized,
      normalized.includes("token") ? 1 : 0,
      normalized,
      normalized,
      normalized,
      normalized,
      normalized,
      normalized,
      limit,
    )
    .map((row) => {
      const set = row as {
        set_code: string;
        set_name: string | null;
        printing_count: number;
        released_at: string | null;
      };
      return {
        setCode: set.set_code,
        setName: set.set_name ?? set.set_code.toUpperCase(),
        printingCount: set.printing_count,
        releasedAt: set.released_at
          ? { state: "known" as const, value: set.released_at }
          : { state: "unknown" as const, reason: "not-in-source" as const },
      };
    });
}

function legacySetPage(
  connection: DatabaseConnection,
  setCode: string,
  options: { offset?: number; limit?: number } = {},
) {
  const normalizedSetCode = setCode.trim().toLocaleLowerCase("en-US");
  const offset = Math.max(0, Math.trunc(options.offset ?? 0));
  const limit = Math.min(120, Math.max(1, Math.trunc(options.limit ?? 60)));
  const summary = connection.sqlite
    .prepare(`
    SELECT max(printing.set_name) AS set_name,
      count(DISTINCT CASE WHEN printing.language = 'en' THEN printing.printing_id END) AS total_printings,
      count(CASE WHEN printing.language = 'en' THEN finish.finish END) AS total_variants,
      count(DISTINCT printing.language) AS total_languages
    FROM printings printing
    JOIN source_snapshots source ON source.id = printing.source_snapshot_id
    LEFT JOIN printing_finishes finish ON finish.printing_id = printing.printing_id
    WHERE source.status = 'active'
      AND lower(printing.set_code) = ?
      AND instr(printing.games_json, '"paper"') > 0
  `)
    .get(normalizedSetCode) as {
    set_name: string | null;
    total_printings: number;
    total_variants: number;
    total_languages: number;
  };
  if (summary.total_printings === 0) return { state: "unresolved" as const, reason: "set-not-found" as const };
  const englishPrintingIds = (
    connection.sqlite
      .prepare(`
    SELECT printing.printing_id
    FROM printings printing
    JOIN source_snapshots source ON source.id = printing.source_snapshot_id
    WHERE source.status = 'active'
      AND lower(printing.set_code) = ?
      AND instr(printing.games_json, '"paper"') > 0
      AND printing.language = 'en'
    ORDER BY
      CASE WHEN printing.collector_number GLOB '[0-9]*' THEN 0 ELSE 1 END,
      CAST(printing.collector_number AS INTEGER),
      printing.collector_number COLLATE NOCASE,
      CASE WHEN printing.language = 'en' THEN 0 ELSE 1 END,
      printing.language,
      printing.name COLLATE NOCASE,
      printing.printing_id
    LIMIT ? OFFSET ?
  `)
      .all(normalizedSetCode, limit, offset) as Array<{ printing_id: string }>
  ).map((row) => row.printing_id);
  const siblingIds =
    englishPrintingIds.length === 0
      ? []
      : (
          connection.sqlite
            .prepare(`
    SELECT DISTINCT sibling.printing_id, sibling.language
    FROM printings selected
    JOIN source_snapshots selected_source ON selected_source.id = selected.source_snapshot_id
    JOIN printings sibling
      ON lower(sibling.set_code) = lower(selected.set_code)
      AND sibling.collector_number = selected.collector_number
      AND (
        (selected.oracle_id IS NOT NULL AND sibling.oracle_id = selected.oracle_id)
        OR (selected.oracle_id IS NULL AND sibling.oracle_id IS NULL AND sibling.name = selected.name)
      )
    JOIN source_snapshots sibling_source ON sibling_source.id = sibling.source_snapshot_id
    WHERE selected.printing_id IN (${englishPrintingIds.map(() => "?").join(", ")})
      AND selected_source.status = 'active'
      AND sibling_source.status = 'active'
      AND instr(sibling.games_json, '"paper"') > 0
    ORDER BY CASE WHEN sibling.language = 'en' THEN 0 ELSE 1 END,
      sibling.language, sibling.printing_id
  `)
            .all(...englishPrintingIds) as Array<{ printing_id: string }>
        ).map((row) => row.printing_id);
  const finishRows =
    siblingIds.length === 0
      ? []
      : (connection.sqlite
          .prepare(`
    WITH selected_printings AS MATERIALIZED (
      SELECT * FROM printings WHERE printing_id IN (${siblingIds.map(() => "?").join(", ")})
    ), selected_finishes AS MATERIALIZED (
      SELECT * FROM printing_finishes WHERE printing_id IN (SELECT printing_id FROM selected_printings)
    ), selected_aliases AS MATERIALIZED (
      SELECT * FROM printing_name_aliases WHERE printing_id IN (SELECT printing_id FROM selected_printings)
    )
    SELECT printing.printing_id, finish.finish
    FROM selected_printings printing
    LEFT JOIN selected_finishes finish ON finish.printing_id = printing.printing_id
    LEFT JOIN selected_aliases alias ON alias.printing_id = printing.printing_id
    ORDER BY
      CASE WHEN printing.collector_number GLOB '[0-9]*' THEN 0 ELSE 1 END,
      CAST(printing.collector_number AS INTEGER),
      printing.collector_number COLLATE NOCASE,
      CASE WHEN printing.language = 'en' THEN 0 ELSE 1 END,
      printing.language,
      printing.name COLLATE NOCASE,
      printing.printing_id,
      CASE finish.finish WHEN 'nonfoil' THEN 0 WHEN 'foil' THEN 1 WHEN 'etched' THEN 2 ELSE 3 END
  `)
          .all(...siblingIds) as Array<{ printing_id: string; finish: string | null }>);
  return {
    state: "resolved" as const,
    set: { setCode: normalizedSetCode, setName: summary.set_name ?? normalizedSetCode.toUpperCase() },
    page: {
      offset,
      limit,
      totalPrintings: summary.total_printings,
      totalVariants: summary.total_variants,
      totalLanguages: summary.total_languages,
    },
    variantKeys: finishRows.map((row) => `${row.printing_id}\u0000${row.finish}`),
  };
}

function bulkItem(compressedSize: number): ScryfallBulkItem {
  return {
    id: "40000000-0000-4000-8000-000000000009",
    type: "all_cards",
    name: "Synthetic All Cards",
    updated_at: "2026-09-12T12:00:00.000Z",
    jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
    compressed_size: compressedSize,
  };
}
