import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DeckBoard, DeckDocument } from "@mtg-tool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../app.js";

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;

afterEach(async () => {
  await app?.close();
  vi.unstubAllGlobals();
  if (directory) await rm(directory, { recursive: true, force: true });
});

async function setup(cache: "present" | "missing" | "invalid", format?: "no-format") {
  directory = await mkdtemp(join(tmpdir(), "mtg-deck-bracket-"));
  if (cache === "present") {
    const cards = JSON.parse(
      await readFile(new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url), "utf8"),
    );
    await writeFile(join(directory, "cards.json"), JSON.stringify(cards));
  } else if (cache === "invalid") {
    await writeFile(join(directory, "cards.json"), "{}");
  }
  app = await buildApp({
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: directory,
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  const created = await app.inject({
    method: "POST",
    url: "/api/decks",
    headers,
    payload: { title: "Bracket", format },
  });
  expect(created.statusCode, created.body).toBe(201);
  const { document } = created.json<{ document: DeckDocument }>();
  return { document, headers, bracketUrl: `/api/decks/${document.deckId}/bracket` };
}

const deckEntry = (board: DeckBoard, name: string, quantity = 1) => ({
  entryId: randomUUID(),
  name,
  board,
  quantity,
  identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
  printing: { state: "unlocked" },
});

async function saveEntries(
  deckId: string,
  headers: Record<string, string>,
  expectedActiveVersionId: string,
  entries: ReturnType<typeof deckEntry>[],
) {
  const active = (await app.inject(`/api/decks/${deckId}`)).json<{ document: DeckDocument }>().document;
  const saved = await app.inject({
    method: "POST",
    url: `/api/decks/${deckId}/versions`,
    headers,
    payload: {
      expectedActiveVersionId,
      document: { ...active, version: { ...active.version, entries } },
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  return saved.json<{ document: DeckDocument }>().document;
}

const COMBO_REPLY = {
  results: {
    identity: "WUBG",
    included: [
      {
        id: "fixture-combo",
        uses: [{ card: { name: "Sol Ring" } }, { card: { name: "Counterspell" } }],
        produces: [{ feature: { name: "Infinite mana" } }],
        bracketTag: "E",
      },
    ],
    almostIncluded: [],
  },
};
const BRACKET_REPLY = {
  bracketTag: "E",
  cards: ["Atraxa, Grand Unifier", "Sol Ring", "Counterspell"].map((name) => ({
    card: { name },
    quantity: 1,
    gameChanger: false,
    massLandDenial: false,
    extraTurn: false,
    banned: false,
  })),
  combos: [],
};

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });

function stubSpellbook(comboReply: () => Response, bracketReply: () => Response) {
  const fetch = vi.fn(async (input: string | URL | Request) =>
    String(input).includes("find-my-combos") ? comboReply() : bracketReply(),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

it("projects the bracket floors, a known Game Changer and the unchecked combo rule", async () => {
  const { document, headers, bracketUrl } = await setup("present");
  const entry = (board: DeckBoard, name: string, quantity = 1) => ({
    entryId: randomUUID(),
    name,
    board,
    quantity,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
    printing: { state: "unlocked" },
  });
  const saved = await app.inject({
    method: "POST",
    url: `/api/decks/${document.deckId}/versions`,
    headers,
    payload: {
      expectedActiveVersionId: document.version.versionId,
      document: {
        ...document,
        version: {
          ...document.version,
          entries: [entry("commander", "Atraxa, Grand Unifier"), entry("mainboard", "Fierce Guardianship")],
        },
      },
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const response = await app.inject(bracketUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const result = response.json();
  expect(result.status).toBe("ok");
  expect(result.bracket.gameChangers).toContainEqual({ name: "Fierce Guardianship", quantity: 1 });
  expect(result.bracket.countCards).toMatchObject({ fastMana: [], tutors: [] });
  const levelOne = result.bracket.levels.find((level: { number: number }) => level.number === 1);
  const gameChangers = levelOne.rules.find((rule: { id: string }) => rule.id === "game_changers");
  const combos = levelOne.rules.find((rule: { id: string }) => rule.id === "two_card_combos");
  expect(gameChangers.status).not.toBe("within_cap");
  expect(combos.status).toBe("unknown");
  expect(result.bracket.verdict.status === "unknown" || result.bracket.unknowns.length > 0).toBe(true);
  expect(result.bracket.basis).toContain("static rule checks");
  // #1099: a firm number and a win turn even though the combo rule is unchecked.
  expect(result.bracket.firm.bracket).toBe(3); // one Game Changer breaks brackets 1 and 2
  expect(result.bracket.firm.confidence).not.toBe("high");
  expect(result.bracket.rulesVersion).toBe("wotc-brackets-2026-12-14");
  expect(result.bracket.winTurn).toMatchObject({ model: "win-turn-v1", turn: expect.any(Number) });
  expect(result.bracket.levels).toContainEqual(expect.objectContaining({ number: 1 }));
  expect(result.bracket.sources).toContainEqual(expect.objectContaining({ name: expect.any(String) }));
  expect(result.pins).toMatchObject({
    kit: { libSha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
    cardData: { sha256: expect.stringMatching(/^sha256:[a-f0-9]{64}$/) },
    profile: { id: "commander" },
  });
  const stale = await app.inject(`${bracketUrl}?versionId=${document.version.versionId}`);
  expect(stale.statusCode, stale.body).toBe(409);
  const invalid = await app.inject(`${bracketUrl}?versionId=invalid`);
  expect(invalid.statusCode, invalid.body).toBe(400);
  const unknown = await app.inject(`/api/decks/${randomUUID()}/bracket`);
  expect(unknown.statusCode, unknown.body).toBe(404);
  const remote = await app.inject({ url: bracketUrl, headers: { origin: "https://example.com" } });
  expect(remote.statusCode, remote.body).toBe(403);
});

it("refreshes a changed list once, fills the cache and flags its combos", async () => {
  const context = await setup("present");
  const { deckId } = context.document;
  const entries = () => [
    deckEntry("commander", "Atraxa, Grand Unifier"),
    deckEntry("mainboard", "Sol Ring"),
    deckEntry("mainboard", "Counterspell"),
  ];
  const first = await saveEntries(deckId, context.headers, context.document.version.versionId, entries());
  const fetch = stubSpellbook(
    () => json(COMBO_REPLY),
    () => json(BRACKET_REPLY),
  );
  const url = `/api/decks/${deckId}/bracket/refresh`;
  const refresh = (versionId: string) =>
    app.inject({ method: "POST", url, headers: context.headers, payload: { versionId } });

  const response = await refresh(first.version.versionId);
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json();
  expect(result.status).toBe("ok");
  expect(result.bracket.twoCardComboCount).toBe(1);
  expect(result.bracket.extraTurnCount).toBe(0);
  expect(result.bracket.countCards).toMatchObject({ fastMana: ["Sol Ring"], tutors: [] });
  expect(result.bracket.countCards?.combos).toEqual(expect.arrayContaining(["Sol Ring", "Counterspell"]));
  expect(result.bracket.combos).toEqual([{ cards: ["Sol Ring", "Counterspell"], result: "endless mana" }]);
  expect(fetch).toHaveBeenCalledTimes(2);
  const cache = JSON.parse(await readFile(join(directory, "spellbook-brackets.json"), "utf8"));
  expect(Object.keys(cache.entries)).toHaveLength(1);

  // The same list is fresh: opening it again makes no outbound call.
  expect((await refresh(first.version.versionId)).statusCode).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(2);

  // A changed list is a new cache key and refetches.
  const changed = await saveEntries(deckId, context.headers, first.version.versionId, [
    ...entries(),
    deckEntry("mainboard", "Fierce Guardianship"),
  ]);
  expect((await refresh(changed.version.versionId)).statusCode).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(4);
});

it("keeps the cache untouched and the combo rule unchecked when Spellbook fails", async () => {
  const context = await setup("present");
  const { deckId } = context.document;
  const saved = await saveEntries(deckId, context.headers, context.document.version.versionId, [
    deckEntry("commander", "Atraxa, Grand Unifier"),
    deckEntry("mainboard", "Fierce Guardianship"),
  ]);
  const fetch = vi.fn(async () => {
    throw new Error("offline");
  });
  vi.stubGlobal("fetch", fetch);
  const url = `/api/decks/${deckId}/bracket/refresh`;
  const refresh = () =>
    app.inject({ method: "POST", url, headers: context.headers, payload: { versionId: saved.version.versionId } });

  const response = await refresh();
  expect(response.statusCode, response.body).toBe(200);
  const result = response.json();
  expect(result.status).toBe("ok");
  expect(result.bracket.twoCardComboCount).toBeUndefined();
  const levelOne = result.bracket.levels.find((level: { number: number }) => level.number === 1);
  const comboRule = levelOne?.rules.find((rule: { id: string }) => rule.id === "two_card_combos");
  expect(comboRule?.status).toBe("unknown");
  await expect(readFile(join(directory, "spellbook-brackets.json"))).rejects.toMatchObject({ code: "ENOENT" });

  // A failed list waits an hour before another outbound attempt.
  expect((await refresh()).statusCode).toBe(200);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("reports a missing cache", async () => {
  const { bracketUrl } = await setup("missing");
  const response = await app.inject(bracketUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ status: "missing-card-cache" });
});
it("reports an unsupported format even without card data", async () => {
  const { bracketUrl } = await setup("missing", "no-format");
  const response = await app.inject(bracketUrl);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toMatchObject({ status: "unsupported-profile" });
});

it("returns an unavailable response if the cache cannot be read", async () => {
  const { bracketUrl } = await setup("invalid");
  const response = await app.inject(bracketUrl);
  expect(response.statusCode, response.body).toBe(503);
  expect(response.json()).toEqual({ error: "Deck bracket could not be calculated." });
});

describe("no stored bracket target (#1098)", () => {
  const read = async (deckId: string) =>
    (await app.inject(`/api/decks/${deckId}`)).json<{ document: DeckDocument }>().document;

  it("refuses a save that carries a bracket target and saves nothing", async () => {
    const { document, headers } = await setup("present");
    expect(document.version.preferences).not.toHaveProperty("bracketTarget");
    const response = await app.inject({
      method: "POST",
      url: `/api/decks/${document.deckId}/versions`,
      headers,
      payload: {
        expectedActiveVersionId: document.version.versionId,
        document: {
          ...document,
          version: {
            ...document.version,
            preferences: { ...document.version.preferences, bracketTarget: { state: "set", value: 4 } },
          },
        },
      },
    });
    expect(response.statusCode, response.body).toBe(400);
    expect((await read(document.deckId)).version.versionId).toBe(document.version.versionId);
  });

  it("keeps the estimate read-only", async () => {
    const context = await setup("missing");
    const before = await read(context.document.deckId);
    const estimate = await app.inject(context.bracketUrl);
    expect(estimate.json()).toEqual({ status: "missing-card-cache" });
    expect(await read(context.document.deckId)).toEqual(before);
  });
});
