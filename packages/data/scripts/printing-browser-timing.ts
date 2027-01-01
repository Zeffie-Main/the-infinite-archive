import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { openDatabase, type DatabaseConnection } from "../src/database.js";
import { migrateDatabase } from "../src/migrations.js";
import { getSetPrintingBrowserPage, listCatalogSets, searchCatalogSets } from "../src/printing-browser.js";

const now = "2026-09-13T00:00:00.000Z";
const bigSetCode = "big";
const setCount = 760;
const repeatCount = 5;

interface StatementSample {
  label: string;
  sql: string;
  args: unknown[];
  milliseconds: number;
}

const directory = await mkdtemp(join(tmpdir(), "mtg-tool-printing-browser-timing-"));
const connection = openDatabase(join(directory, "catalog.sqlite"));
try {
  migrateDatabase(connection);
  seedCatalog(connection);
  const instrumented = instrumentStatements(connection);
  const plans = new Map<string, string[]>();
  const summary = describeCatalog(connection);

  console.log(
    `Synthetic catalog: ${summary.sets} sets, ${summary.printings} printings ` +
      `(${summary.siblings} non-English siblings), ${summary.finishes} finishes, ${summary.observations} observations.`,
  );
  console.log(
    `Stored set codes differing from lower(set_code): ${summary.uppercaseSetCodes}. ` +
      "Compare on the raw indexed column with a normalized parameter.",
  );

  const operations: Array<{ name: string; run: () => unknown }> = [
    { name: "listCatalogSets limit=60", run: () => listCatalogSets(connection, { limit: 60 }) },
    { name: "listCatalogSets limit=1", run: () => listCatalogSets(connection, { limit: 1 }) },
    {
      name: "listCatalogSets filter+sort=count",
      run: () => listCatalogSets(connection, { query: "synthetic set 1", sort: "count", limit: 60 }),
    },
    { name: "searchCatalogSets q=synthetic 1", run: () => searchCatalogSets(connection, "synthetic 1", { limit: 12 }) },
    {
      name: `getSetPrintingBrowserPage ${bigSetCode} limit=1`,
      run: () => getSetPrintingBrowserPage(connection, bigSetCode, { limit: 1, now }),
    },
    {
      name: `getSetPrintingBrowserPage ${bigSetCode} limit=60`,
      run: () => getSetPrintingBrowserPage(connection, bigSetCode, { limit: 60, now }),
    },
    {
      name: "getSetPrintingBrowserPage s040 limit=60",
      run: () => getSetPrintingBrowserPage(connection, "s040", { limit: 60, now }),
    },
    {
      name: `getSetPrintingBrowserPage ${bigSetCode} offset out of range`,
      run: () => getSetPrintingBrowserPage(connection, bigSetCode, { limit: 60, offset: 1_000_000, now }),
    },
    { name: "getSetPrintingBrowserPage missing", run: () => getSetPrintingBrowserPage(connection, "missing", { now }) },
  ];

  for (const operation of operations) {
    for (let index = 0; index < 2; index++) operation.run();
    const timings: number[] = [];
    const perStatement = new Map<string, { milliseconds: number; calls: number; samples: StatementSample[] }>();
    let bytes = 0;
    for (let index = 0; index < repeatCount; index++) {
      const startedAt = performance.now();
      const recordCount = instrumented.records.length;
      const result = operation.run();
      timings.push(performance.now() - startedAt);
      bytes = JSON.stringify(result).length;
      for (const sample of instrumented.records.slice(recordCount)) {
        const entry = perStatement.get(sample.label) ?? { milliseconds: 0, calls: 0, samples: [] };
        entry.milliseconds += sample.milliseconds;
        entry.calls += 1;
        entry.samples.push(sample);
        perStatement.set(sample.label, entry);
      }
    }
    timings.sort((left, right) => left - right);
    console.log(
      `\n${operation.name}: ${formatMilliseconds(timings[Math.floor(timings.length / 2)]!)} median, ${bytes} bytes`,
    );
    const orderedStatements = [...perStatement.entries()].sort(
      (left, right) => right[1].milliseconds - left[1].milliseconds,
    );
    for (const [label, entry] of orderedStatements) {
      console.log(
        `  ${label}: ${formatMilliseconds(entry.milliseconds / repeatCount)} per operation ` +
          `(${entry.calls / repeatCount} call)`,
      );
      if (!plans.has(label)) {
        const representative = entry.samples.at(-1)!;
        plans.set(label, explain(connection, representative.sql, representative.args));
      }
    }
  }

  console.log("\nEXPLAIN QUERY PLAN");
  for (const [label, details] of plans) {
    console.log(`  ${label}`);
    for (const detail of details) console.log(`    ${detail}`);
  }
} finally {
  connection.close();
  await rm(directory, { recursive: true, force: true });
}

function instrumentStatements(connection: DatabaseConnection) {
  const records: StatementSample[] = [];
  const prepare = connection.sqlite.prepare.bind(connection.sqlite);
  // The production functions prepare a statement per call; wrapping prepare
  // measures exactly what each request executes without copying query text.
  (connection.sqlite as unknown as { prepare: (sql: string) => ReturnType<typeof prepare> }).prepare = (sql: string) => {
    const statement = prepare(sql);
    return new Proxy(statement, {
      get(target, property, receiver) {
        const value = Reflect.get(target, property, receiver) as unknown;
        if (property === "all" || property === "get") {
          const run = value as (...args: unknown[]) => unknown;
          return (...args: unknown[]) => {
            const startedAt = performance.now();
            try {
              return run.apply(target, args);
            } finally {
              records.push({
                label: labelStatement(sql),
                sql,
                args,
                milliseconds: performance.now() - startedAt,
              });
            }
          };
        }
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return { records };
}

function labelStatement(sql: string): string {
  const normalized = sql.replace(/\s+/g, " ").trim();
  if (normalized.includes("AS total_printings")) return "set summary";
  if (normalized.includes("count(*) AS total_sets")) return "directory count (window)";
  if (normalized.includes("count(*) AS count FROM active_sets")) return "directory count";
  if (normalized.includes("SELECT set_code, set_name, printing_count, released_at")) return "directory page";
  if (normalized.includes("WHERE (instr(set_code")) return "set search";
  if (normalized.includes("selected.printing_id IN")) return "language siblings";
  if (normalized.includes("AND printing.language = 'en'") && normalized.includes("SELECT printing.printing_id")) {
    return "set printing ids";
  }
  if (normalized.includes("selected_printings AS MATERIALIZED")) return "finishes + aliases";
  if (normalized.includes("FROM price_observations observation")) return "price observations";
  if (normalized.includes("FROM printing_images image")) return "images";
  if (normalized.includes("FROM card_faces face")) return "oracle text faces";
  if (normalized.includes("FROM printing_face_facts")) return "printing face facts";
  return `other: ${normalized.slice(0, 60)}`;
}

function explain(connection: DatabaseConnection, sql: string, args: unknown[]): string[] {
  try {
    return (
      connection.sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args) as Array<{ detail: string }>
    ).map((row) => row.detail.replace(/\s+/g, " ").trim());
  } catch (error) {
    return [`plan unavailable: ${(error as Error).message}`];
  }
}

function describeCatalog(connection: DatabaseConnection) {
  const counts = connection.sqlite
    .prepare(`
    SELECT
      (SELECT count(DISTINCT set_code) FROM printings) AS sets,
      (SELECT count(*) FROM printings) AS printings,
      (SELECT count(*) FROM printings WHERE language <> 'en') AS siblings,
      (SELECT count(*) FROM printing_finishes) AS finishes,
      (SELECT count(*) FROM price_observations) AS observations,
      (SELECT count(*) FROM printings WHERE set_code <> lower(set_code)) AS uppercaseSetCodes
  `)
    .get() as {
    sets: number;
    printings: number;
    siblings: number;
    finishes: number;
    observations: number;
    uppercaseSetCodes: number;
  };
  return counts;
}

function formatMilliseconds(value: number): string {
  return `${value.toFixed(2)} ms`;
}

function seedCatalog(connection: DatabaseConnection): void {
  const sourceSnapshotId = "50000000-0000-4000-8000-000000000001";
  connection.sqlite
    .prepare(`
    INSERT INTO source_snapshots (
      id, provider, feed, provider_updated_at, provider_updated_state,
      provider_updated_reason, retrieved_at, content_sha256, source_schema, status
    ) VALUES (?, 'scryfall', 'cards', '2026-09-12T11:00:00.000Z', 'known', NULL,
      '2026-09-12T11:05:00.000Z', ?, 'timing-cards-v1', 'active')
  `)
    .run(sourceSnapshotId, "c".repeat(64));

  const insertPrinting = connection.sqlite.prepare(`
    INSERT INTO printings (
      printing_id, oracle_id, oracle_id_state, oracle_id_reason, name, set_code, set_name,
      collector_number, language, released_at, released_at_state, released_at_reason,
      rarity, rarity_state, rarity_reason, games_json, schema_version, source_snapshot_id
    ) VALUES (?, NULL, 'unknown', 'not-applicable', ?, ?, ?, ?, ?, ?, 'known', NULL,
      'common', 'known', NULL, '["paper"]', 1, ?)
  `);
  const insertFinish = connection.sqlite.prepare(`
    INSERT INTO printing_finishes (printing_id, finish) VALUES (?, ?)
  `);
  const insertImage = connection.sqlite.prepare(`
    INSERT INTO printing_images (
      printing_id, face_index, image_status, small_uri, small_uri_state, small_uri_reason,
      normal_uri, normal_uri_state, normal_uri_reason, source_snapshot_id
    ) VALUES (?, 0, 'highres_scan', ?, 'known', NULL, ?, 'known', NULL, ?)
  `);
  const insertObservation = connection.sqlite.prepare(`
    INSERT INTO price_observations (
      printing_id, finish, condition, currency, amount_text, amount_state, amount_reason,
      provider, basis, provider_item_id, purchase_uri, availability_state, available,
      availability_reason, observed_at, source_snapshot_id
    ) VALUES (?, ?, NULL, 'USD', ?, 'known', NULL, 'scryfall', 'daily-estimate', NULL, NULL,
      'known', 1, NULL, '2026-09-12T11:00:00.000Z', ?)
  `);

  const insert = connection.sqlite.transaction(() => {
    let ordinal = 0;
    const insertSet = (
      setCode: string,
      setName: string,
      releasedAt: string,
      englishCount: number,
      siblingCount: number,
      withPrices: boolean,
    ) => {
      for (let index = 0; index < englishCount + siblingCount; index++) {
        const english = index < englishCount;
        const number = english ? index : index - englishCount;
        const language = english ? "en" : number % 2 === 0 ? "ja" : "de";
        const printingId = `60000000-0000-4000-8000-${ordinal.toString(16).padStart(12, "0")}`;
        const name = `Synthetic Card ${setCode} ${String(number + 1).padStart(3, "0")}`;
        insertPrinting.run(
          printingId,
          name,
          setCode,
          setName,
          String(number + 1).padStart(3, "0"),
          language,
          releasedAt,
          sourceSnapshotId,
        );
        insertFinish.run(printingId, "nonfoil");
        if (english && number % 4 === 0) insertFinish.run(printingId, "foil");
        if (english) {
          insertImage.run(
            printingId,
            `https://cards.scryfall.io/small/front/${printingId}.jpg`,
            `https://cards.scryfall.io/normal/front/${printingId}.jpg`,
            sourceSnapshotId,
          );
        }
        if (withPrices) {
          insertObservation.run(printingId, "nonfoil", (number % 37) + ".50", sourceSnapshotId);
          if (english && number % 4 === 0) {
            insertObservation.run(printingId, "foil", (number % 41) + ".25", sourceSnapshotId);
          }
        }
        ordinal += 1;
      }
    };

    insertSet(bigSetCode, "Synthetic Big Set", "2026-08-01", 600, 100, true);
    for (let setIndex = 1; setIndex < setCount; setIndex++) {
      const code = `s${String(setIndex).padStart(3, "0")}`;
      const month = (setIndex % 12) + 1;
      const year = String(10 + Math.floor(setIndex / 12)).padStart(2, "0");
      const releasedAt = `20${year}-${String(month).padStart(2, "0")}-01`;
      const setIndexForName = setIndex % 3 === 0 ? 1 : setIndex;
      insertSet(code, `Synthetic Set ${setIndexForName}`, releasedAt, 115, 2, false);
    }
  });
  insert();
}
