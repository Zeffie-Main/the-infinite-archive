import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { fetchRulings, ScryfallClient } from "@mtg-tool/data";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "./app.js";

const ORACLE = "10000000-0000-4000-8000-000000000001";
const OTHER_ORACLE = "10000000-0000-4000-8000-000000000002";
const UPDATED_AT = "2026-12-29T17:00:34.236-05:00";
const DATA_URL = "https://fixture.test/rulings.jsonl.gz";
const headers = { host: "127.0.0.1:4310" };
const app = { current: undefined as Awaited<ReturnType<typeof buildApp>> | undefined };
let directory: string | undefined;

afterEach(async () => {
  await app.current?.close();
  app.current = undefined;
  if (directory) await rm(directory, { recursive: true, force: true });
  directory = undefined;
});

function fixtureFetch(lines: string[]) {
  const compressed = gzipSync(Buffer.from(`${lines.join("\n")}\n`, "utf8"));
  return new ScryfallClient({
    minimumIntervalMs: 0,
    fetch: async (url: string) => {
      if (url === "https://api.scryfall.com/bulk-data") {
        return Response.json({
          data: [
            {
              id: "00000000-0000-4000-8000-000000000010",
              type: "rulings",
              name: "Rulings",
              updated_at: UPDATED_AT,
              jsonl_download_uri: DATA_URL,
              compressed_size: compressed.byteLength,
            },
          ],
        });
      }
      if (url === DATA_URL) return new Response(compressed);
      throw new Error(`unexpected fetch ${url}`);
    },
  });
}

async function start(rulingsPath?: string) {
  directory = await mkdtemp(join(tmpdir(), "mtg-tool-rulings-route-"));
  const path = rulingsPath ?? join(directory, "rulings.sqlite");
  app.current = await buildApp({
    serveWeb: false,
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    rulingsPath: path,
    imageCacheDirectory: false,
    catalogWorkingDirectory: join(directory, "ingestion"),
  });
  return path;
}

it("answers ready with the card's rulings and the file date", async () => {
  const path = await start();
  await fetchRulings({
    path,
    minimumRulings: 1,
    client: fixtureFetch([
      JSON.stringify({
        object: "ruling",
        oracle_id: ORACLE,
        source: "wotc",
        published_at: "2025-02-07",
        comment: "Newest ruling.",
      }),
      JSON.stringify({
        object: "ruling",
        oracle_id: ORACLE,
        source: "scryfall",
        published_at: "2024-01-01",
        comment: "Older note.",
      }),
    ]),
  });
  const response = await app.current!.inject({
    method: "GET",
    url: `/api/cards/${ORACLE}/rulings`,
    headers,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({
    state: "ready",
    updatedAt: UPDATED_AT,
    rulings: [
      { publishedAt: "2025-02-07", source: "wotc", comment: "Newest ruling." },
      { publishedAt: "2024-01-01", source: "scryfall", comment: "Older note." },
    ],
  });
});

it("answers ready with no rulings for a card without them", async () => {
  const path = await start();
  await fetchRulings({
    path,
    minimumRulings: 1,
    client: fixtureFetch([
      JSON.stringify({
        object: "ruling",
        oracle_id: ORACLE,
        source: "wotc",
        published_at: "2025-02-07",
        comment: "Only ruling.",
      }),
    ]),
  });
  const response = await app.current!.inject({
    method: "GET",
    url: `/api/cards/${OTHER_ORACLE}/rulings`,
    headers,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ state: "ready", updatedAt: UPDATED_AT, rulings: [] });
});

it("answers not-downloaded when the file is missing or damaged", async () => {
  const path = await start();
  const missing = await app.current!.inject({ method: "GET", url: `/api/cards/${ORACLE}/rulings`, headers });
  expect(missing.statusCode, missing.body).toBe(200);
  expect(missing.json()).toEqual({ state: "not-downloaded" });
  await writeFile(path, "not a database");
  const damaged = await app.current!.inject({ method: "GET", url: `/api/cards/${ORACLE}/rulings`, headers });
  expect(damaged.statusCode, damaged.body).toBe(200);
  expect(damaged.json()).toEqual({ state: "not-downloaded" });
});

it("rejects an oracle id that is not a UUID", async () => {
  await start();
  const response = await app.current!.inject({ method: "GET", url: "/api/cards/not-a-uuid/rulings", headers });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json()).toEqual({ error: "Oracle ID must be a UUID" });
});
