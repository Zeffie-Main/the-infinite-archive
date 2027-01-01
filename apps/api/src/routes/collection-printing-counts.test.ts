// The picker's owned counts sum lots across binders by exact printing and finish.
// Lots are authored stand-ins: the aggregation and request validation are under test.
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import type { DatabaseConnection } from "@mtg-tool/data";

const lots = vi.hoisted(() => ({ current: [] as unknown[] }));
const reads = vi.hoisted(() => ({ lots: 0, holders: 0 }));
const holders = new Map<string, unknown>([
  ["a", { kind: "binder", collectionId: "70000000-0000-4000-8000-000000000001", displayName: "Binder A" }],
  ["b", { kind: "binder", collectionId: "70000000-0000-4000-8000-000000000002", displayName: "Binder B" }],
  ["gone", "retired"],
]);
vi.mock("@mtg-tool/data", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@mtg-tool/data")>()),
  getCurrentCollectionLots: () => {
    reads.lots += 1;
    return lots.current;
  },
  readCollectionHolders: () => {
    reads.holders += 1;
    return holders;
  },
}));
const { registerCollectionRoutes } = await import("./collection.js");

const card = "40000000-0000-4000-8000-0000000000a1";
const other = "40000000-0000-4000-8000-0000000000b1";
const p1 = "50000000-0000-4000-8000-0000000000a1";
const p2 = "50000000-0000-4000-8000-0000000000a2";
const lot = (oracleId: string, printingId: string, finish: string, quantity: number, sourceNamespace = "a") => ({
  oracleId,
  printingId,
  finish,
  quantity,
  sourceNamespace,
});

const held = (source: string, quantity: number) => ({ ...(holders.get(source) as object), quantity });

async function get(url: string) {
  const app = Fastify({ logger: false });
  registerCollectionRoutes(app, { catalog: {} as DatabaseConnection, now: () => new Date() });
  await app.ready();
  const response = await app.inject({ url });
  await app.close();
  return response;
}

afterEach(() => {
  lots.current = [];
});

it("sums per printing and finish across binders and leaves other cards out", async () => {
  lots.current = [
    lot(card, p1, "foil", 1),
    lot(card, p1, "nonfoil", 2),
    lot(card, p1, "nonfoil", 3, "b"),
    lot(card, p1, "nonfoil", 4, "b"),
    lot(card, p2, "nonfoil", 1, "unnamed"),
    lot(card, p2, "nonfoil", 8, "gone"),
    lot(other, "50000000-0000-4000-8000-0000000000b1", "foil", 9),
  ];
  const body = (await get(`/api/collection/printing-counts?oracleId=${card}`)).json() as {
    counts: unknown[];
  };
  expect(body.counts).toHaveLength(3);
  expect(body.counts).toEqual(
    expect.arrayContaining([
      { printingId: p1, finish: "foil", quantity: 1, holders: [held("a", 1)] },
      { printingId: p1, finish: "nonfoil", quantity: 9, holders: [held("a", 2), held("b", 7)] },
      {
        printingId: p2,
        finish: "nonfoil",
        quantity: 1,
        holders: [{ kind: "binder", collectionId: null, displayName: null, quantity: 1 }],
      },
    ]),
  );
});

it("returns no counts for an empty collection and rejects a missing oracleId", async () => {
  expect((await get(`/api/collection/printing-counts?oracleId=${card}`)).json()).toEqual({ counts: [] });
  expect((await get("/api/collection/printing-counts")).statusCode).toBe(400);
  expect((await get(`/api/collection/printing-counts?oracleIds=${card}`)).json()).toEqual({
    results: [{ oracleId: card, counts: [] }],
  });
});

it("aggregates a requested batch in order in one pass, including empty rows", async () => {
  const missing = "40000000-0000-4000-8000-0000000000c1";
  lots.current = [
    lot(card, p1, "foil", 1),
    lot(card, p1, "nonfoil", 2),
    lot(card, p1, "nonfoil", 3, "b"),
    lot(card, p2, "nonfoil", 1, "unnamed"),
    lot(card, p2, "nonfoil", 8, "gone"),
    lot(other, p2, "foil", 4, "b"),
    lot(other, p2, "foil", 2, "gone"),
  ];
  const before = { ...reads };
  const response = await get(`/api/collection/printing-counts?oracleIds=${card},${missing},${other}`);
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    results: [
      {
        oracleId: card,
        counts: [
          { printingId: p1, finish: "foil", quantity: 1, holders: [held("a", 1)] },
          { printingId: p1, finish: "nonfoil", quantity: 5, holders: [held("a", 2), held("b", 3)] },
          {
            printingId: p2,
            finish: "nonfoil",
            quantity: 1,
            holders: [{ kind: "binder", collectionId: null, displayName: null, quantity: 1 }],
          },
        ],
      },
      { oracleId: missing, counts: [] },
      { oracleId: other, counts: [{ printingId: p2, finish: "foil", quantity: 4, holders: [held("b", 4)] }] },
    ],
  });
  expect(reads).toEqual({ holders: before.holders + 1, lots: before.lots + 1 });
});

it("rejects malformed, repeated, mixed and overlong batches", async () => {
  const ids = Array.from({ length: 8 }, (_, index) => `40000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`);
  for (const url of [
    `/api/collection/printing-counts?oracleId=${card}&oracleId=${other}`,
    "/api/collection/printing-counts?oracleIds=",
    "/api/collection/printing-counts?oracleIds=not-a-uuid",
    `/api/collection/printing-counts?oracleIds=${card},`,
    `/api/collection/printing-counts?oracleIds=${card},${card}`,
    `/api/collection/printing-counts?oracleIds=${card.toUpperCase()},${card}`,
    `/api/collection/printing-counts?oracleId=${card}&oracleIds=${card}`,
    `/api/collection/printing-counts?oracleIds=${[...ids, card].join(",")}`,
    `/api/collection/printing-counts?oracleIds=${"x".repeat(296)}`,
    `/api/collection/printing-counts?oracleIds=${card}&oracleIds=${other}`,
  ]) {
    expect((await get(url)).statusCode, url).toBe(400);
  }
  const eight = await get(`/api/collection/printing-counts?oracleIds=${ids.join(",")}`);
  expect(eight.statusCode).toBe(200);
  expect((eight.json() as { results: unknown[] }).results).toHaveLength(8);
});
