import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { fetchBoosterContents, readBoosterContents, useBoosterContents } from "./booster-contents.js";
import { type DatabaseConnection, openDatabase } from "./database.js";

const META_URL = "https://mtgjson.com/api/v5/Meta.json";
const SHEET_URL = "https://mtgjson.com/api/v5/csv/setBoosterSheetCards.csv.gz";
const IDENTIFIER_URL = "https://mtgjson.com/api/v5/csv/cardIdentifiers.csv.gz";
const SHEET_HEADER = "setCode,boosterName,sheetName,cardUuid,cardWeight";
const IDENTIFIER_HEADER = "uuid,scryfallId,extra";

interface FixtureOptions {
  meta?: unknown;
  sheetHeader?: string;
  sheetRows?: string[];
  identifierHeader?: string;
  identifierRows?: string[];
  hashOverride?: { url: string; value: string };
}

function sha256(bytes: Buffer): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function fixtureFetch(options: FixtureOptions) {
  const meta = options.meta ?? { meta: { date: "2026-12-25", version: "5.3.0+test" } };
  const sheetText = [options.sheetHeader ?? SHEET_HEADER, ...(options.sheetRows ?? [])].join("\n");
  const identifierText = [options.identifierHeader ?? IDENTIFIER_HEADER, ...(options.identifierRows ?? [])].join("\n");
  const sheetBytes = gzipSync(Buffer.from(sheetText, "utf8"));
  const identifierBytes = gzipSync(Buffer.from(identifierText, "utf8"));
  const hashFor = (url: string, bytes: Buffer) =>
    options.hashOverride?.url === url ? options.hashOverride.value : sha256(bytes);
  return async (url: string): Promise<Response> => {
    if (url === META_URL) return Response.json(meta);
    if (url === SHEET_URL) return new Response(sheetBytes);
    if (url === `${SHEET_URL}.sha256`) return new Response(`${hashFor(SHEET_URL, sheetBytes)}  set.csv.gz\n`);
    if (url === IDENTIFIER_URL) return new Response(identifierBytes);
    if (url === `${IDENTIFIER_URL}.sha256`)
      return new Response(`${hashFor(IDENTIFIER_URL, identifierBytes)}  cards.csv.gz\n`);
    throw new Error(`unexpected fetch ${url}`);
  };
}

interface CatalogPrinting {
  id: string;
  setCode: string;
  collectorNumber: string;
  language?: string;
}

const connections: DatabaseConnection[] = [];
const roots: string[] = [];

function openCatalog(printings: CatalogPrinting[]): DatabaseConnection {
  const connection = openDatabase(":memory:");
  connection.sqlite.exec(`
    CREATE TABLE printings (
      printing_id TEXT PRIMARY KEY NOT NULL,
      set_code TEXT NOT NULL,
      collector_number TEXT NOT NULL,
      language TEXT NOT NULL
    );
  `);
  const insert = connection.sqlite.prepare(
    "INSERT INTO printings (printing_id, set_code, collector_number, language) VALUES (?, ?, ?, ?)",
  );
  for (const printing of printings)
    insert.run(printing.id, printing.setCode, printing.collectorNumber, printing.language ?? "en");
  connections.push(connection);
  return connection;
}

async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mtg-booster-contents-"));
  roots.push(root);
  return root;
}

function sheetRow(setCode: string, boosterName: string, cardUuid: string): string {
  return `${setCode},${boosterName},sheet,${cardUuid},1`;
}

function identifierRow(uuid: string, scryfallId: string): string {
  return `${uuid},${scryfallId},fixture`;
}

afterEach(async () => {
  for (const connection of connections.splice(0)) connection.close();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("booster contents", () => {
  it("saves booster kinds by set code and collector number and reads them back", async () => {
    const root = await tempRoot();
    const path = join(root, "booster-contents.json");
    const connection = openCatalog([
      { id: "scry-1", setCode: "fdn", collectorNumber: "1" },
      { id: "scry-1-ja", setCode: "fdn", collectorNumber: "1", language: "ja" },
      { id: "scry-2", setCode: "fdn", collectorNumber: "2" },
      { id: "scry-3", setCode: "fdn", collectorNumber: "3" },
      { id: "scry-4", setCode: "fdn", collectorNumber: "4" },
      { id: "scry-5", setCode: "fdn", collectorNumber: "5" },
      { id: "scry-6", setCode: "old", collectorNumber: "1" },
      { id: "scry-7", setCode: "zzz", collectorNumber: "1" },
      { id: "scry-8", setCode: "dmc", collectorNumber: "1" },
      { id: "scry-9", setCode: "fdn", collectorNumber: "9" },
      { id: "scry-10", setCode: "fdn", collectorNumber: "10" },
    ]);
    const fetchImpl = fixtureFetch({
      sheetRows: [
        sheetRow("FDN", "draft", "u1"),
        sheetRow("FDN", "collector", "u1"),
        sheetRow("FDN", "arena", "u1"),
        sheetRow("FDN", "play-arena", "u1"),
        sheetRow("FDN", "mtgo", "u1"),
        sheetRow("FDN", "duelspromo", "u1"),
        sheetRow("FDN", "treasure-chest", "u1"),
        sheetRow("FDN", "collector-sample", "u2"),
        sheetRow("FDN", "promo", "u2"),
        sheetRow("FDN", "prerelease", "u3"),
        sheetRow("FDN", "arena-1", "u4"),
        sheetRow("OLD", "play-arena", "u6"),
        sheetRow("DMC", "theme-w", "u8"),
        sheetRow("FDN", "collector-jp", "u9"),
        sheetRow("FDN", "jumpstart-v2", "u10"),
      ],
      identifierRows: [
        identifierRow("u1", "scry-1"),
        identifierRow("u2", "scry-2"),
        identifierRow("u3", "scry-3"),
        identifierRow("u4", "scry-4"),
        identifierRow("u6", "scry-6"),
        identifierRow("u8", "scry-8"),
        identifierRow("u9", "scry-9"),
        identifierRow("u10", "scry-10"),
      ],
    });
    const report = await fetchBoosterContents({
      connection,
      path,
      fetch: fetchImpl,
      minimumResolvedPrintings: 1,
    });
    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw).toMatchObject({
      format: 1,
      mtgjsonDate: "2026-12-25",
      mtgjsonVersion: "5.3.0+test",
      setsWithBoosters: ["dmc", "fdn"],
      printings: {
        fdn: { "1": "r", "2": "c", "3": "o", "9": "c", "10": "r" },
        dmc: { "1": "r" },
      },
    });
    expect(typeof raw.savedAt).toBe("string");
    expect(Number.isNaN(Date.parse(raw.savedAt))).toBe(false);
    expect(report).toMatchObject({
      path,
      setsWithBoosters: 2,
      printings: 6,
      resolvedIds: 6,
      unresolvedIds: 0,
    });
    expect(report.bytes).toBe((await readFile(path)).byteLength);

    const lookup = await readBoosterContents(path);
    expect(lookup.format).toBe(1);
    expect(lookup.kindOf("fdn", "1")).toBe("regular");
    expect(lookup.kindOf("FDN", "1")).toBe("regular");
    expect(lookup.kindOf("fdn", "2")).toBe("collector");
    expect(lookup.kindOf("fdn", "3")).toBe("other");
    expect(lookup.kindOf("fdn", "4")).toBe("none");
    expect(lookup.kindOf("fdn", "5")).toBe("none");
    expect(lookup.kindOf("old", "1")).toBe("unknown");
    expect(lookup.kindOf("zzz", "1")).toBe("unknown");
    expect(lookup.kindOf("dmc", "1")).toBe("regular");
    expect(lookup.kindOf("fdn", "9")).toBe("collector");
    expect(lookup.kindOf("fdn", "10")).toBe("regular");
  });

  it("counts unresolved ids without guessing an entry", async () => {
    const root = await tempRoot();
    const path = join(root, "booster-contents.json");
    const printings = Array.from({ length: 20 }, (_, index) => ({
      id: `scry-${index}`,
      setCode: "fdn",
      collectorNumber: String(index + 1),
    }));
    const connection = openCatalog(printings);
    const fetchImpl = fixtureFetch({
      sheetRows: [
        ...printings.map((_, index) => sheetRow("FDN", "play", `u${index}`)),
        sheetRow("FDN", "play", "u-empty"),
        sheetRow("FDN", "play", "u-missing"),
      ],
      identifierRows: [
        ...printings.map((_, index) => identifierRow(`u${index}`, `scry-${index}`)),
        "u-empty,,fixture",
        identifierRow("u-missing", "scry-not-in-catalog"),
      ],
    });
    const report = await fetchBoosterContents({
      connection,
      path,
      fetch: fetchImpl,
      minimumResolvedPrintings: 1,
    });
    expect(report).toMatchObject({ printings: 20, resolvedIds: 20, unresolvedIds: 2 });
    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw.printings.fdn).not.toHaveProperty("21");
    expect(raw.printings.fdn).not.toHaveProperty("22");
    const lookup = await readBoosterContents(path);
    expect(lookup.kindOf("fdn", "20")).toBe("regular");
    expect(lookup.kindOf("fdn", "21")).toBe("none");
    expect(lookup.kindOf("fdn", "22")).toBe("none");
  });

  it("uses the active search projection rather than the historical plain printings table", async () => {
    const root = await tempRoot();
    const path = join(root, "booster-contents.json");
    const connection = openDatabase(":memory:");
    connections.push(connection);
    connection.sqlite.exec(`
      CREATE TABLE printings (
        printing_id TEXT PRIMARY KEY NOT NULL,
        set_code TEXT NOT NULL,
        collector_number TEXT NOT NULL
      );
      CREATE TEMP TABLE active_printings (
        printing_id TEXT PRIMARY KEY NOT NULL,
        set_code TEXT NOT NULL,
        collector_number TEXT NOT NULL
      );
      CREATE TEMP VIEW active_search_printings AS SELECT printing_id, set_code, collector_number FROM active_printings;
      INSERT INTO printings VALUES ('scry-1', 'old', '1');
      INSERT INTO active_printings VALUES ('scry-1', 'fdn', '2');
    `);
    Object.defineProperty(connection, Symbol.for("mtg-tool.catalog-read-view"), { value: true });
    const fetchImpl = fixtureFetch({
      sheetRows: [sheetRow("FDN", "play", "u1")],
      identifierRows: [identifierRow("u1", "scry-1")],
    });
    await fetchBoosterContents({ connection, path, fetch: fetchImpl, minimumResolvedPrintings: 1 });
    const raw = JSON.parse(await readFile(path, "utf8"));
    expect(raw.printings).toEqual({ fdn: { "2": "r" } });
    const lookup = await readBoosterContents(path);
    expect(lookup.kindOf("fdn", "2")).toBe("regular");
    expect(lookup.kindOf("old", "1")).toBe("unknown");
  });

  it("refuses a bad hash, bad header, too few resolved or too many unresolved ids and keeps the old file", async () => {
    const cases: Array<{ name: string; options: FixtureOptions; minimumResolvedPrintings?: number; error: RegExp }> = [
      {
        name: "bad hash",
        options: {
          sheetRows: [sheetRow("FDN", "play", "u1")],
          identifierRows: [identifierRow("u1", "scry-1")],
          hashOverride: { url: SHEET_URL, value: "0".repeat(64) },
        },
        minimumResolvedPrintings: 1,
        error: /hash mismatch/,
      },
      {
        name: "bad sheet header",
        options: {
          sheetHeader: "setCode,boosterName,sheetName,cardUuid",
          sheetRows: [sheetRow("FDN", "play", "u1")],
          identifierRows: [identifierRow("u1", "scry-1")],
        },
        minimumResolvedPrintings: 1,
        error: /unexpected header/,
      },
      {
        name: "bad identifier header",
        options: {
          sheetRows: [sheetRow("FDN", "play", "u1")],
          identifierHeader: "scryfallId,uuid,extra",
          identifierRows: [identifierRow("u1", "scry-1")],
        },
        minimumResolvedPrintings: 1,
        error: /unexpected header/,
      },
      {
        name: "too few resolved by default",
        options: {
          sheetRows: [sheetRow("FDN", "play", "u1")],
          identifierRows: [identifierRow("u1", "scry-1")],
        },
        error: /fewer than the required 50000/,
      },
      {
        name: "too few resolved with lowered minimum",
        options: {
          sheetRows: [sheetRow("FDN", "play", "u1")],
          identifierRows: [identifierRow("u1", "scry-1")],
        },
        minimumResolvedPrintings: 2,
        error: /fewer than the required 2/,
      },
      {
        name: "more than 10% unresolved",
        options: {
          sheetRows: [
            ...Array.from({ length: 8 }, (_, index) => sheetRow("FDN", "play", `u${index}`)),
            sheetRow("FDN", "play", "u-missing"),
          ],
          identifierRows: [
            ...Array.from({ length: 8 }, (_, index) => identifierRow(`u${index}`, `scry-${index}`)),
            identifierRow("u-missing", "scry-not-in-catalog"),
          ],
        },
        minimumResolvedPrintings: 1,
        error: /more than 10%/,
      },
    ];
    for (const testCase of cases) {
      const root = await tempRoot();
      const path = join(root, "booster-contents.json");
      await writeFile(path, "OLD BOOSTERS");
      const printings = Array.from({ length: 8 }, (_, index) => ({
        id: `scry-${index}`,
        setCode: "fdn",
        collectorNumber: String(index + 1),
      }));
      const connection = openCatalog(printings);
      await expect(
        fetchBoosterContents({
          connection,
          path,
          fetch: fixtureFetch(testCase.options),
          ...(testCase.minimumResolvedPrintings === undefined
            ? {}
            : { minimumResolvedPrintings: testCase.minimumResolvedPrintings }),
        }),
        testCase.name,
      ).rejects.toThrow(testCase.error);
      expect(await readFile(path, "utf8"), testCase.name).toBe("OLD BOOSTERS");
      expect(await readdir(root), testCase.name).toEqual(["booster-contents.json"]);
    }
  });

  it("leaves no temporary file when a failure has no old file", async () => {
    const root = await tempRoot();
    const path = join(root, "booster-contents.json");
    const connection = openCatalog([{ id: "scry-1", setCode: "fdn", collectorNumber: "1" }]);
    await expect(
      fetchBoosterContents({
        connection,
        path,
        fetch: fixtureFetch({
          sheetRows: [sheetRow("FDN", "play", "u1")],
          identifierRows: [identifierRow("u1", "scry-1")],
          hashOverride: { url: IDENTIFIER_URL, value: "f".repeat(64) },
        }),
        minimumResolvedPrintings: 1,
      }),
    ).rejects.toThrow(/hash mismatch/);
    expect(existsSync(path)).toBe(false);
    expect(await readdir(root)).toEqual([]);
  });

  it("answers unknown for a missing, unreadable or wrong-format file", async () => {
    const root = await tempRoot();
    for (const contents of [undefined, "{ broken", JSON.stringify({ format: 2 }), JSON.stringify({ format: 1 })]) {
      const path = join(root, "booster-contents.json");
      if (contents === undefined) await rm(path, { force: true });
      else await writeFile(path, contents);
      const lookup = await readBoosterContents(path);
      expect(lookup.format).toBeNull();
      expect(lookup.kindOf("fdn", "1")).toBe("unknown");
      expect(lookup.kindOf("dmc", "1")).toBe("unknown");
    }
  });

  it("answers booster_kind from the holder and sees newly loaded contents on an open connection", async () => {
    const root = await tempRoot();
    const firstPath = join(root, "first.json");
    const secondPath = join(root, "second.json");
    const contents = (printings: Record<string, Record<string, string>>) =>
      JSON.stringify({
        format: 1,
        mtgjsonDate: "2026-12-25",
        mtgjsonVersion: "5.3.0+test",
        savedAt: "2026-12-25T00:00:00.000Z",
        setsWithBoosters: ["fdn"],
        printings,
      });
    await writeFile(firstPath, contents({ fdn: { 1: "r", 2: "c", 3: "o" } }));
    await writeFile(secondPath, contents({ fdn: { 1: "c" } }));
    const connection = openDatabase(":memory:");
    connections.push(connection);
    try {
      await useBoosterContents(null);
      const kind = (setCode: unknown, collectorNumber: unknown) =>
        connection.sqlite.prepare("SELECT booster_kind(?, ?) AS kind").pluck().get(setCode, collectorNumber);
      expect(kind("fdn", "1")).toBe("unknown");
      expect(kind(null, "1")).toBe("unknown");

      await useBoosterContents(firstPath);
      expect(Symbol.for("mtg-tool.booster-contents") in globalThis).toBe(true);
      expect(kind("fdn", "1")).toBe("regular");
      expect(kind("FDN", "2")).toBe("collector");
      expect(kind("fdn", "3")).toBe("not-in-boosters");
      expect(kind("fdn", "4")).toBe("not-in-boosters");
      expect(kind("zzz", "1")).toBe("unknown");

      await useBoosterContents(secondPath);
      expect(kind("fdn", "1")).toBe("collector");
      expect(kind("fdn", "2")).toBe("not-in-boosters");
    } finally {
      await useBoosterContents(null);
    }
  });
});
