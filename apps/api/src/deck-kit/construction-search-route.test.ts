import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import { installNamedCollectionRetirementSchema } from "../../../../packages/data/src/named-collection-schema.js";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "../app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const snapshot = "30000000-0000-4000-8000-000000000001";
const ts = "2026-11-04T12:00:00.000Z";
const binderOne = "10000000-0000-4000-8000-0000000000a1";
const binderTwo = "10000000-0000-4000-8000-0000000000b1";
// price: null means no pinned observation. owned: [binder one copies, binder two copies].
const cards = [
  { name: "Elf Cheap Owned", price: "1.00", owned: [2, 0] },
  { name: "Elf Cheap Spare", price: "2.00", owned: [0, 0] },
  { name: "Elf Dear Owned", price: "9.00", owned: [0, 3] },
  { name: "Elf Unpriced Owned", price: null, owned: [1, 0] },
  { name: "Elf Unpriced Spare", price: null, owned: [0, 0] },
  { name: "Elf Dear Spare", price: "8.00", owned: [0, 0] },
].map((card, index) => ({
  ...card,
  oracle: `40000000-0000-4000-8000-00000000000${index}`,
  printing: `50000000-0000-4000-8000-00000000000${index}`,
}));

function seed(databasePath: string) {
  const db = openDatabase(databasePath);
  try {
    migrateDatabase(db);
    db.sqlite.pragma("foreign_keys=ON");
    db.sqlite.pragma("recursive_triggers=ON");
    db.sqlite
      .transaction(() => {
        db.sqlite.exec(`
          CREATE TABLE catalog_reference_control(id INTEGER PRIMARY KEY, reference_epoch INTEGER NOT NULL, gate_state TEXT NOT NULL);
          INSERT INTO catalog_reference_control VALUES (1, 0, 'healthy');
        `);
        installNamedCollectionRetirementSchema(db.sqlite);
      })
      .immediate();
    db.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
      VALUES ('${snapshot}', 'scryfall', 'all_cards', '${ts}', 'known', NULL, '${ts}', '${"a".repeat(64)}', 'fixture-v1', 'active');
      INSERT INTO collection_sources VALUES ('src-one', 'import', '${ts}', '${ts}'), ('src-two', 'import', '${ts}', '${ts}');
      INSERT INTO import_batches (id, source_namespace, content_sha256, adapter_version, status, created_at, applied_at)
      VALUES ('batch-1', 'src-one', '${"c".repeat(64)}', 'fixture-v1', 'applied', '${ts}', '${ts}'),
             ('batch-2', 'src-two', '${"d".repeat(64)}', 'fixture-v1', 'applied', '${ts}', '${ts}');
      INSERT INTO import_rows (batch_id, row_ordinal, raw_values_json, resolution_state, resolution_json)
      VALUES ${cards.map((_, i) => `('batch-1', ${i + 1}, '{}', 'matched', '{}'), ('batch-2', ${i + 1}, '{}', 'matched', '{}')`).join(",")};
      INSERT INTO collection_snapshots VALUES
        ('head-1', 'src-one', NULL, 'batch-1', 'import-replace', '${ts}'),
        ('head-2', 'src-two', NULL, 'batch-2', 'import-replace', '${ts}');
      INSERT INTO collection_source_heads VALUES ('src-one', 'head-1'), ('src-two', 'head-2');
      INSERT INTO named_collections (id, source_namespace, display_name, name_key, created_at, updated_at)
      VALUES ('${binderOne}', 'src-one', 'Binder One', 'binder one', '${ts}', '${ts}'),
             ('${binderTwo}', 'src-two', 'Binder Two', 'binder two', '${ts}', '${ts}');
    `);
    cards.forEach((card, index) => {
      db.sqlite.exec(`
        INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
        VALUES ('${card.oracle}', '${card.name}', 'normal', '[]', 1, '${snapshot}');
        INSERT INTO card_faces (oracle_id, face_index, name, facts_json)
        VALUES ('${card.oracle}', 0, '${card.name}', '{"typeLine":{"state":"known","value":"Creature — Elf"},"manaCost":{"state":"known","value":"{G}"}}');
        INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
        VALUES ('${card.oracle}', 'primary', -1, '${card.name}', '${card.name.toLowerCase()}', '${snapshot}');
        INSERT INTO printings (printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
          collector_number, language, released_at, released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
        VALUES ('${card.printing}', '${card.oracle}', 'known', NULL, '${card.name}', 'tst', 'Test Set', '${index + 1}',
          'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}');
        INSERT INTO printing_name_aliases (printing_id, name, normalized_name, language, source_snapshot_id)
        VALUES ('${card.printing}', '${card.name}', '${card.name.toLowerCase()}', 'en', '${snapshot}');
        INSERT INTO printing_finishes (printing_id, finish) VALUES ('${card.printing}', 'nonfoil');
      `);
      if (card.price)
        db.sqlite.exec(`
          INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state,
            amount_reason, provider, basis, provider_item_id, purchase_uri, availability_state, available,
            availability_reason, observed_at, source_snapshot_id)
          VALUES ('${card.printing}', 'nonfoil', NULL, 'USD', '${card.price}', 'known', NULL, 'scryfall',
            'daily-estimate', NULL, NULL, 'unknown', NULL, 'not-provided', '${ts}', '${snapshot}');
        `);
      card.owned.forEach((quantity, binder) => {
        if (!quantity) return;
        const lot = randomUUID();
        db.sqlite.exec(`
          INSERT INTO inventory_lots (id, oracle_id, printing_id, finish, condition, language, quantity, source_kind,
            source_namespace, import_batch_id, import_row_ordinal, purchase_price_amount, purchase_price_currency,
            acquired_at, created_at)
          VALUES ('${lot}', '${card.oracle}', '${card.printing}', 'nonfoil', 'near_mint', 'en', ${quantity}, 'import',
            'src-${binder ? "two" : "one"}', 'batch-${binder + 1}', ${index + 1}, NULL, NULL, NULL, '${ts}');
          INSERT INTO collection_snapshot_lots VALUES ('head-${binder + 1}', '${lot}');
        `);
      });
    });
  } finally {
    db.close();
  }
}

async function setup() {
  directory = await mkdtemp(join(tmpdir(), "mtg-construction-search-"));
  const databasePath = join(directory, "catalog.sqlite");
  seed(databasePath);
  app = await buildApp({ catalogDatabasePath: databasePath, serveWeb: false, imageCacheDirectory: false });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const created = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Search" } });
  expect(created.statusCode, created.body).toBe(201);
  const deckId = created.json().document.deckId as string;
  const versionId = created.json().document.version.versionId as string;
  const search = async (params: string) => app.inject(`/api/decks/${deckId}/construction-search?q=elf&${params}`);
  return { deckId, versionId, headers, search };
}

const names = (response: { json: () => { matches: { canonicalName: string }[] } }) =>
  response.json().matches.map((match) => match.canonicalName);

it("orders owned first, then within, over and unknown price, and never calls an unknown price within budget", async () => {
  const { search } = await setup();
  const response = await search("sort=owned-budget&budget=5");
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(names(response)).toEqual([
    "Elf Cheap Owned",
    "Elf Dear Owned",
    "Elf Unpriced Owned",
    "Elf Cheap Spare",
    "Elf Dear Spare",
    "Elf Unpriced Spare",
  ]);
  const rows = Object.fromEntries(
    response.json().matches.map((match: { canonicalName: string }) => [match.canonicalName, match]),
  );
  expect(rows["Elf Cheap Owned"]).toMatchObject({
    ownedInPool: 2,
    price: { state: "known", amount: "1.00" },
    budgetStatus: "within",
    matchedBecause: ['name contains "elf"', "owned 2 in every binder", "within $5 budget"],
  });
  expect(rows["Elf Dear Owned"]).toMatchObject({ ownedInPool: 3, budgetStatus: "over" });
  expect(rows["Elf Unpriced Owned"]).toMatchObject({ price: { state: "unknown" }, budgetStatus: "unknown" });
  expect(rows["Elf Unpriced Spare"].matchedBecause).toContain("price unknown");
});

it("puts unknown prices last within each ownership group when there is no budget", async () => {
  const { search } = await setup();
  const response = await search("sort=owned-budget");
  expect(names(response)).toEqual([
    "Elf Cheap Owned",
    "Elf Dear Owned",
    "Elf Unpriced Owned",
    "Elf Cheap Spare",
    "Elf Dear Spare",
    "Elf Unpriced Spare",
  ]);
  expect(response.json().matches[0].budgetStatus).toBe("none");
});

it("counts the chosen pool and reports unknown for no ownership", async () => {
  const { search } = await setup();
  const one = (await search(`sort=owned-budget&pool=${binderOne}`)).json().matches;
  expect(one.map((match: { canonicalName: string }) => match.canonicalName).slice(0, 2)).toEqual([
    "Elf Cheap Owned",
    "Elf Unpriced Owned",
  ]);
  expect(one.find((match: { canonicalName: string }) => match.canonicalName === "Elf Cheap Owned")).toMatchObject({
    ownedInPool: 2,
    matchedBecause: expect.arrayContaining(["owned 2 in Binder One"]),
  });
  expect(one.find((match: { canonicalName: string }) => match.canonicalName === "Elf Dear Owned").ownedInPool).toBe(0);
  const two = (await search(`pool=${binderTwo}`)).json().matches;
  expect(two.find((match: { canonicalName: string }) => match.canonicalName === "Elf Dear Owned")).toMatchObject({
    ownedInPool: 3,
    matchedBecause: expect.arrayContaining(["owned 3 in Binder Two"]),
  });
  const none = (await search("pool=none")).json().matches;
  expect(none.every((match: { ownedInPool: number | null }) => match.ownedInPool === null)).toBe(true);
});

it("rejects bad input and unknown decks or binders", async () => {
  const { deckId, search } = await setup();
  expect((await search("sort=cheapest")).statusCode).toBe(400);
  expect((await search("budget=abc")).statusCode).toBe(400);
  expect((await search("budget=-1")).statusCode).toBe(400);
  expect((await search("pool=not-a-binder")).statusCode).toBe(400);
  expect((await search(`pool=${randomUUID()}`)).statusCode).toBe(404);
  expect((await app.inject(`/api/decks/${deckId}/construction-search?q=e`)).statusCode).toBe(400);
  expect((await app.inject(`/api/decks/${randomUUID()}/construction-search?q=elf`)).statusCode).toBe(404);
  const remote = await app.inject({
    url: `/api/decks/${deckId}/construction-search?q=elf`,
    headers: { origin: "https://example.com" },
  });
  expect(remote.statusCode).toBe(403);
});

it("resolves facts for a Build draft entry that is not in the saved version", async () => {
  const { deckId, versionId, headers } = await setup();
  const entryId = randomUUID();
  const entry = {
    entryId,
    board: "mainboard",
    quantity: 1,
    name: "Elf Cheap Spare",
    identity: { state: "known", oracleId: cards[1]!.oracle },
    printing: { state: "printing", printingId: cards[1]!.printing, finish: { state: "exact", value: "nonfoil" } },
  };
  const url = `/api/decks/${deckId}/versions/${versionId}/facts`;
  const response = await app.inject({ method: "POST", url, headers, payload: { entries: [entry] } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({
    versionId,
    facts: [
      {
        entryId,
        type: { state: "known", value: "Creature — Elf" },
        manaCost: { state: "known", value: "{G}" },
      },
    ],
  });
  expect((await app.inject({ method: "POST", url, headers, payload: { entries: [] } })).statusCode).toBe(400);
  expect(
    (
      await app.inject({
        method: "POST",
        url: `/api/decks/${deckId}/versions/${randomUUID()}/facts`,
        headers,
        payload: { entries: [entry] },
      })
    ).statusCode,
  ).toBe(404);
});
