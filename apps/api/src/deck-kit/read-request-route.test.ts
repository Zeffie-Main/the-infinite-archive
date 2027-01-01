import { copyFile, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDatabase, openDatabase } from "@mtg-tool/data";
import { type DeckKitReadRequestResult, deckKitReadRequestResultSchema, normalizeCatalogName } from "@mtg-tool/shared";
import { afterEach, expect, it } from "vitest";
import { buildApp } from "../app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  await app?.close();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const kitFixture = new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url);
const snapshotId = "20000000-0000-4000-8000-000000000001";
const ATRAXA_ORACLE = "00000000-0000-0000-0000-000000000004";

async function setup(options: { cards?: boolean } = {}) {
  directory = await mkdtemp(join(tmpdir(), "mtg-read-request-"));
  const database = join(directory, "catalog.sqlite");
  const catalog = openDatabase(database);
  try {
    migrateDatabase(catalog);
    catalog.sqlite.exec(`
      INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        retrieved_at, content_sha256, source_schema, status) VALUES ('${snapshotId}', 'scryfall', 'all_cards',
        '2026-09-12T12:00:00.000Z', 'known', '2026-09-12T12:01:00.000Z', '${"a".repeat(64)}', 'fixture', 'active');
    `);
    if (options.cards !== false) {
      await copyFile(kitFixture, join(directory, "cards.json"));
      const cards = JSON.parse(await readFile(kitFixture, "utf8")) as { oracle_id: string; name: string }[];
      for (const card of cards) {
        catalog.sqlite
          .prepare(`
          INSERT INTO oracle_cards (oracle_id, name, layout, color_identity_json, schema_version, source_snapshot_id)
          VALUES (?, ?, 'normal', '[]', 1, ?)
        `)
          .run(card.oracle_id, card.name, snapshotId);
        catalog.sqlite
          .prepare(`
          INSERT INTO oracle_name_aliases (oracle_id, alias_kind, face_index, name, normalized_name, source_snapshot_id)
          VALUES (?, 'primary', -1, ?, ?, ?)
        `)
          .run(card.oracle_id, card.name, normalizeCatalogName(card.name), snapshotId);
      }
    }
  } finally {
    catalog.close();
  }
  app = await buildApp({
    catalogDatabasePath: database,
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: directory,
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  return {
    headers,
    post: (payload: unknown, requestHeaders: Record<string, string> = headers) =>
      app.inject({
        method: "POST",
        url: "/api/deck-kit/read-request",
        headers: requestHeaders,
        payload: payload as object,
      }),
  };
}

function parseResult(body: string): DeckKitReadRequestResult {
  return deckKitReadRequestResultSchema.parse(JSON.parse(body));
}

it("refuses a read request without the write token", async () => {
  const { post, headers } = await setup();
  const response = await post(
    { text: "Build a deck around Atraxa, Grand Unifier for $50 total", openDeck: false },
    { origin: headers.origin },
  );
  expect(response.statusCode, response.body).toBe(403);
});

it("reads a ready build request with its commander, budget and bracket", async () => {
  const { post } = await setup();
  const response = await post({
    text: "Build a deck around Atraxa, Grand Unifier for $50 total at bracket 2",
    openDeck: false,
  });
  expect(response.statusCode, response.body).toBe(200);
  const result = parseResult(response.body);
  expect(result).toEqual({
    status: "ready",
    request: {
      deck: "new",
      commanders: [{ name: "Atraxa, Grand Unifier", oracleId: ATRAXA_ORACLE }],
      pool: "any",
      bracket: 2,
      maxTotal: 50,
      maxPerCard: null,
      themes: [],
      avoid: [],
      keep: [],
      exclude: [],
      noGos: [],
      minLands: null,
      maxLands: null,
      maxAverageManaValue: null,
      onlyTypes: [],
      leaveOutTypes: [],
      rarities: [],
      amounts: [],
    },
  });
});

it("takes $50 for a new deck as its total", async () => {
  const { post } = await setup();
  const response = await post({ text: "Build a deck around Atraxa, Grand Unifier for $50", openDeck: false });
  expect(response.statusCode, response.body).toBe(200);
  expect(parseResult(response.body)).toMatchObject({
    status: "ready",
    request: { deck: "new", maxTotal: 50, maxPerCard: null },
  });
});

it("asks total or per-card for $50 on the open deck and each choice sentence reads back ready with that limit", async () => {
  const { post } = await setup();
  const question = await post({ text: "Build this for $50", openDeck: true });
  expect(question.statusCode, question.body).toBe(200);
  const first = parseResult(question.body);
  expect(first.status).toBe("question");
  if (first.status !== "question") throw new Error(question.body);
  expect(first.questions).toHaveLength(1);
  expect(first.questions[0]).toEqual({
    message: "Is $50 for the whole deck or for each card?",
    choices: [
      { label: "Whole deck", text: "Build this deck for $50 total" },
      { label: "Each card", text: "Build this deck for $50 per card" },
    ],
  });
  for (const [index, expected] of [
    [0, { maxTotal: 50, maxPerCard: null }],
    [1, { maxTotal: null, maxPerCard: 50 }],
  ] as const) {
    const choice = first.questions[0]?.choices[index];
    const reread = await post({ text: choice?.text, openDeck: true });
    expect(reread.statusCode, reread.body).toBe(200);
    const result = parseResult(reread.body);
    expect(result.status).toBe("ready");
    if (result.status !== "ready") throw new Error(reread.body);
    expect(result.request.maxTotal, `choice ${index}`).toBe(expected.maxTotal);
    expect(result.request.maxPerCard, `choice ${index}`).toBe(expected.maxPerCard);
  }
});

it("asks the collection wording for $50 and keeps the collection pool", async () => {
  const { post } = await setup();
  const question = await post({
    text: "Build a deck from my collection around Atraxa, Grand Unifier for $50",
    openDeck: false,
  });
  expect(question.statusCode, question.body).toBe(200);
  const result = parseResult(question.body);
  expect(result.status).toBe("question");
  if (result.status !== "question") throw new Error(question.body);
  expect(result.questions[0]).toEqual({
    message: "Is $50 for all the new cards or for each card?",
    choices: [
      {
        label: "All new cards",
        text: "Build a deck using my collection around Atraxa, Grand Unifier for $50 total",
      },
      {
        label: "Each card",
        text: "Build a deck using my collection around Atraxa, Grand Unifier for $50 per card",
      },
    ],
  });
  const reread = await post({
    text: "Build a deck using my collection around Atraxa, Grand Unifier for $50 total",
    openDeck: false,
  });
  const ready = parseResult(reread.body);
  expect(ready.status).toBe("ready");
  if (ready.status !== "ready") throw new Error(reread.body);
  expect(ready.request.pool).toBe("collection");
  expect(ready.request.maxTotal).toBe(50);
});

it("refuses a file path before reading", async () => {
  const { post } = await setup();
  const response = await post({ text: "build a deck from C:\\secret.csv", openDeck: false });
  expect(response.statusCode, response.body).toBe(200);
  expect(parseResult(response.body)).toEqual({
    status: "question",
    questions: [
      {
        message: "I can't use files here. Name a commander, or open the deck you want to build.",
        choices: [],
      },
    ],
  });
});

it("reads Build this for $50 on an open deck as the $50 question and the choice as deck open", async () => {
  const { post } = await setup();
  const question = await post({ text: "Build this for $50", openDeck: true });
  expect(question.statusCode, question.body).toBe(200);
  const result = parseResult(question.body);
  expect(result).toEqual({
    status: "question",
    questions: [
      {
        message: "Is $50 for the whole deck or for each card?",
        choices: [
          { label: "Whole deck", text: "Build this deck for $50 total" },
          { label: "Each card", text: "Build this deck for $50 per card" },
        ],
      },
    ],
  });
  const reread = await post({ text: "Build this deck for $50 total", openDeck: true });
  const ready = parseResult(reread.body);
  expect(ready.status).toBe("ready");
  if (ready.status !== "ready") throw new Error(reread.body);
  expect(ready.request).toMatchObject({ deck: "open", commanders: [], maxTotal: 50, maxPerCard: null });
});

it("reads a creature-only build request", async () => {
  const { post } = await setup();
  const response = await post({
    text: "Build a deck around Atraxa, Grand Unifier only creatures",
    openDeck: false,
  });
  expect(response.statusCode, response.body).toBe(200);
  expect(parseResult(response.body)).toMatchObject({
    status: "ready",
    request: { onlyTypes: ["creature"] },
  });
});

it.each([
  ["between 36 and 38 lands", { minLands: 36, maxLands: 38 }],
  ["a low curve", { maxAverageManaValue: 2.5 }],
  ["avg cmc 2.8", { maxAverageManaValue: 2.8 }],
  ["no planeswalkers and artifacts", { leaveOutTypes: ["planeswalker", "artifact"] }],
  ["no mythics", { rarities: ["common", "uncommon", "rare", "special", "bonus"] }],
  ["only commons and uncommons", { rarities: ["common", "uncommon"] }],
])("reads the build wish %s", async (wish, expected) => {
  const { post } = await setup();
  const response = await post({ text: `Build a deck around Atraxa, Grand Unifier with ${wish}`, openDeck: false });
  expect(response.statusCode, response.body).toBe(200);
  expect(parseResult(response.body)).toMatchObject({ status: "ready", request: expected });
});

it.each([
  ["cards printed before 2000", "I can't use print dates yet. Leave it out and ask again."],
  ["exact mana value 3", "I can't use exact mana values yet. Leave it out and ask again."],
  ["no lands", "A Commander deck needs lands. How many do you want?"],
  ["51 lands", "A Commander deck needs between 20 and 50 lands. How many do you want?"],
  ["avg cmc 6", "Which average mana value do you want, between 1.5 and 5?"],
])("asks a specific question for %s", async (wish, message) => {
  const { post } = await setup();
  const response = await post({ text: `Build a deck around Atraxa, Grand Unifier with ${wish}`, openDeck: false });
  expect(response.statusCode, response.body).toBe(200);
  expect(parseResult(response.body)).toEqual({ status: "question", questions: [{ message, choices: [] }] });
});

it.each([
  ["some rare cards", "Do you want only rares?", ["Only rares"]],
  [
    "no planeswalkers, artifacts",
    "Do you want to leave out artifacts too?",
    ["No planeswalkers or artifacts", "No planeswalkers"],
  ],
])("offers buttons that settle %s", async (wish, message, labels) => {
  const { post } = await setup();
  const response = await post({ text: `Build a deck around Atraxa, Grand Unifier with ${wish}`, openDeck: false });
  const result = parseResult(response.body);
  if (result.status !== "question") throw new Error(response.body);
  expect(result.questions).toMatchObject([{ message, choices: labels.map((label) => ({ label })) }]);
  for (const { text } of result.questions[0]?.choices ?? []) {
    expect(parseResult((await post({ text, openDeck: false })).body).status).toBe("ready");
  }
});

it("accepts 500 characters after trimming and rejects 501 with 400", async () => {
  const { post } = await setup();
  const tooLong = await post({ text: "x".repeat(501), openDeck: false });
  expect(tooLong.statusCode, tooLong.body).toBe(400);
  const trimmed = await post({ text: "  Build a deck around Atraxa, Grand Unifier  ", openDeck: false });
  expect(trimmed.statusCode, trimmed.body).toBe(200);
  expect(parseResult(trimmed.body).status).toBe("ready");
});

it("reports a missing card cache without reading", async () => {
  const { post } = await setup({ cards: false });
  const response = await post({ text: "Build a deck around Atraxa, Grand Unifier", openDeck: false });
  expect(response.statusCode, response.body).toBe(200);
  expect(parseResult(response.body)).toEqual({ status: "missing-card-cache" });
});
