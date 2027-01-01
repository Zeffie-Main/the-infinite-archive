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
import { migrateDatabase } from "./migrations.js";

const gzipAsync = promisify(gzip);
const fixture = fileURLToPath(new URL("../../../data/fixtures/scryfall-bulk/all-cards.jsonl", import.meta.url));
const directories: string[] = [];

afterEach(async () => {
  await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

type Card = Record<string, unknown> & { card_faces: Array<Record<string, unknown>> };
const id = (prefix: number, n: number) => `${prefix}0000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** Authored two-face cards built from the committed fixture card; two printings share each Oracle identity. */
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
    card.all_parts = [
      {
        id: id(2, n + 1),
        component: "token",
        name: `Related ${n + 1}`,
        type_line: "Token",
        uri: "https://api.scryfall.com/cards/x",
      },
    ];
    change?.(card);
    return card;
  };
}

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
      updated_at: `2026-12-0${name.length}T12:00:00.000Z`,
      jsonl_download_uri: "https://data.scryfall.io/fixture-all-cards.jsonl.gz",
      compressed_size: compressed.length,
    },
  });
  return stagingDatabasePath;
}

/** Content digest per table, ordered by every column so insertion (rowid) order cannot matter. */
function contentDigests(connection: DatabaseConnection): Record<string, { rows: number; sha256: string }> {
  const result: Record<string, { rows: number; sha256: string }> = {};
  for (const table of legacyCatalogTables) {
    const columns = (
      connection.sqlite.prepare("SELECT name FROM pragma_table_info(?)").all(table) as { name: string }[]
    )
      .map(({ name }) => `"${name}"`)
      .join(",");
    const hash = createHash("sha256");
    let rows = 0;
    for (const row of connection.sqlite.prepare(`SELECT ${columns} FROM ${table} ORDER BY ${columns}`).iterate()) {
      hash.update(JSON.stringify(row)).update("\n");
      rows += 1;
    }
    result[table] = { rows, sha256: hash.digest("hex") };
  }
  return result;
}

const base = async (make: Awaited<ReturnType<typeof cardFactory>>) =>
  Array.from({ length: 200 }, (_, index) => make(index + 1));

/** The next feed: 4 printing edits, 1 Oracle edit, 1 new and 1 removed printing, plus price and unprojected churn. */
async function nextFeed(make: Awaited<ReturnType<typeof cardFactory>>): Promise<Card[]> {
  const cards = (await base(make)).filter((card) => card.id !== id(2, 200));
  const edits: Record<number, (card: Card) => void> = {
    3: (card) => (card.released_at = "2026-02-02"),
    10: (card) => (card.image_status = "lowres"),
    20: (card) => (card.finishes = ["nonfoil"]),
    30: (card) => (card.printed_name = "Printed name"),
    40: (card) => (card.card_faces[0]!.oracle_text = "Changed oracle text."),
  };
  for (const [n, edit] of Object.entries(edits)) edit(cards[Number(n) - 1]!);
  for (let n = 50; n < 150; n++) {
    cards[n]!.prices = { usd: "1.00", usd_foil: "2.00", usd_etched: null, eur: null, eur_foil: null };
    cards[n]!.edhrec_rank = n;
  }
  cards.push(make(201));
  return cards;
}

async function twoMains(directory: string, baseStaging: string): Promise<[DatabaseConnection, DatabaseConnection]> {
  const tag = createHash("sha256").update(`${Math.random()}`).digest("hex").slice(0, 8);
  const mains = [
    openDatabase(join(directory, `full-${tag}.sqlite`)),
    openDatabase(join(directory, `delta-${tag}.sqlite`)),
  ] as const;
  for (const main of mains) {
    migrateDatabase(main);
    activateStagedCatalog(main, baseStaging);
  }
  return [mains[0], mains[1]];
}

const workDirectory = async () => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-tool-delta-"));
  directories.push(directory);
  return directory;
};

describe("catalog delta activation (#790)", () => {
  it("builds the same catalog as a full activation from only the changed printings", async () => {
    const directory = await workDirectory();
    const make = await cardFactory();
    const baseStaging = await stage(directory, "base", await base(make));
    const nextStaging = await stage(directory, "next", await nextFeed(make));
    const [full, delta] = await twoMains(directory, baseStaging);
    try {
      const fullReport = activateStagedCatalog(full, nextStaging, { delta: false });
      const deltaReport = activateStagedCatalog(delta, nextStaging);

      expect(fullReport.delta).toBeUndefined();
      expect(deltaReport.delta).toEqual({
        mode: "delta",
        counts: {
          stagedPrintings: 200,
          newPrintings: 1,
          changedPrintings: 5, // four printing edits plus card 199, whose related printing 200 left the feed
          removedPrintings: 1,
          unchangedPrintings: 194,
          changedOracles: 2, // card 40's oracle text and the new card's Oracle identity
        },
      });
      expect(deltaReport.timings.map((timing) => timing.step)).toContain("delta-diff");
      expect(contentDigests(delta)).toEqual(contentDigests(full));
      expect(contentDigests(delta).printings!.rows).toBe(201); // the removed printing stays, as in the full path
    } finally {
      full.close();
      delta.close();
    }
  });

  it.each([
    ["a mass rewrite above the threshold", "mass", () => undefined, /threshold/u],
    [
      "a changed row projection",
      "next",
      (main: DatabaseConnection) => main.sqlite.exec("UPDATE printings SET schema_version=schema_version+1"),
      /projection/u,
    ],
    [
      "a changed source schema",
      "next",
      (main: DatabaseConnection) =>
        main.sqlite.exec("UPDATE source_snapshots SET source_schema='scryfall-card-object-v0'"),
      /source schema/u,
    ],
    [
      "an unsound active snapshot",
      "next",
      (main: DatabaseConnection) =>
        main.sqlite.exec("UPDATE commander_catalog_fact_snapshots SET fact_count=fact_count+1"),
      /not coherent/u,
    ],
  ])("takes the full path for %s", async (_label, feed, prepare, reason) => {
    const directory = await workDirectory();
    const make = await cardFactory();
    const baseStaging = await stage(directory, "base", await base(make));
    const staging =
      feed === "mass"
        ? await stage(
            directory,
            "mass",
            (await base(make)).map((card, index) => (index < 11 ? { ...card, released_at: "2026-03-03" } : card)),
          )
        : await stage(directory, "next", await nextFeed(make));
    const [full, delta] = await twoMains(directory, baseStaging);
    try {
      prepare(full);
      prepare(delta);
      const report = activateStagedCatalog(delta, staging);
      activateStagedCatalog(full, staging, { delta: false });
      expect(report.delta).toMatchObject({ mode: "full", reason: expect.stringMatching(reason) });
      expect(contentDigests(delta)).toEqual(contentDigests(full));
      expect(delta.sqlite.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'delta_%'").all()).toEqual([]);
    } finally {
      full.close();
      delta.close();
    }
  });

  // #2006: rows stored before the printing kinds existed hold NULL; an update must not call them unchanged.
  it("rewrites a printing whose kind changed or was unknown before", async () => {
    const directory = await workDirectory();
    const make = await cardFactory();
    const cards = (await base(make)).map((card) => ({ ...card, set_type: "expansion", full_art: false }));
    const baseStaging = await stage(directory, "base", cards);
    const changed = cards.map((card, index) => (index === 6 ? { ...card, full_art: true } : card));
    const nextStaging = await stage(directory, "next", changed);
    const [full, delta] = await twoMains(directory, baseStaging);
    try {
      for (const main of [full, delta])
        main.sqlite.prepare("UPDATE printings SET set_type=NULL WHERE printing_id IN (?,?)").run(id(2, 3), id(2, 4));
      activateStagedCatalog(full, nextStaging, { delta: false });
      expect(activateStagedCatalog(delta, nextStaging).delta).toMatchObject({
        mode: "delta",
        counts: { changedPrintings: 3 },
      });
      expect(contentDigests(delta)).toEqual(contentDigests(full));
      const kinds = "SELECT count(*) FROM printings WHERE set_type='expansion' AND full_art=(printing_id=?)";
      expect(delta.sqlite.prepare(kinds).pluck().get(id(2, 7))).toBe(200);
    } finally {
      full.close();
      delta.close();
    }
  });

  it("leaves the active catalog in use when the apply is interrupted", async () => {
    const directory = await workDirectory();
    const make = await cardFactory();
    const baseStaging = await stage(directory, "base", await base(make));
    const nextStaging = await stage(directory, "next", await nextFeed(make));
    const [unused, main] = await twoMains(directory, baseStaging);
    unused.close();
    try {
      const before = contentDigests(main);
      const activeId = main.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").pluck().get();
      const controller = new AbortController();
      let tick = 0;
      expect(() =>
        activateStagedCatalog(main, nextStaging, {
          signal: controller.signal,
          // Ticks 1-6 cover preflight, manifest and the diff; abort once the groups are writing.
          monotonicNow: () => {
            tick += 1;
            if (tick === 14) controller.abort();
            return tick;
          },
        }),
      ).toThrow(/aborted/iu);
      expect(main.sqlite.prepare("SELECT id FROM source_snapshots WHERE status='active'").pluck().get()).toBe(activeId);
      expect(contentDigests(main)).toEqual(before);
      expect(main.sqlite.prepare("SELECT name FROM sqlite_temp_master WHERE name LIKE 'delta_%'").all()).toEqual([]);
      // The interruption poisoned nothing: the same staged catalog now activates through the delta path.
      expect(activateStagedCatalog(main, nextStaging).delta?.mode).toBe("delta");
    } finally {
      main.close();
    }
  });
});
