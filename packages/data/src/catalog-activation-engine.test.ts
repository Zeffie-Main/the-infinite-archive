import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { gzip } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { activateStagedCatalog } from "./catalog-activation.js";
import { legacyCatalogTables } from "./catalog-legacy-component.js";
import { stageScryfallCatalog } from "./catalog-staging.js";
import { type DatabaseConnection, openDatabase } from "./database.js";
import { withFullDisk } from "./full-disk-fixture.js";
import { migrateDatabase } from "./migrations.js";

const gzipAsync = promisify(gzip);
const fixture = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

type Card = Record<string, unknown> & { card_faces: Array<Record<string, unknown>> };

/** A synthetic catalog: two printings per Oracle identity, built from the committed fixture card. */
async function cardFactory(): Promise<(n: number, change?: (card: Card) => void) => Card> {
  const template = JSON.parse((await readFile(fixture, "utf8")).split("\n")[0]!) as Card;
  return (n, change) => {
    const oracle = Math.ceil(n / 2);
    const card = structuredClone(template);
    card.id = id(2, n);
    card.oracle_id = id(1, oracle);
    card.name = `Dawn ${oracle} // Dusk ${oracle}`;
    delete card.printed_name;
    card.collector_number = String(n);
    card.card_faces[0]!.name = `Dawn ${oracle}`;
    card.card_faces[1]!.name = `Dusk ${oracle}`;
    card.all_parts = [{ id: id(2, n + 1), component: "token", name: `Related ${n + 1}`, type_line: "Token" }];
    change?.(card);
    return card;
  };
}

const id = (prefix: number, n: number) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

async function stage(directory: string, name: string, cards: Card[]): Promise<string> {
  const compressed = await gzipAsync(cards.map((card) => JSON.stringify(card)).join("\n"));
  const compressedFilePath = join(directory, `${name}.jsonl.gz`);
  await writeFile(compressedFilePath, compressed);
  const stagingDatabasePath = join(directory, `${name}.sqlite`);
  await stageScryfallCatalog({
    compressedFilePath,
    compressedSha256: createHash("sha256").update(compressed).digest("hex"),
    stagingDatabasePath,
    bulkItem: {
      id: "40000000-0000-4000-8000-000000000002",
      type: "all_cards",
      name: "Synthetic All Cards",
      updated_at: "2026-12-01T12:00:00.000Z",
      jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
      compressed_size: compressed.length,
    },
  });
  return stagingDatabasePath;
}

function tableColumns(connection: DatabaseConnection, table: string): string[] {
  return (connection.sqlite.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]).map(
    ({ name }) => name,
  );
}

/**
 * Row count and content hash ordered by every projected column, the proof #811 uses: it ignores insertion
 * order and rowid, so two databases holding the same rows hash the same.
 */
function digest(
  connection: DatabaseConnection,
  table: string,
  where = "1",
  parameters: unknown[] = [],
  omit: readonly string[] = [],
): { rows: number; sha256: string } {
  const columns = tableColumns(connection, table)
    .filter((name) => !omit.includes(name))
    .map((name) => `"${name}"`)
    .join(",");
  const hash = createHash("sha256");
  let rows = 0;
  for (const row of connection.sqlite
    .prepare(`SELECT ${columns} FROM ${table} WHERE ${where} ORDER BY ${columns}`)
    .iterate(...parameters)) {
    hash.update(JSON.stringify(row)).update("\n");
    rows += 1;
  }
  return { rows, sha256: hash.digest("hex") };
}

function snapshotId(connection: DatabaseConnection, status = "staging"): string {
  return connection.sqlite.prepare("SELECT id FROM source_snapshots WHERE status=?").pluck().get(status) as string;
}

/** Every legacy table the activation writes, keyed by its full content. */
function catalogDigests(connection: DatabaseConnection): Record<string, { rows: number; sha256: string }> {
  return Object.fromEntries(legacyCatalogTables.map((table) => [table, digest(connection, table)]));
}

/** The two shared tables carry no snapshot id, so they are scoped through their snapshot-stamped parent. */
const SHARED_TABLE_SCOPES: Record<string, string> = {
  card_faces: "oracle_id IN (SELECT oracle_id FROM oracle_cards WHERE source_snapshot_id=?)",
  printing_finishes: "printing_id IN (SELECT printing_id FROM printings WHERE source_snapshot_id=?)",
};

/**
 * Compares the active snapshot's rows against the staging rows they came from, table by table. Tables that
 * carry a snapshot id are scoped to it (and the id itself is omitted: it is by definition the new one).
 */
function expectActiveRowsEqualStaging(main: DatabaseConnection, staging: DatabaseConnection): void {
  const activeId = snapshotId(main, "active");
  const stagedId = snapshotId(staging);
  for (const table of legacyCatalogTables) {
    if (table === "source_snapshots") continue;
    const scope = SHARED_TABLE_SCOPES[table];
    if (scope) {
      expect(digest(main, table, scope, [activeId]), table).toEqual(digest(staging, table, scope, [stagedId]));
    } else if (tableColumns(main, table).includes("source_snapshot_id")) {
      // The snapshot id is by definition the new one, and price rows get a local autoincrement id on insert.
      const omit = table === "price_observations" ? ["source_snapshot_id", "id"] : ["source_snapshot_id"];
      expect(digest(main, table, "source_snapshot_id=?", [activeId], omit), table).toEqual(
        digest(staging, table, "source_snapshot_id=?", [stagedId], omit),
      );
    } else {
      expect(digest(main, table), table).toEqual(digest(staging, table));
    }
  }
}

/** The next feed: three printing edits, one Oracle edit, one new and one removed printing, plus price churn. */
async function nextFeed(make: Awaited<ReturnType<typeof cardFactory>>, printings: number): Promise<Card[]> {
  const cards = Array.from({ length: printings }, (_, index) => make(index + 1)).filter(
    (card) => card.id !== id(2, printings),
  );
  const edits: Record<number, (card: Card) => void> = {
    3: (card) => (card.released_at = "2026-02-02"),
    10: (card) => (card.image_status = "lowres"),
    20: (card) => (card.finishes = ["nonfoil"]),
    40: (card) => (card.card_faces[0]!.oracle_text = "Changed oracle text."),
  };
  for (const [n, edit] of Object.entries(edits)) edit(cards[Number(n) - 1]!);
  for (let n = 50; n < 58; n += 1) {
    cards[n - 1]!.prices = { usd: "1.00", usd_foil: "2.00", usd_etched: null, eur: null, eur_foil: null };
  }
  cards.push(make(printings + 1));
  return cards;
}

async function buildFixture(): Promise<{
  directory: string;
  baseStaging: string;
  nextStaging: string;
  main: DatabaseConnection;
}> {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-activation-814-"));
  directories.push(directory);
  const make = await cardFactory();
  const printings = 60;
  const baseStaging = await stage(
    directory,
    "base",
    Array.from({ length: printings }, (_, index) => make(index + 1)),
  );
  const nextStaging = await stage(directory, "next", await nextFeed(make, printings));
  const main = openDatabase(join(directory, "main.sqlite"));
  migrateDatabase(main);
  activateStagedCatalog(main, baseStaging);
  return { directory, baseStaging, nextStaging, main };
}

describe("catalog activation rollback on a full disk (#821)", () => {
  it("surfaces the disk-full cause with the previous catalog intact and no open transaction", async () => {
    const { nextStaging, main } = await buildFixture();
    try {
      const previousId = snapshotId(main, "active");
      // The page cap only fails a write that must grow the file, so remove the free pages first.
      main.sqlite.exec("VACUUM");
      let failure: unknown;
      let before: ReturnType<typeof catalogDigests> | undefined;
      await withFullDisk(main.sqlite, () => {
        // Fill the snapshot page so the activation's first new head row must grow the file.
        const insert = main.sqlite.prepare(`INSERT INTO source_snapshots
          (id, provider, feed, provider_updated_at, provider_updated_state, retrieved_at, content_sha256, source_schema, status)
          VALUES (?, 'filler', 'all-cards', '2026-12-01T00:00:00.000Z', 'known', '2026-12-01T00:00:00.000Z', ?, 'fixture-v1', 'superseded')`);
        for (let index = 0; ; index += 1) {
          try {
            insert.run(`filler-${index}`, "a".repeat(64));
          } catch (error) {
            if ((error as { code?: unknown }).code !== "SQLITE_FULL") throw error;
            break;
          }
        }
        before = catalogDigests(main);
        try {
          activateStagedCatalog(main, nextStaging);
        } catch (error) {
          failure = error;
        }
      });

      expect(failure).toMatchObject({ code: "SQLITE_FULL" });
      expect((failure as Error).message).toContain("database or disk is full");
      expect(main.sqlite.inTransaction).toBe(false);
      expect(snapshotId(main, "active")).toBe(previousId);
      expect(catalogDigests(main)).toEqual(before);
    } finally {
      main.close();
    }
  });

  it("keeps the original error and ends the transaction when ROLLBACK fails too", async () => {
    const { nextStaging, main } = await buildFixture();
    try {
      const previousId = snapshotId(main, "active");
      const before = catalogDigests(main);
      // Free pages let the first activation write fit under the page cap.
      main.sqlite.exec("CREATE TABLE filler_pages (payload BLOB)");
      main.sqlite.prepare("INSERT INTO filler_pages VALUES (?)").run(Buffer.alloc(100_000));
      main.sqlite.exec("DROP TABLE filler_pages");
      const exec = main.sqlite.exec.bind(main.sqlite);
      const rollbackAttempts: string[] = [];
      main.sqlite.exec = (sql: string) => {
        if (/^\s*ROLLBACK/i.test(sql)) {
          rollbackAttempts.push(sql);
          // The first rollback fails as a full disk would; the retry really rolls back.
          if (rollbackAttempts.length === 1) throw new Error("simulated rollback failure");
        }
        return exec(sql);
      };
      let ticks = 0;
      let failure: unknown;
      await withFullDisk(main.sqlite, () => {
        try {
          activateStagedCatalog(main, nextStaging, {
            // Preflight uses ticks 1-4; the head is written after tick 5, so fail at tick 7
            // (the next group's start) with real changes in the transaction.
            monotonicNow: () => {
              ticks += 1;
              if (ticks === 7) throw new Error("original activation failure");
              return ticks;
            },
          });
        } catch (error) {
          failure = error;
        }
      });

      expect(rollbackAttempts).toHaveLength(2);
      expect((failure as Error).message).toBe("original activation failure");
      expect(main.sqlite.inTransaction).toBe(false);
      expect(snapshotId(main, "active")).toBe(previousId);
      expect(catalogDigests(main)).toEqual(before);
    } finally {
      main.close();
    }
  });
});

describe("catalog activation price and Commander-fact persistence (#814)", () => {
  it("writes every staged price observation and Commander fact under the new snapshot and keeps the old ones", async () => {
    const { baseStaging, nextStaging, main } = await buildFixture();
    try {
      const previousId = snapshotId(main, "active");
      // Finishes that left the feed (printing 20 shrank its finishes, printing 60 left it) cascade their price
      // rows away in both snapshots, so only the untouched printings prove that history is appended, not moved.
      const unstablePrintings = [id(2, 20), id(2, 60)];
      const previousPrices = digest(main, "price_observations", "source_snapshot_id=? AND printing_id NOT IN (?,?)", [
        previousId,
        ...unstablePrintings,
      ]);
      const previousFacts = digest(main, "commander_catalog_facts", "source_snapshot_id=?", [previousId]);
      const base = openDatabase(baseStaging, { readonly: true, fileMustExist: true });
      const next = openDatabase(nextStaging, { readonly: true, fileMustExist: true });
      try {
        activateStagedCatalog(main, nextStaging);
        const activeId = snapshotId(main, "active");
        expect(activeId).not.toBe(previousId);

        expectActiveRowsEqualStaging(main, next);
        expect(digest(main, "price_observations", "source_snapshot_id=?", [activeId]).rows).toBe(
          digest(next, "price_observations", "source_snapshot_id=?", [snapshotId(next)]).rows,
        );
        expect(digest(main, "commander_catalog_facts", "source_snapshot_id=?", [activeId]).rows).toBe(
          digest(next, "commander_catalog_facts", "source_snapshot_id=?", [snapshotId(next)]).rows,
        );

        // The superseded snapshot keeps its own rows: activation appends price and fact history, it does not move it.
        expect(
          digest(main, "price_observations", "source_snapshot_id=? AND printing_id NOT IN (?,?)", [
            previousId,
            ...unstablePrintings,
          ]),
        ).toEqual(previousPrices);
        expect(digest(main, "commander_catalog_facts", "source_snapshot_id=?", [previousId])).toEqual(previousFacts);
        const previousPriceRows = digest(main, "price_observations", "source_snapshot_id=?", [previousId]).rows;
        const nextPriceRows = digest(next, "price_observations", "source_snapshot_id=?", [snapshotId(next)]).rows;
        expect(previousPriceRows).toBeGreaterThanOrEqual(previousPrices.rows);
        expect(previousPriceRows).toBeLessThan(digest(base, "price_observations").rows);
        expect(digest(main, "price_observations").rows, "activation keeps both snapshots' price rows").toBe(
          previousPriceRows + nextPriceRows,
        );
        expect(
          digest(main, "commander_catalog_facts").rows,
          "activation keeps both snapshots' Commander fact rows",
        ).toBe(digest(base, "commander_catalog_facts").rows + digest(next, "commander_catalog_facts").rows);
      } finally {
        base.close();
        next.close();
      }
    } finally {
      main.close();
    }
  });

  it.each([
    ["prices", 20],
    ["Commander facts", 22],
  ])(
    "an interruption after the %s step leaves the previous catalog active and intact",
    async (_step: string, abortAtTick: number) => {
      const { nextStaging, main } = await buildFixture();
      try {
        const previousId = snapshotId(main, "active");
        const before = catalogDigests(main);
        const controller = new AbortController();
        let tick = 0;
        const interrupted = () =>
          activateStagedCatalog(main, nextStaging, {
            signal: controller.signal,
            // Two ticks per measured step: the price group ends at tick 20, Commander facts at 22.
            monotonicNow: () => {
              tick += 1;
              if (tick === abortAtTick) controller.abort();
              return tick;
            },
          });
        expect(interrupted).toThrow(/aborted/iu);

        expect(snapshotId(main, "active")).toBe(previousId);
        expect(catalogDigests(main)).toEqual(before);
        expect(main.sqlite.prepare("SELECT count(*) FROM price_observations").pluck().get()).toBe(
          before.price_observations!.rows,
        );
        expect(main.sqlite.prepare("SELECT count(*) FROM commander_catalog_facts").pluck().get()).toBe(
          before.commander_catalog_facts!.rows,
        );
        expect(main.sqlite.prepare("SELECT name FROM sqlite_temp_master").all()).toEqual([]);

        // The rollback poisons nothing: the same staging activates completely afterwards.
        activateStagedCatalog(main, nextStaging);
        const next = openDatabase(nextStaging, { readonly: true, fileMustExist: true });
        try {
          expectActiveRowsEqualStaging(main, next);
        } finally {
          next.close();
        }
      } finally {
        main.close();
      }
    },
  );
});
