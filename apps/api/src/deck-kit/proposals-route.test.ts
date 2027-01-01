import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { copyFile, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import {
  type DeckBoard,
  type DeckDocument,
  type DeckKitBuildResult,
  type DeckKitProposalsResult,
  type Finish,
  normalizeCatalogName,
} from "@mtg-tool/shared";
import { afterEach, expect, it, vi } from "vitest";
import { installNamedCollectionRetirementSchema } from "../../../../packages/data/src/named-collection-schema.js";
import { buildApp } from "../app.js";
import { buildForList } from "./analyze.js";
import { buildDecksRequest } from "./build-worker.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  vi.restoreAllMocks();
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const matchedOracleId = "10000000-0000-4000-8000-000000000001";
const snapshotId = "20000000-0000-4000-8000-000000000001";
const binderId = "30000000-0000-4000-8000-000000000001";
const kitFixture = new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url);
const buildOracleId = (index: number) => `40000000-0000-4000-8000-${String(index).padStart(12, "0")}`;
const owned = new Map([
  ["Atraxa, Grand Unifier", 1],
  ["Plains", 3],
  ["Sol Ring", 2],
]);

type BuildSetupOptions = {
  /** Catalog rows for every fixture card, not only the owned ones (a default-pool build needs them). */
  allPrintings?: boolean;
  /** Owned lots per card; the default is one nonfoil lot holding the card's `owned` quantity. */
  lots?: Record<string, { finish: Finish; quantity: number }[]>;
  /** A newer plain printing nobody owns, so the catalog default differs from the owned copy. */
  newerUnowned?: string[];
  /** A catalog from before the printing flags (#1106): the printings table lacks those columns. */
  legacyPrintingFlags?: boolean;
  /** Price observations per card name on its first (default) or newer printing. */
  prices?: Record<string, { printing?: "first" | "newer"; finish?: Finish; amount: string }[]>;
};

async function setup(
  cache: "present" | "missing" | "invalid" | "build",
  format?: "no-format",
  options: BuildSetupOptions = {},
) {
  directory = await mkdtemp(join(tmpdir(), "mtg-proposals-"));
  const database = join(directory, "catalog.sqlite");
  const ownedPrintingIds = new Map<string, string>();
  const newerPrintingIds = new Map<string, string>();
  if (cache === "present" || cache === "build") {
    if (cache === "present") await copyFile(kitFixture, join(directory, "cards.json"));
    const catalog = openDatabase(database);
    try {
      migrateDatabase(catalog);
      catalog.sqlite.exec(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshotId}', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active')`);
      // The proposals fixture resolves this card by name; the build fixture owns all its cards.
      if (cache === "present")
        catalog.sqlite.exec(`
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES ('${matchedOracleId}', 'Swords to Plowshares', 'normal', '["W"]', 1, '${snapshotId}');
        INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
          VALUES ('${matchedOracleId}', 'primary', -1, 'Swords to Plowshares', 'swords to plowshares', '${snapshotId}')`);
      if (cache === "build") {
        catalog.sqlite.pragma("foreign_keys=ON");
        catalog.sqlite.pragma("recursive_triggers=ON");
        catalog.sqlite
          .transaction(() => {
            catalog.sqlite.exec(`
            CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
            INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
          `);
            installNamedCollectionRetirementSchema(catalog.sqlite);
          })
          .immediate();
        const cards = (JSON.parse(await readFile(kitFixture, "utf8")) as { oracle_id: string; name: string }[]).map(
          (card, index) => ({ ...card, oracle_id: buildOracleId(index) }),
        );
        await writeFile(join(directory, "cards.json"), JSON.stringify(cards));
        const at = "2026-11-04T12:00:00.000Z";
        catalog.sqlite.exec(`
          INSERT INTO collection_sources VALUES ('build-binder', 'import', '${at}', '${at}');
          INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
            VALUES ('build-batch', 'build-binder', '${"b".repeat(64)}', 'fixture-v1', 'applied', '${at}', '${at}');
          INSERT INTO collection_snapshots VALUES ('build-snapshot', 'build-binder', NULL, 'build-batch', 'import-replace', '${at}');
          INSERT INTO collection_source_heads VALUES ('build-binder', 'build-snapshot');
          INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at)
            VALUES ('${binderId}', 'build-binder', 'Build binder', 'build binder', '${at}', '${at}');
        `);
        let rowOrdinal = 0;
        const addPrinting = (name: string, oracleId: string, index: number, releasedAt: string) => {
          const printingId = randomUUID();
          catalog.sqlite
            .prepare(`
            INSERT INTO printings (printing_id, oracle_id, oracle_id_state, name, set_code, set_name, collector_number,
              language, released_at, released_at_state, games_json, schema_version, source_snapshot_id)
            VALUES (?, ?, 'known', ?, 'tst', 'Test Set', ?, 'en', ?, 'known', '["paper"]', 1, ?)
          `)
            .run(printingId, oracleId, name, String(index + 1), releasedAt, snapshotId);
          catalog.sqlite
            .prepare(`INSERT INTO printing_images (printing_id, face_index, image_status, small_uri,
            small_uri_state, normal_uri, normal_uri_state, source_snapshot_id)
            VALUES (?, -1, 'highres_scan', 'https://x/s.jpg', 'known', 'https://x/n.jpg', 'known', ?)`)
            .run(printingId, snapshotId);
          return printingId;
        };
        for (const [index, { name, oracle_id }] of cards.entries()) {
          const quantity = owned.get(name);
          const plannedLots =
            options.lots?.[name] ?? (quantity === undefined ? [] : [{ finish: "nonfoil" as const, quantity }]);
          if (!options.allPrintings && quantity === undefined) continue;
          catalog.sqlite
            .prepare(`
            INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
            VALUES (?, ?, 'normal', '[]', 1, ?)
          `)
            .run(oracle_id, name, snapshotId);
          catalog.sqlite
            .prepare(`
            INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
            VALUES (?, 'primary', -1, ?, ?, ?)
          `)
            .run(oracle_id, name, normalizeCatalogName(name), snapshotId);
          const printingId = addPrinting(name, oracle_id, index, "2026-01-01");
          ownedPrintingIds.set(name, printingId);
          for (const finish of new Set(plannedLots.map((lot) => lot.finish)))
            catalog.sqlite.prepare("INSERT OR IGNORE INTO printing_finishes VALUES (?, ?)").run(printingId, finish);
          if (options.newerUnowned?.includes(name)) {
            const newer = addPrinting(name, oracle_id, index, "2026-03-01");
            newerPrintingIds.set(name, newer);
            catalog.sqlite.prepare("INSERT INTO printing_finishes VALUES (?, 'nonfoil')").run(newer);
          }
          for (const price of options.prices?.[name] ?? []) {
            const pricePrintingId =
              price.printing === "newer" ? newerPrintingIds.get(name)! : ownedPrintingIds.get(name)!;
            const finish = price.finish ?? "nonfoil";
            catalog.sqlite
              .prepare("INSERT OR IGNORE INTO printing_finishes VALUES (?, ?)")
              .run(pricePrintingId, finish);
            catalog.sqlite
              .prepare(`INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state,
                amount_reason, provider, basis, provider_item_id, purchase_uri, availability_state, available,
                availability_reason, observed_at, source_snapshot_id)
                VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'unknown', NULL,
                'not-provided', '2026-11-04T12:00:00.000Z', ?)`)
              .run(pricePrintingId, finish, price.amount, snapshotId);
          }
          for (const lotPlan of plannedLots) {
            rowOrdinal += 1;
            catalog.sqlite
              .prepare(`
              INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
              VALUES ('build-batch', ?, '{}', 'matched', '{}')
            `)
              .run(rowOrdinal);
            const lot = randomUUID();
            catalog.sqlite
              .prepare(`
              INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
                source_namespace, import_batch_id, import_row_ordinal, created_at)
              VALUES (?, ?, ?, ?, 'near_mint', 'en', ?, 'import', 'build-binder', 'build-batch', ?, ?)
            `)
              .run(lot, oracle_id, printingId, lotPlan.finish, lotPlan.quantity, rowOrdinal, at);
            catalog.sqlite.prepare("INSERT INTO collection_snapshot_lots VALUES ('build-snapshot', ?)").run(lot);
          }
        }
        if (options.legacyPrintingFlags)
          for (const column of [
            "promo",
            "promo_types_json",
            "full_art",
            "border_color",
            "frame_effects_json",
            "set_type",
          ])
            catalog.sqlite.exec(`ALTER TABLE printings DROP COLUMN ${column}`);
      }
    } finally {
      catalog.close();
    }
  } else if (cache === "invalid") {
    await writeFile(join(directory, "cards.json"), "{}");
  }
  app = await buildApp({
    catalogDatabasePath: database,
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: directory,
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const created = await app.inject({
    method: "POST",
    url: "/api/decks",
    headers,
    payload: { title: "Proposals", format },
  });
  expect(created.statusCode, created.body).toBe(201);
  const { document } = created.json<{ document: DeckDocument }>();
  return { document, headers, url: `/api/decks/${document.deckId}/proposals`, ownedPrintingIds, newerPrintingIds };
}

function entry(board: DeckBoard, name: string, quantity: number) {
  return {
    entryId: randomUUID(),
    name,
    board,
    quantity,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
    printing: { state: "unlocked" },
  };
}

it("projects one-copy changes, resolves exact catalog names and rejects stale or foreign reads", async () => {
  const { document, headers, url } = await setup("present");
  const saved = await app.inject({
    method: "POST",
    url: `/api/decks/${document.deckId}/versions`,
    headers,
    payload: {
      expectedActiveVersionId: document.version.versionId,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: [entry("commander", "Atraxa, Grand Unifier", 1), entry("mainboard", "plains", 99)],
        },
      },
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const response = await app.inject(url);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const result = response.json<DeckKitProposalsResult>();
  expect(result.status).toBe("ok");
  if (result.status !== "ok") throw new Error(response.body);
  expect(result.proposals).toHaveLength(5);
  expect(result.proposals.find(({ add }) => add.name === "Swords to Plowshares")).toEqual({
    id: expect.any(String),
    status: expect.stringMatching(/^(checked|provisional)$/),
    cut: { name: "plains", quantity: 1 },
    add: { name: "Swords to Plowshares", oracleId: matchedOracleId, priceUsd: "1" },
    target: { label: "lands", before: 99, after: 98, improved: true },
    reasonSummary: "Trims the excess lands.",
    rationale: [expect.any(String)],
    provisionalReasons: expect.any(Array),
  });
  expect(result.proposals.find(({ add }) => add.name === "Sol Ring")?.add.oracleId).toBeNull();
  expect(result.pins).toMatchObject({
    kit: { libSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
    cardData: { sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
    profile: { id: "commander" },
  });
  expect((await app.inject(`${url}?versionId=${document.version.versionId}`)).statusCode).toBe(409);
  expect((await app.inject(`${url}?versionId=invalid`)).statusCode).toBe(400);
  expect((await app.inject({ url, headers: { origin: "https://example.com" } })).statusCode).toBe(403);
});

it("gives a cut its deck entry's exact printing, else the default printing", async () => {
  const { document, headers, url, ownedPrintingIds, newerPrintingIds } = await setup("build", undefined, {
    allPrintings: true,
    newerUnowned: ["Plains"],
  });
  let activeVersionId = document.version.versionId;
  const save = async (printingId?: string) => {
    const entries = [
      {
        ...entry("commander", "Atraxa, Grand Unifier", 1),
        identity: { state: "known" as const, oracleId: buildOracleId(3) },
      },
      {
        ...entry("mainboard", "Plains", 99),
        identity: { state: "known" as const, oracleId: buildOracleId(19) },
        printing: printingId
          ? { state: "printing" as const, printingId, finish: { state: "any" as const } }
          : { state: "unlocked" as const },
      },
    ];
    const response = await app.inject({
      method: "POST",
      url: `/api/decks/${document.deckId}/versions`,
      headers,
      payload: {
        expectedActiveVersionId: activeVersionId,
        document: { ...document, version: { ...document.version, entries } },
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const saved = response.json<{ document: DeckDocument }>().document;
    activeVersionId = saved.version.versionId;
    return saved;
  };
  const proposal = async () => {
    const response = await app.inject(url);
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json<DeckKitProposalsResult>();
    if (result.status !== "ok") throw new Error(response.body);
    return result.proposals.find(({ add }) => add.name === "Swords to Plowshares");
  };

  const exact = await save(ownedPrintingIds.get("Plains"));
  expect((await proposal())?.cut).toMatchObject({ name: "Plains", printingId: ownedPrintingIds.get("Plains") });
  await save();
  expect((await proposal())?.cut).toMatchObject({ name: "Plains", printingId: newerPrintingIds.get("Plains") });
});

it("reports a missing cache", async () => {
  const { url } = await setup("missing");
  const response = await app.inject(url);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ status: "missing-card-cache" });
});

it("reports an unsupported format even without card data", async () => {
  const { url } = await setup("missing", "no-format");
  const response = await app.inject(url);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ status: "unsupported-profile", profileId: "no-format" });
});

it("returns an unavailable response if the cache cannot be read", async () => {
  const { url } = await setup("invalid");
  const response = await app.inject(url);
  expect(response.statusCode, response.body).toBe(503);
  expect(response.json()).toEqual({ error: "Deck proposals could not be calculated." });
});

async function buildSetup(cache: Parameters<typeof setup>[0], format?: "no-format", options?: BuildSetupOptions) {
  const { document, headers, ownedPrintingIds, newerPrintingIds } = await setup(cache, format, options);
  const path = `/api/decks/${document.deckId}`;
  return {
    document,
    headers,
    path,
    ownedPrintingIds,
    newerPrintingIds,
    save: async (source: DeckDocument, entries: ReturnType<typeof entry>[]) => {
      const response = await app.inject({
        method: "POST",
        url: `${path}/versions`,
        headers,
        payload: {
          expectedActiveVersionId: source.version.versionId,
          document: { ...source, version: { ...source.version, entries } },
        },
      });
      expect(response.statusCode, response.body).toBe(200);
      return response.json<{ document: DeckDocument }>().document;
    },
    build: (
      versionId: string,
      pool: { kind: "none" | "all" } | { kind: "binder"; namespace: string } = { kind: "none" },
      requestHeaders = headers,
      extra: Record<string, unknown> = {},
    ) =>
      app.inject({
        method: "POST",
        url: `${path}/build`,
        headers: requestHeaders,
        payload: { versionId, pool, bracket: 3, ...extra },
      }),
  };
}

it("guards build requests before they reach the worker", async () => {
  const { build, document, headers, save } = await buildSetup("missing");
  const versionId = document.version.versionId;
  expect((await build(versionId, { kind: "none" }, { ...headers, origin: "https://example.com" })).statusCode).toBe(
    403,
  );
  expect(
    (await build(versionId, { kind: "none" }, { ...headers, "x-mtg-tool-write-token": "invalid" })).statusCode,
  ).toBe(403);
  const empty = await build(versionId);
  expect(empty.statusCode).toBe(400);
  expect(empty.json()).toEqual({ error: "Add a commander first" });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  expect((await build(versionId)).statusCode).toBe(409);
  const missing = await build(ready.version.versionId);
  expect(missing.statusCode).toBe(200);
  expect(missing.json()).toEqual({ status: "missing-card-cache" });
});

it("reports the unsupported profile for a non-Commander deck", async () => {
  const { build, document } = await buildSetup("missing", "no-format");
  const response = await build(document.version.versionId);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({ status: "unsupported-profile", profileId: "no-format" });
});

it("validates the new cards amount and refuses it without a binder pool", async () => {
  const { build, document, headers, save } = await buildSetup("missing");
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const noBinder = await build(ready.version.versionId, { kind: "none" }, headers, { newCardsBudget: 5 });
  expect(noBinder.statusCode, noBinder.body).toBe(400);
  expect(noBinder.json()).toEqual({ error: "Choose a binder to set an amount for new cards." });
  for (const newCardsBudget of [0, -1, 1.234]) {
    const invalid = await build(ready.version.versionId, { kind: "all" }, headers, { newCardsBudget });
    expect(invalid.statusCode, String(newCardsBudget)).toBe(400);
    expect(invalid.json()).toEqual({ error: "Deck build request is invalid" });
  }
});

it("refuses a maxTotal wish with a binder pool and accepts it without one", async () => {
  const { build, document, headers, save } = await buildSetup("missing");
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const noBinder = await build(ready.version.versionId, { kind: "none" }, headers, {
    wishes: { maxTotal: 50 },
  });
  expect(noBinder.statusCode, noBinder.body).toBe(200);
  expect(noBinder.json()).toEqual({ status: "missing-card-cache" });
  const binder = await build(ready.version.versionId, { kind: "binder", namespace: binderId }, headers, {
    wishes: { maxTotal: 50 },
  });
  expect(binder.statusCode, binder.body).toBe(400);
  expect(binder.json()).toEqual({ error: "Use the amount for new cards with a binder." });
});

it("refuses realDecks in the build request and removes the lookup route", async () => {
  const { build, document, headers, save, path } = await buildSetup("missing");
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const refused = await build(ready.version.versionId, { kind: "none" }, headers, { realDecks: true });
  expect(refused.statusCode, refused.body).toBe(400);
  expect(refused.json()).toEqual({ error: "Deck build request is invalid" });
  const lookup = await app.inject({
    method: "POST",
    url: `${path}/build/real-decks`,
    headers,
    payload: { versionId: ready.version.versionId },
  });
  expect(lookup.statusCode, lookup.body).toBe(404);
});

it("leaves the build request object unchanged without wishes", () => {
  expect(buildDecksRequest({ commanders: ["Atraxa, Grand Unifier"], bracket: 3, newCardsBudget: 12 })).toEqual({
    intent: "build",
    commanders: ["Atraxa, Grand Unifier"],
    pool: { kind: "csv-plus-buys", path: "binder" },
    budget: { maxTotal: 12 },
    bracket: 3,
    variants: 1,
  });
  expect(buildDecksRequest({ commanders: ["Atraxa, Grand Unifier"], bracket: undefined })).toEqual({
    intent: "build",
    commanders: ["Atraxa, Grand Unifier"],
    pool: { kind: "any" },
    bracket: undefined,
    variants: 1,
  });
});

it("passes wishes to the builder as budget, themes, keep, no-gos and exclusion", () => {
  expect(
    buildDecksRequest({
      commanders: ["Atraxa, Grand Unifier"],
      bracket: 2,
      wishes: {
        maxPerCard: 5,
        themes: ["tokens"],
        avoid: ["stax"],
        keep: ["Sol Ring"],
        exclude: ["Wrath of God"],
        noGos: ["two-card-combos"],
      },
    }),
  ).toEqual({
    intent: "build",
    commanders: ["Atraxa, Grand Unifier"],
    pool: { kind: "any" },
    budget: { maxPerCard: 5 },
    themes: { preferred: ["tokens"], avoid: ["stax"] },
    keep: ["Sol Ring"],
    noGos: ["two-card-combos"],
    socialPolicy: { excludedCards: ["Wrath of God"] },
    bracket: 2,
    variants: 1,
  });
});

it("excludes an excluded wish card and keeps a kept wish card in a real build", async () => {
  const { build, document, save } = await buildSetup("build", undefined, { allPrintings: true });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const response = await build(ready.version.versionId, { kind: "none" }, undefined, {
    wishes: { keep: ["Sol Ring"], exclude: ["Arcane Signet"] },
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json<DeckKitBuildResult>();
  if (result.status !== "ok") throw new Error(response.body);
  const names = result.takes[0]?.cards.map((card) => card.name) ?? [];
  expect(names).toContain("Sol Ring");
  expect(names).not.toContain("Arcane Signet");
});

it("returns an unknown keep card as an error response instead of a server failure", async () => {
  const { build, document, save } = await buildSetup("build", undefined, { allPrintings: true });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const response = await build(ready.version.versionId, { kind: "none" }, undefined, {
    wishes: { keep: ["No Such Wish Card"] },
  });
  expect(response.statusCode, response.body).toBeGreaterThanOrEqual(400);
  expect(response.statusCode, response.body).toBeLessThan(500);
  expect(response.json().error).toContain("No Such Wish Card");
  const unknownNoGo = await build(ready.version.versionId, { kind: "none" }, undefined, {
    wishes: { noGos: ["not-a-no-go"] },
  });
  expect(unknownNoGo.statusCode, unknownNoGo.body).toBe(400);
  expect(unknownNoGo.json().error).toContain("unknown --no-go");
});

it("returns new cards that match resolved deck names and keeps default printings for bought cards", async () => {
  const { build, document, headers, ownedPrintingIds, newerPrintingIds, save } = await buildSetup("build", undefined, {
    allPrintings: true,
    newerUnowned: ["Arcane Signet"],
  });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const response = await build(ready.version.versionId, { kind: "binder", namespace: binderId }, headers, {
    newCardsBudget: 100,
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json<
    DeckKitBuildResult & {
      entries: { name: string; board: string; printing: { state: string; printingId?: string; finish?: unknown } }[];
    }
  >();
  if (result.status !== "ok") throw new Error(response.body);
  const take = result.takes[0]!;
  expect(take.newCards?.cards.some(({ name }) => name === "Arcane Signet")).toBe(true);
  const entries = new Map(result.entries.map((deckEntry) => [deckEntry.name, deckEntry]));
  for (const card of take.newCards?.cards ?? []) expect(entries.has(card.name), card.name).toBe(true);
  expect(entries.get("Arcane Signet")?.printing).toEqual({
    state: "printing",
    printingId: newerPrintingIds.get("Arcane Signet"),
    finish: { state: "any" },
  });
  expect(entries.get("Sol Ring")?.printing).toEqual({
    state: "printing",
    printingId: ownedPrintingIds.get("Sol Ring"),
    finish: { state: "exact", value: "nonfoil" },
  });
});

it("uses the cheapest printing for a build with a total limit and the default printing without one", async () => {
  const { build, document, newerPrintingIds, ownedPrintingIds, save } = await buildSetup("build", undefined, {
    allPrintings: true,
    newerUnowned: ["Arcane Signet"],
    prices: {
      "Arcane Signet": [{ amount: "1.00" }, { printing: "newer", amount: "5.00" }],
    },
  });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  type PrintingEntry = {
    name: string;
    board: string;
    printing: { state: string; printingId?: string; finish?: unknown };
  };
  const buildResult = async (extra: Record<string, unknown> = {}) => {
    const response = await build(ready.version.versionId, { kind: "none" }, undefined, extra);
    expect(response.statusCode, response.body).toBe(200);
    const result = response.json<DeckKitBuildResult & { entries: PrintingEntry[] }>();
    if (result.status !== "ok") throw new Error(response.body);
    return result;
  };
  const limited = await buildResult({ wishes: { maxTotal: 200 } });
  expect(limited.takes[0]?.cards.some(({ name }) => name === "Arcane Signet")).toBe(true);
  expect(limited.entries.find((deckEntry) => deckEntry.name === "Arcane Signet")?.printing).toEqual({
    state: "printing",
    printingId: ownedPrintingIds.get("Arcane Signet"),
    finish: { state: "any" },
  });
  const unlimited = await buildResult();
  expect(unlimited.entries.find((deckEntry) => deckEntry.name === "Arcane Signet")?.printing).toEqual({
    state: "printing",
    printingId: newerPrintingIds.get("Arcane Signet"),
    finish: { state: "any" },
  });
});

it("keeps an owned printing when a new cards budget is set", async () => {
  const { build, document, ownedPrintingIds, save } = await buildSetup("build", undefined, {
    allPrintings: true,
    newerUnowned: ["Sol Ring"],
    prices: {
      "Sol Ring": [{ amount: "10.00" }, { printing: "newer", amount: "0.50" }],
    },
  });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const response = await build(ready.version.versionId, { kind: "binder", namespace: binderId }, undefined, {
    newCardsBudget: 100,
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json<{
    entries: { name: string; board: string; printing: { state: string; printingId?: string; finish?: unknown } }[];
  }>();
  expect(result.entries.find((deckEntry) => deckEntry.name === "Sol Ring")?.printing).toEqual({
    state: "printing",
    printingId: ownedPrintingIds.get("Sol Ring"),
    finish: { state: "exact", value: "nonfoil" },
  });
});

it("builds one provisional deck off the API event loop and fills without cutting existing cards", async () => {
  const { build, document, save, path } = await buildSetup("build");
  const commander = entry("commander", "Atraxa, Grand Unifier", 1);
  const ready = await save(document, [commander]);
  const listeners = vi.spyOn(Worker.prototype, "once");
  const first = build(ready.version.versionId);
  let finished = false;
  const responsePending = first.then((response) => {
    finished = true;
    return response;
  });
  await vi.waitFor(() => expect(listeners.mock.calls.some(([event]) => event === "exit")).toBe(true), { interval: 5 });
  expect((await app.inject("/api/health")).statusCode).toBe(200);
  expect(finished).toBe(false);
  const response = await responsePending;
  expect(response.statusCode, response.body).toBe(422);
  expect(response.json().error).toContain("Unable to resolve:");
  expect(response.json().error).toContain("Arcane Signet");
  expect((await app.inject(path)).json().document.version.versionId).toBe(ready.version.versionId);
  const partial = await save(ready, [
    commander,
    entry("mainboard", "Plains", 2),
    entry("maybeboard", "Side fixture", 1),
  ]);
  const fill = await build(partial.version.versionId, { kind: "binder", namespace: binderId });
  expect(fill.statusCode, fill.body).toBe(200);
  const payload = fill.json<{
    entries: { entryId: string; name: string; board: string; printing: { state: string } }[];
    facts: { entryId: string; art: { state: string } }[];
  }>();
  expect(payload.entries.find((card) => card.board === "commander")?.name).toBe(commander.name);
  expect(payload.facts).toHaveLength(payload.entries.length);
  for (const card of payload.entries.filter((card) => card.board === "mainboard")) {
    expect(payload.facts.find((fact) => fact.entryId === card.entryId)?.art.state).toBe("known");
    // #1138: an owned-pool fill stores the owned printing and finish.
    expect(card.printing).toMatchObject({ state: "printing", finish: { state: "exact", value: "nonfoil" } });
  }
  const filled = fill.json<DeckKitBuildResult>();
  if (filled.status !== "ok") throw new Error(fill.body);
  expect(filled.takes).toHaveLength(1);
  // The fixture printings carry no flag data: that gap stays out of user-facing text (D127).
  expect(filled.takes[0]?.open.some((line) => line.includes("printing kind"))).toBe(false);
  for (const take of filled.takes) {
    expect(take.cards.find(({ name }) => name === "Plains")?.quantity).toBe(3);
    expect(take.cards.some(({ name }) => name === "Side fixture")).toBe(false);
    for (const card of take.cards) {
      expect(card.owned).toBe(card.quantity);
      expect(card.quantity).toBeLessThanOrEqual(owned.get(card.name) ?? 0);
    }
  }
});

it("saves the owned printing and finish from an owned pool and keeps the default pool open (#1138)", async () => {
  const { build, document, ownedPrintingIds, newerPrintingIds, save } = await buildSetup("build", undefined, {
    allPrintings: true,
    lots: {
      Plains: [
        { finish: "nonfoil", quantity: 2 },
        { finish: "foil", quantity: 1 },
      ],
      "Sol Ring": [{ finish: "foil", quantity: 2 }],
    },
    newerUnowned: ["Sol Ring"],
  });
  type PrintingEntry = {
    name: string;
    board: string;
    printing: { state: string; printingId?: string; finish?: { state: string; value?: string } };
  };
  const commander = entry("commander", "Atraxa, Grand Unifier", 1);
  const ready = await save(document, [commander, entry("mainboard", "Plains", 2), entry("mainboard", "Sol Ring", 1)]);
  const fill = await build(ready.version.versionId, { kind: "binder", namespace: binderId });
  expect(fill.statusCode, fill.body).toBe(200);
  const main = fill.json<{ entries: PrintingEntry[] }>().entries.filter((card) => card.board === "mainboard");
  // Owned both ways: the non-foil lot wins, on the exact owned printing.
  expect(main.find((card) => card.name === "Plains")?.printing).toEqual({
    state: "printing",
    printingId: ownedPrintingIds.get("Plains"),
    finish: { state: "exact", value: "nonfoil" },
  });
  // Owned only as foil: the foil lot wins over the newer unowned default printing.
  expect(main.find((card) => card.name === "Sol Ring")?.printing).toEqual({
    state: "printing",
    printingId: ownedPrintingIds.get("Sol Ring"),
    finish: { state: "exact", value: "foil" },
  });

  const plain = await build(ready.version.versionId, { kind: "none" });
  expect(plain.statusCode, plain.body).toBe(200);
  const plainMain = plain.json<{ entries: PrintingEntry[] }>().entries.filter((card) => card.board === "mainboard");
  expect(plainMain.length).toBeGreaterThan(0);
  // The default pool keeps #1009's default printing and open finish, never the owned copy.
  for (const card of plainMain) {
    expect(card.printing).toMatchObject({ state: "printing", finish: { state: "any" } });
  }
  expect(plainMain.find((card) => card.name === "Sol Ring")?.printing.printingId).toBe(
    newerPrintingIds.get("Sol Ring"),
  );
});

it("builds from a catalog that predates the printing flags instead of failing with a 503 (#1187)", async () => {
  const { build, document, save } = await buildSetup("build", undefined, {
    allPrintings: true,
    legacyPrintingFlags: true,
  });
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1), entry("mainboard", "Plains", 2)]);
  const fill = await build(ready.version.versionId);
  expect(fill.statusCode, fill.body).toBe(200);
  const entries = fill.json<{ entries: { board: string; printing: { state: string } }[] }>().entries;
  expect(entries.filter((card) => card.board === "mainboard").every((card) => card.printing.state === "printing")).toBe(
    true,
  );
});

it("names the cause and logs it when a build fails (#1187)", async () => {
  const { build, document, save } = await buildSetup("build");
  const ready = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  await writeFile(join(directory, "cards.json"), "{ not json");
  const logged = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const response = await build(ready.version.versionId);
  expect(response.statusCode).toBe(503);
  expect(response.json().error).toMatch(/^The deck could not be generated: .+/);
  expect(logged).toHaveBeenCalledWith("Deck build failed", expect.objectContaining({ stack: expect.any(String) }));
});

it("terminates the worker on disconnect and supersedes a running build", async () => {
  const { build, document, headers, path, save } = await buildSetup("build");
  const { version } = await save(document, [entry("commander", "Atraxa, Grand Unifier", 1)]);
  const terminate = vi.spyOn(Worker.prototype, "terminate");
  const listeners = vi.spyOn(Worker.prototype, "once");
  const origin = await app.listen({ port: 0, host: "127.0.0.1" });
  const controller = new AbortController();
  const aborted = fetch(`${origin}${path}/build`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ versionId: version.versionId, pool: { kind: "none" } }),
    signal: controller.signal,
  }).catch((error: Error) => error.name);
  await vi.waitFor(() => expect(listeners.mock.calls.some(([event]) => event === "exit")).toBe(true), { interval: 5 });
  controller.abort();
  expect(await aborted).toBe("AbortError");
  await vi.waitFor(() => expect(terminate).toHaveBeenCalledTimes(1));
  listeners.mockClear();
  const first = build(version.versionId).then((response) => response);
  await vi.waitFor(() => expect(listeners.mock.calls.some(([event]) => event === "exit")).toBe(true), { interval: 5 });
  const replacement = await build(version.versionId, { kind: "all" });
  expect((await first).statusCode).toBe(409);
  expect(terminate).toHaveBeenCalledTimes(2);
  expect(replacement.statusCode, replacement.body).toBe(200);
  const result = replacement.json<DeckKitBuildResult>();
  if (result.status !== "ok") throw new Error(replacement.body);
  expect(result.takes[0]?.cards).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ name: "Plains", quantity: 3, owned: 3 }),
      expect.objectContaining({ name: "Sol Ring", quantity: 1, owned: 1 }),
    ]),
  );
  expect(result.takes.every((take) => take.cards.every((card) => card.quantity <= (owned.get(card.name) ?? 0)))).toBe(
    true,
  );
});

it("keeps the resolved card snapshot if the cache changes before worker startup", async () => {
  await setup("build");
  const input = {
    entries: [{ inputName: "Atraxa, Grand Unifier", quantity: 1, section: "commander" as const }],
    profileId: "commander",
    cardDataDir: directory,
  };
  const signal = new AbortController().signal;
  const counts = new Map([[buildOracleId(19), 3]]);
  const before = await buildForList(input, undefined, signal, () => counts);
  expect(before).toMatchObject({ status: "ok", takes: [{ cards: [{ name: "Plains", quantity: 3 }] }] });
  const changed = await buildForList(input, undefined, signal, () => {
    writeFileSync(join(directory, "cards.json"), "[]");
    return counts;
  });
  expect(changed).toEqual(before);
});
