import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "./database.js";
import { fetchRulings, readRulings } from "./rulings.js";
import { SCRYFALL_USER_AGENT, ScryfallClient } from "./scryfall-client.js";

const BULK_URL = "https://api.scryfall.com/bulk-data";
const DATA_URL = "https://fixture.test/rulings.jsonl.gz";
const oracleA = "10000000-0000-4000-8000-000000000001";
const oracleB = "10000000-0000-4000-8000-000000000002";

const bulkItem = {
  id: "00000000-0000-4000-8000-000000000010",
  object: "bulk_data",
  type: "rulings",
  name: "Rulings",
  updated_at: "2026-12-29T17:00:34.236-05:00",
  jsonl_download_uri: DATA_URL,
  compressed_size: 100,
};

const rulingLine = (oracleId: string, publishedAt: string, source: "wotc" | "scryfall", comment: string): string =>
  JSON.stringify({
    object: "ruling",
    oracle_id: oracleId,
    source,
    published_at: publishedAt,
    comment,
  });

function fixtureFetch(lines: string[] | string, options: { item?: unknown } = {}) {
  const body = gzipSync(Buffer.from(Array.isArray(lines) ? `${lines.join("\n")}\n` : lines, "utf8"));
  const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
    const headers = new Headers(init?.headers);
    expect(headers.get("user-agent")).toBe(SCRYFALL_USER_AGENT);
    expect(headers.get("accept")).toBe("application/json");
    if (url === BULK_URL) return Response.json({ data: [options.item ?? bulkItem] });
    if (url === DATA_URL) return new Response(body);
    throw new Error(`unexpected fetch ${url}`);
  };
  return { fetchImpl, client: new ScryfallClient({ fetch: fetchImpl, minimumIntervalMs: 0 }) };
}

const roots: string[] = [];
async function tempRoot(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "mtg-rulings-"));
  roots.push(root);
  return root;
}

afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("card rulings", () => {
  it("orders newest first, keeps same-date file order, and drops exact duplicates", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const { client } = fixtureFetch([
      rulingLine(oracleA, "2024-01-01", "wotc", "older"),
      rulingLine(oracleA, "2025-02-07", "wotc", "newer"),
      rulingLine(oracleB, "2025-02-07", "scryfall", "only"),
      rulingLine(oracleA, "2025-02-07", "wotc", "newer"),
      rulingLine(oracleA, "2025-02-07", "scryfall", "same day after"),
    ]);
    const report = await fetchRulings({ path, client, minimumRulings: 1 });
    expect(report).toMatchObject({ path, updatedAt: bulkItem.updated_at, count: 4, cards: 2 });
    expect(readRulings(path, oracleA)).toEqual({
      state: "ready",
      updatedAt: bulkItem.updated_at,
      rulings: [
        { publishedAt: "2025-02-07", source: "wotc", comment: "newer" },
        { publishedAt: "2025-02-07", source: "scryfall", comment: "same day after" },
        { publishedAt: "2024-01-01", source: "wotc", comment: "older" },
      ],
    });
    expect(readRulings(path, oracleB)).toEqual({
      state: "ready",
      updatedAt: bulkItem.updated_at,
      rulings: [{ publishedAt: "2025-02-07", source: "scryfall", comment: "only" }],
    });
    const connection = openDatabase(path, { readonly: true, fileMustExist: true });
    try {
      expect(connection.sqlite.pragma("user_version", { simple: true })).toBe(1);
      expect(connection.sqlite.prepare("SELECT updated_at, count FROM meta").get()).toEqual({
        updated_at: bulkItem.updated_at,
        count: 4,
      });
      expect(
        connection.sqlite
          .prepare(
            "SELECT oracle_id, position, published_at, source, comment FROM rulings ORDER BY oracle_id, position",
          )
          .all(),
      ).toEqual([
        { oracle_id: oracleA, position: 0, published_at: "2025-02-07", source: "wotc", comment: "newer" },
        {
          oracle_id: oracleA,
          position: 1,
          published_at: "2025-02-07",
          source: "scryfall",
          comment: "same day after",
        },
        { oracle_id: oracleA, position: 2, published_at: "2024-01-01", source: "wotc", comment: "older" },
        { oracle_id: oracleB, position: 0, published_at: "2025-02-07", source: "scryfall", comment: "only" },
      ]);
    } finally {
      connection.close();
    }
  });

  it("returns a downloaded card with no rulings as ready and empty", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const { client } = fixtureFetch([rulingLine(oracleA, "2025-02-07", "wotc", "only")]);
    await fetchRulings({ path, client, minimumRulings: 1 });
    expect(readRulings(path, oracleB)).toEqual({ state: "ready", updatedAt: bulkItem.updated_at, rulings: [] });
  });

  const refusedCases: Array<{
    name: string;
    lines: string[] | string;
    minimumRulings?: number;
    error: RegExp;
  }> = [
    { name: "bad JSON", lines: "{not json\n", minimumRulings: 1, error: /not valid JSON/ },
    {
      name: "unknown source",
      lines: [
        rulingLine(oracleA, "2025-02-07", "wotc", "old"),
        `${JSON.stringify({ object: "ruling", oracle_id: oracleA, source: "other", published_at: "2025-02-07", comment: "bad" })}\n`,
      ],
      minimumRulings: 1,
      error: /invalid/,
    },
    {
      name: "missing comment",
      lines: [
        rulingLine(oracleA, "2025-02-07", "wotc", "old"),
        `${JSON.stringify({ object: "ruling", oracle_id: oracleA, source: "wotc", published_at: "2025-02-07" })}\n`,
      ],
      minimumRulings: 1,
      error: /invalid/,
    },
    {
      name: "below the default minimum",
      lines: [rulingLine(oracleA, "2025-02-07", "wotc", "only")],
      error: /fewer than the required 40000/,
    },
  ];
  it.each(refusedCases)("refuses $name and keeps the old file readable", async ({ lines, minimumRulings, error }) => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const old = fixtureFetch([rulingLine(oracleA, "2024-01-01", "wotc", "old ruling")]);
    await fetchRulings({ path, client: old.client, minimumRulings: 1 });
    const bad = fixtureFetch(lines);
    await expect(
      fetchRulings({
        path,
        client: bad.client,
        ...(minimumRulings === undefined ? {} : { minimumRulings }),
      }),
    ).rejects.toThrow(error);
    expect(readRulings(path, oracleA)).toEqual({
      state: "ready",
      updatedAt: bulkItem.updated_at,
      rulings: [{ publishedAt: "2024-01-01", source: "wotc", comment: "old ruling" }],
    });
    expect(await readdir(root)).toEqual(["rulings.sqlite"]);
  });

  it("refuses a download below an explicit minimum and leaves no file", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const { client } = fixtureFetch([rulingLine(oracleA, "2025-02-07", "wotc", "only")]);
    await expect(fetchRulings({ path, client, minimumRulings: 2 })).rejects.toThrow(/fewer than the required 2/);
    expect(await readdir(root)).toEqual([]);
  });

  it("stops on abort and leaves no temporary file", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const controller = new AbortController();
    let started!: () => void;
    const began = new Promise<void>((resolve) => {
      started = resolve;
    });
    const fetchImpl = async (url: string, init?: RequestInit): Promise<Response> => {
      if (url === BULK_URL) {
        return Response.json({
          data: [
            {
              ...bulkItem,
              jsonl_download_uri: DATA_URL,
            },
          ],
        });
      }
      started();
      return new Promise<Response>((_resolve, reject) => {
        const abort = () => reject(init?.signal?.reason ?? new DOMException("Aborted", "AbortError"));
        if (init?.signal?.aborted) abort();
        else init?.signal?.addEventListener("abort", abort, { once: true });
      });
    };
    const client = new ScryfallClient({ fetch: fetchImpl, minimumIntervalMs: 0 });
    const pending = fetchRulings({ path, client, signal: controller.signal, minimumRulings: 1 });
    await began;
    controller.abort();
    await expect(pending).rejects.toThrow();
    expect(await readdir(root)).toEqual([]);
  });

  it("cleans temporary files and sidecars when the final replace fails", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const { client } = fixtureFetch([rulingLine(oracleA, "2025-02-07", "wotc", "only")]);
    await mkdir(path);
    await expect(fetchRulings({ path, client, minimumRulings: 1 })).rejects.toThrow();
    expect(await readdir(root)).toEqual(["rulings.sqlite"]);
  });

  it("replaces the file after a read has just finished", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const first = fixtureFetch([rulingLine(oracleA, "2024-01-01", "wotc", "first")]);
    await fetchRulings({ path, client: first.client, minimumRulings: 1 });
    expect(readRulings(path, oracleA)).toMatchObject({ state: "ready" });
    const second = fixtureFetch([rulingLine(oracleA, "2025-02-07", "scryfall", "second")]);
    await fetchRulings({ path, client: second.client, minimumRulings: 1 });
    expect(readRulings(path, oracleA)).toEqual({
      state: "ready",
      updatedAt: bulkItem.updated_at,
      rulings: [{ publishedAt: "2025-02-07", source: "scryfall", comment: "second" }],
    });
  });

  it("answers not-downloaded for a missing, damaged or wrong-version file", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    expect(readRulings(path, oracleA)).toEqual({ state: "not-downloaded" });
    await writeFile(path, "not a sqlite database");
    expect(readRulings(path, oracleA)).toEqual({ state: "not-downloaded" });
    await rm(path, { force: true });
    const { client } = fixtureFetch([rulingLine(oracleA, "2025-02-07", "wotc", "only")]);
    await fetchRulings({ path, client, minimumRulings: 1 });
    const connection = openDatabase(path);
    try {
      connection.sqlite.pragma("user_version = 2");
    } finally {
      connection.close();
    }
    expect(readRulings(path, oracleA)).toEqual({ state: "not-downloaded" });
  });

  it("uses the fetch seam with the Scryfall client", async () => {
    const root = await tempRoot();
    const path = join(root, "rulings.sqlite");
    const { fetchImpl } = fixtureFetch([rulingLine(oracleA, "2025-02-07", "wotc", "via fetch")]);
    const report = await fetchRulings({ path, fetch: fetchImpl, minimumRulings: 1 });
    expect(report.count).toBe(1);
    expect(readRulings(path, oracleA)).toEqual({
      state: "ready",
      updatedAt: bulkItem.updated_at,
      rulings: [{ publishedAt: "2025-02-07", source: "wotc", comment: "via fetch" }],
    });
  });
});
