import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openDatabase } from "@mtg-tool/data";
import { type Trade, tradeSchema } from "@mtg-tool/shared";
import { expect, it } from "vitest";
import { buildApp } from "./app.js";

it("guards trade writes and saves, lists, and deletes independently of the catalog", async ({ onTestFinished }) => {
  const directory = await mkdtemp(join(tmpdir(), "mtg-trades-"));
  const catalogDatabasePath = join(directory, "db.sqlite");
  let now = new Date("2026-12-29T10:00:00-05:00");
  const app = await buildApp({ catalogDatabasePath, serveWeb: false, imageCacheDirectory: false, now: () => now });
  onTestFinished(async () => {
    await app.close();
    await rm(directory, { recursive: true, force: true });
  });
  const base = "/api/trades";
  const { writeToken } = (await app.inject("/api/health")).json<{ writeToken: string }>();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  expect(
    (await app.inject({ method: "POST", url: base, headers: { origin: headers.origin }, payload: {} })).statusCode,
  ).toBe(403);
  const create = async (name: string) => {
    const response = await app.inject({ method: "POST", url: base, headers, payload: {} });
    expect(response.statusCode, response.body).toBe(201);
    const trade = tradeSchema.parse(response.json());
    expect(trade).toMatchObject({
      name,
      revision: 0,
      give: { rows: [], cashCents: null },
      get: { rows: [], cashCents: null },
    });
    return trade;
  };
  const first = await create("Trade 1");
  const second = await create("Trade 2");
  const firstUrl = `${base}/${first.id}`;
  expect((await app.inject(firstUrl)).json()).toEqual(first);
  expect((await app.inject(base)).json().trades.map((trade: Trade) => trade.id)).toEqual([first.id, second.id].sort());
  const payload = {
    expectedRevision: 0,
    name: "Fixture Swap",
    give: {
      rows: [
        {
          printingId: "20000000-0000-4000-8000-000000000001",
          finish: "etched",
          quantity: 4,
          customPriceCents: null,
          cardName: "Snapshot Card",
          setCode: "tst",
          collectorNumber: "1",
        },
      ],
      cashCents: 100,
    },
    get: { rows: [], cashCents: null },
  };
  now = new Date("2026-12-29T10:01:00-05:00");
  const saved = await app.inject({ method: "PUT", url: firstUrl, headers, payload });
  expect(saved.statusCode, saved.body).toBe(200);
  expect(saved.json()).toEqual({
    ...first,
    revision: 1,
    updatedAt: now.toISOString(),
    name: payload.name,
    give: payload.give,
    get: payload.get,
  });
  const stale = await app.inject({ method: "PUT", url: firstUrl, headers, payload: { ...payload, name: "Stale" } });
  expect(stale.statusCode, stale.body).toBe(409);
  expect((await app.inject(firstUrl)).json()).toEqual(saved.json());
  expect((await app.inject(base)).json().trades[0]).toMatchObject({ id: first.id, giveCount: 4, getCount: 0 });

  const db = openDatabase(catalogDatabasePath);
  try {
    db.sqlite.prepare("UPDATE trades SET sides_json='{}' WHERE id=?").run(first.id);
  } finally {
    db.close();
  }
  expect((await app.inject(base)).json().trades[0]).toMatchObject({
    id: first.id,
    name: payload.name,
    giveCount: 0,
    getCount: 0,
  });
  const damaged = await app.inject(firstUrl);
  expect(damaged.statusCode).toBe(409);
  expect(damaged.json().error).toContain("damaged");
  expect((await app.inject({ method: "DELETE", url: firstUrl, headers, payload: {} })).statusCode).toBe(204);
  expect((await app.inject(firstUrl)).statusCode).toBe(404);
  const third = await create("Trade 1");
  expect(second.id).not.toBe(third.id);
});
