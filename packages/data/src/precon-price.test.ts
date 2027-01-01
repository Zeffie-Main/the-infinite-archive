import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { migrateDatabase } from "./migrations.js";
import { loadPreconDirectory } from "./precon-directory.js";

const sourceId = "30000000-0000-4000-8000-000000000001";
const sha = "a".repeat(64);
const idA = "20000000-0000-4000-8000-00000000000a";
const idB = "20000000-0000-4000-8000-00000000000b";
const entry = (scryfallId: string, count: number) => ({
  name: "Card",
  setCode: "TST",
  number: "1",
  count,
  scryfallId,
});
const deck = (id: string, commanders: ReturnType<typeof entry>[]) => ({
  id,
  name: id,
  setCode: "TST",
  releaseDate: "2026-01-02",
  type: "Commander Deck",
  commanders,
  mainBoard: [entry(idB, 2)],
});

let root: string;
let catalog: DatabaseConnection;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "archive-precon-price-"));
  catalog = openDatabase(":memory:");
  migrateDatabase(catalog);
  catalog.sqlite.exec(`
    INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
    VALUES ('${sourceId}', 'scryfall', 'all_cards', NULL, 'unknown', 'not-provided',
      '2026-01-02T12:00:00-05:00', '${sha}', 'fixture-v1', 'active');
    INSERT INTO printings (printing_id, oracle_id_state, oracle_id_reason, name, set_code, set_name, collector_number, language,
      released_at_state, released_at_reason, games_json, schema_version, source_snapshot_id)
    VALUES ('${idA}', 'unknown', 'not-provided', 'A', 'tst', 'Test', '1', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}'),
      ('${idB}', 'unknown', 'not-provided', 'B', 'tst', 'Test', '2', 'en', 'unknown', 'not-provided', '["paper"]', 1, '${sourceId}');
  `);
});
afterEach(() => {
  catalog.close();
  rmSync(root, { recursive: true, force: true });
});

function price(printingId: string, finish: string, amount: string) {
  catalog.sqlite
    .prepare("INSERT OR IGNORE INTO printing_finishes (printing_id, finish) VALUES (?, ?)")
    .run(printingId, finish);
  catalog.sqlite
    .prepare(`INSERT INTO price_observations (printing_id, finish, condition, currency, amount_text, amount_state,
      amount_reason, provider, basis, provider_item_id, purchase_uri, availability_state, available,
      availability_reason, observed_at, source_snapshot_id)
      VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'unknown', NULL,
      'not-provided', '2026-01-02T12:00:00.000Z', ?)`)
    .run(printingId, finish, amount, sourceId);
}

it("keeps a firm market price on detail only, never on the list (lowest finish, no partial totals)", () => {
  price(idA, "nonfoil", "10.10");
  price(idA, "foil", "25.00");
  price(idB, "nonfoil", "1.15");
  const file = join(root, "precons.json");
  writeFileSync(
    file,
    JSON.stringify({
      source: {
        name: "MTGJSON",
        url: "https://mtgjson.com/api/v5/DeckList.json",
        version: "fixture",
        date: "2026-01-02",
        licence: "MIT",
        attribution: "fixture",
        sha256: sha,
        dedupeRule: "fixture",
      },
      precons: [
        deck("gap_TST", [entry("20000000-0000-4000-8000-0000000000ff", 1)]),
        deck("priced_TST", [entry(idA, 1)]),
      ],
    }),
  );
  const directory = loadPreconDirectory(file);
  const list = directory.list(catalog);
  expect(list.every((item) => !("marketPriceUsd" in item) && !("cardCount" in item))).toBe(true);
  expect(directory.detail(catalog, "priced_TST")?.marketPriceUsd).toBe(12.4);
  expect(directory.detail(catalog, "gap_TST")?.marketPriceUsd).toBeUndefined();
  catalog.sqlite.exec("DELETE FROM price_observations");
  expect(directory.detail(catalog, "priced_TST")?.marketPriceUsd).toBeUndefined();
});
