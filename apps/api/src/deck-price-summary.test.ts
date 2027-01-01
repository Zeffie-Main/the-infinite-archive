import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { migrateDatabase, openDatabase, type DatabaseConnection } from "@mtg-tool/data";
import { createCatalogReadView } from "../../../packages/data/src/catalog-read-view.js";
import { currentComponentPriceExpiry, deckPriceSummary } from "./routes/decks.js";
import { decimalAmount, decimalUnits, deckPriceFacts } from "./routes/decks.js";

const unusedCatalog = {} as DatabaseConnection;

it("reports an empty deck's price as unavailable, never a complete $0", () => {
  const empty = { version: { entries: [] } } as unknown as Parameters<typeof deckPriceSummary>[0];
  expect(deckPriceSummary(empty, unusedCatalog, "2026-10-25T00:00:00.000Z")).toEqual({
    state: "unavailable",
    currency: "USD",
    pricedQuantity: 0,
    totalQuantity: 0,
  });
  expect(deckPriceSummary(undefined, unusedCatalog, "2026-10-25T00:00:00.000Z").state).toBe("unavailable");
});

it("lists exactly the unpriced entries behind the partial count with their locked printing", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-price-summary-"));
  const databasePath = join(directory, "catalog.sqlite");
  const catalog = openDatabase(databasePath);
  try {
    migrateDatabase(catalog);
    const snapshot = "30000000-0000-4000-8000-000000000001";
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '${snapshot}', 'scryfall', 'all_cards', '2026-09-12T12:00:00.000Z', 'known',
        NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'api-fixture-v1', 'active'
      );
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES
        ('10000000-0000-4000-8000-000000000001', 'Priced Card', 'normal', '[]', 1, '${snapshot}'),
        ('10000000-0000-4000-8000-000000000002', 'Unpriced Card', 'normal', '[]', 1, '${snapshot}');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES
        ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'known', NULL,
         'Priced Card', 'tst', 'Test Set', '001', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}'),
        ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002', 'known', NULL,
         'Unpriced Card', 'tst', 'Test Set', '002', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}');
      INSERT INTO printing_finishes (printing_id, finish) VALUES
        ('20000000-0000-4000-8000-000000000001', 'nonfoil'),
        ('20000000-0000-4000-8000-000000000002', 'nonfoil');
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state,
        amount_reason, provider, basis, provider_item_id, purchase_uri,
        availability_state, available, availability_reason, observed_at, source_snapshot_id
      ) VALUES (
        '20000000-0000-4000-8000-000000000001', 'nonfoil', NULL, 'USD', '4.25',
        'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'unknown', NULL, 'not-provided',
        '2026-09-12T12:00:00.000Z', '${snapshot}'
      );
    `);
    const printed = (printingId: string) => ({
      state: "printing" as const,
      printingId,
      finish: { state: "exact" as const, value: "nonfoil" as const },
    });
    const document = {
      version: {
        entries: [
          {
            entryId: "10000000-0000-4000-8000-000000000010",
            board: "mainboard",
            quantity: 2,
            name: "Priced Card",
            identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
            printing: printed("20000000-0000-4000-8000-000000000001"),
          },
          {
            entryId: "10000000-0000-4000-8000-000000000011",
            board: "mainboard",
            quantity: 3,
            name: "Unpriced Card",
            identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000002" },
            printing: printed("20000000-0000-4000-8000-000000000002"),
          },
          {
            entryId: "10000000-0000-4000-8000-000000000012",
            board: "mainboard",
            quantity: 1,
            name: "Unlocked Unpriced",
            identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000002" },
            printing: { state: "unlocked" },
          },
        ],
      },
    } as unknown as Parameters<typeof deckPriceSummary>[0];
    const summary = deckPriceSummary(document, catalog, "2026-09-16T12:00:00.000Z");
    expect(summary).toEqual({
      state: "partial",
      amount: "8.5",
      currency: "USD",
      pricedQuantity: 2,
      totalQuantity: 6,
      unpriced: [
        {
          entryId: "10000000-0000-4000-8000-000000000011",
          name: "Unpriced Card",
          quantity: 3,
          setCode: "tst",
          collectorNumber: "002",
        },
        { entryId: "10000000-0000-4000-8000-000000000012", name: "Unlocked Unpriced", quantity: 1 },
      ],
    });
    if (summary.state === "partial")
      expect(summary.unpriced.reduce((sum, card) => sum + card.quantity, 0)).toBe(
        summary.totalQuantity - summary.pricedQuantity,
      );
  } finally {
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("lists per-entry prices from the same loop as the summary, adding up to its amount", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-price-entries-"));
  const databasePath = join(directory, "catalog.sqlite");
  const catalog = openDatabase(databasePath);
  try {
    migrateDatabase(catalog);
    const snapshot = "30000000-0000-4000-8000-000000000001";
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES (
        '${snapshot}', 'scryfall', 'all_cards', '2026-09-12T12:00:00.000Z', 'known',
        NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'api-fixture-v1', 'active'
      );
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES
        ('10000000-0000-4000-8000-000000000001', 'Priced Card', 'normal', '[]', 1, '${snapshot}'),
        ('10000000-0000-4000-8000-000000000002', 'Priced Two', 'normal', '[]', 1, '${snapshot}'),
        ('10000000-0000-4000-8000-000000000003', 'Unpriced Card', 'normal', '[]', 1, '${snapshot}');
      INSERT INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES
        ('20000000-0000-4000-8000-000000000001', '10000000-0000-4000-8000-000000000001', 'known', NULL,
         'Priced Card', 'tst', 'Test Set', '001', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}'),
        ('20000000-0000-4000-8000-000000000002', '10000000-0000-4000-8000-000000000002', 'known', NULL,
         'Priced Two', 'tst', 'Test Set', '002', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}'),
        ('20000000-0000-4000-8000-000000000003', '10000000-0000-4000-8000-000000000003', 'known', NULL,
         'Unpriced Card', 'tst', 'Test Set', '003', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}');
      INSERT INTO printing_finishes (printing_id, finish) VALUES
        ('20000000-0000-4000-8000-000000000001', 'nonfoil'),
        ('20000000-0000-4000-8000-000000000002', 'nonfoil'),
        ('20000000-0000-4000-8000-000000000003', 'nonfoil');
      INSERT INTO price_observations (
        printing_id, finish, condition, currency, amount_text, amount_state,
        amount_reason, provider, basis, provider_item_id, purchase_uri,
        availability_state, available, availability_reason, observed_at, source_snapshot_id
      ) VALUES
        ('20000000-0000-4000-8000-000000000001', 'nonfoil', NULL, 'USD', '4.25',
         'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'unknown', NULL, 'not-provided',
         '2026-09-12T12:00:00.000Z', '${snapshot}'),
        ('20000000-0000-4000-8000-000000000002', 'nonfoil', NULL, 'USD', '1.50',
         'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL, 'unknown', NULL, 'not-provided',
         '2026-09-12T12:00:00.000Z', '${snapshot}');
    `);
    const printed = (printingId: string) => ({
      state: "printing" as const,
      printingId,
      finish: { state: "exact" as const, value: "nonfoil" as const },
    });
    const priced = {
      entryId: "10000000-0000-4000-8000-000000000010",
      board: "mainboard",
      quantity: 2,
      name: "Priced Card",
      identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000001" },
      printing: printed("20000000-0000-4000-8000-000000000001"),
    };
    const pricedTwo = {
      entryId: "10000000-0000-4000-8000-000000000011",
      board: "mainboard",
      quantity: 1,
      name: "Priced Two",
      identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000002" },
      printing: printed("20000000-0000-4000-8000-000000000002"),
    };
    const unpriced = {
      entryId: "10000000-0000-4000-8000-000000000012",
      board: "mainboard",
      quantity: 3,
      name: "Unpriced Card",
      identity: { state: "known", oracleId: "10000000-0000-4000-8000-000000000003" },
      printing: printed("20000000-0000-4000-8000-000000000003"),
    };
    const sideboard = {
      ...priced,
      entryId: "10000000-0000-4000-8000-000000000013",
      board: "sideboard" as const,
    };
    const documentWith = (entries: unknown[]) =>
      ({ version: { entries } }) as unknown as Parameters<typeof deckPriceFacts>[0];
    const sumPrices = (
      entryPrices: Array<{ entryId: string; amount: string | null }>,
      entries: Array<{ entryId: string; quantity: number }>,
    ) => {
      let units = 0n;
      for (const entry of entries) {
        const price = entryPrices.find((candidate) => candidate.entryId === entry.entryId);
        if (price?.amount != null) units += decimalUnits(price.amount) * BigInt(entry.quantity);
      }
      return decimalAmount(units);
    };
    const complete = deckPriceFacts(documentWith([priced, pricedTwo, sideboard]), catalog, "2026-09-16T12:00:00.000Z");
    expect(complete.priceSummary).toEqual({
      state: "complete",
      amount: "10",
      currency: "USD",
      pricedQuantity: 3,
      totalQuantity: 3,
    });
    expect(complete.entryPrices).toEqual([
      { entryId: priced.entryId, amount: "4.25" },
      { entryId: pricedTwo.entryId, amount: "1.50" },
    ]);
    expect(sumPrices(complete.entryPrices, [priced, pricedTwo])).toBe(complete.priceSummary.amount);

    const partial = deckPriceFacts(documentWith([priced, unpriced, sideboard]), catalog, "2026-09-16T12:00:00.000Z");
    expect(partial.priceSummary).toMatchObject({
      state: "partial",
      amount: "8.5",
      pricedQuantity: 2,
      totalQuantity: 5,
    });
    expect(partial.entryPrices).toEqual([
      { entryId: priced.entryId, amount: "4.25" },
      { entryId: unpriced.entryId, amount: null },
    ]);
    expect(sumPrices(partial.entryPrices, [priced, unpriced])).toBe(partial.priceSummary.amount);
    expect(partial.entryPrices.find((entry) => entry.entryId === sideboard.entryId)).toBeUndefined();

    const unavailable = deckPriceFacts(documentWith([unpriced]), catalog, "2026-09-16T12:00:00.000Z");
    expect(unavailable.priceSummary.state).toBe("unavailable");
    expect(unavailable.entryPrices).toEqual([{ entryId: unpriced.entryId, amount: null }]);
  } finally {
    catalog.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it("finds the earliest fresh price on the current component exactly as the two-component union view does", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-price-expiry-"));
  const snapshot = "30000000-0000-4000-8000-000000000001";
  const observation = (printing: string, observedAt: string) => `
    INSERT INTO price_observations (
      printing_id, finish, condition, currency, amount_text, amount_state,
      amount_reason, provider, basis, provider_item_id, purchase_uri,
      availability_state, available, availability_reason, observed_at, source_snapshot_id
    ) VALUES ('${printing}', 'nonfoil', NULL, 'USD', '1.00', 'known', NULL, 'scryfall', 'daily-estimate',
      NULL, NULL, 'unknown', NULL, 'not-provided', '${observedAt}', '${snapshot}');`;
  const component = (name: string, rows: Array<[string, string]>) => {
    const database = openDatabase(join(directory, name));
    migrateDatabase(database);
    database.sqlite.exec(`
      INSERT INTO source_snapshots (
        id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status
      ) VALUES ('${snapshot}', 'scryfall', 'all_cards', '2026-09-12T12:00:00.000Z', 'known',
        NULL, '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'api-fixture-v1', 'active');
      INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
      VALUES ('10000000-0000-4000-8000-000000000001', 'Card', 'normal', '[]', 1, '${snapshot}');
      ${rows
        .map(
          ([printing]) => `INSERT OR IGNORE INTO printings (
        printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code,
        set_name, collector_number, language, released_at, released_at_state, released_at_reason,
        games_json, schema_version, source_snapshot_id
      ) VALUES ('${printing}', '10000000-0000-4000-8000-000000000001', 'known', NULL, 'Card', 'tst', 'Test Set',
        '001', 'en', '2026-01-01', 'known', NULL, '["paper"]', 1, '${snapshot}');
      INSERT OR IGNORE INTO printing_finishes (printing_id, finish) VALUES ('${printing}', 'nonfoil');`,
        )
        .join("")}
      ${rows.map(([printing, observedAt]) => observation(printing, observedAt)).join("")}
    `);
    database.close();
    return { generationId: name, path: join(directory, name) };
  };
  const printing = (n: number) => `20000000-0000-4000-8000-00000000000${n}`;
  // The older component's rows for printings the current one also holds are shadowed, and its
  // later-only printing never lowers the minimum, so both reads agree.
  const current = component("current.sqlite", [
    [printing(1), "2026-12-14T08:00:00.000Z"],
    [printing(2), "2026-12-14T06:00:00.000Z"],
    [printing(3), "2026-12-01T00:00:00.000Z"],
  ]);
  const older = component("older.sqlite", [
    [printing(1), "2026-12-14T01:00:00.000Z"],
    [printing(4), "2026-12-14T12:00:00.000Z"],
  ]);
  const user = openDatabase(join(directory, "user.sqlite"));
  migrateDatabase(user);
  user.close();
  const connection = openDatabase(join(directory, "user.sqlite"), { readonly: true });
  try {
    const catalog = createCatalogReadView(connection.sqlite, [current, older], snapshot);
    const cutoff = "2026-12-13T00:00:00.000Z";
    const union = (
      catalog.sqlite
        .prepare(
          `SELECT min(o.observed_at) AS observed_at FROM price_observations o
           LEFT JOIN source_snapshots s ON s.id = o.source_snapshot_id
           WHERE o.amount_state = 'known' AND o.observed_at > ? AND (o.source_snapshot_id IS NULL OR s.status = 'active')`,
        )
        .get(cutoff) as { observed_at: string | null }
    ).observed_at;
    expect(union).toBe("2026-12-14T06:00:00.000Z");
    expect(currentComponentPriceExpiry(catalog, cutoff)).toBe(union);
    expect(currentComponentPriceExpiry(catalog, "2026-12-15T00:00:00.000Z")).toBeNull();
  } finally {
    connection.close();
    await rm(directory, { recursive: true, force: true });
  }
});
