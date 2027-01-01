import { randomUUID } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rm, stat, unlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { evaluateCommanderDeckValidation, openDatabase } from "@mtg-tool/data";
import type { DeckBoard, DeckDocument } from "@mtg-tool/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { analyzeDeck } from "../../../../packages/deck-kit/lib/analysis.mjs";
import { loadCards, loadOracleTags } from "../../../../packages/deck-kit/lib/data.mjs";
import { parseDeckText, resolveDeck } from "../../../../packages/deck-kit/lib/deck.mjs";
import { COMMANDER_PROFILE } from "../../../../packages/deck-kit/lib/format-profile.mjs";
import { loadForgeLists } from "../../../../packages/deck-kit/lib/forge-lists.mjs";
import { buildApp } from "../app.js";
import {
  bracketForList,
  cardDataIdentity,
  kitLibSha256,
  manaLedgerForList,
  refreshBracketForList,
  spellbookCacheIdentity,
} from "./analyze.js";

vi.mock("@mtg-tool/data", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@mtg-tool/data")>();
  return { ...actual, evaluateCommanderDeckValidation: vi.fn(actual.evaluateCommanderDeckValidation) };
});

vi.mock("./analyze.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./analyze.js")>();
  return {
    ...actual,
    manaLedgerForList: vi.fn(actual.manaLedgerForList),
    bracketForList: vi.fn(actual.bracketForList),
    refreshBracketForList: vi.fn(actual.refreshBracketForList),
    kitLibSha256: vi.fn(actual.kitLibSha256),
  };
});

let app: Awaited<ReturnType<typeof buildApp>>;
let directory: string;
beforeEach(() => vi.clearAllMocks());
afterEach(async () => {
  await app?.close();
  vi.unstubAllGlobals();
  if (directory) await rm(directory, { recursive: true, force: true });
});

const entries = (): ReturnType<typeof entry>[] => [
  entry("commander", "Atraxa, Grand Unifier"),
  entry("mainboard", "Sol Ring"),
  entry("mainboard", "Counterspell"),
  entry("mainboard", "Plains", 8),
];
function entry(board: DeckBoard, name: string, quantity = 1) {
  return {
    entryId: randomUUID(),
    board,
    name,
    quantity,
    identity: { state: "unknown", unresolvedId: randomUUID(), reason: "not-provided" },
    printing: { state: "unlocked" },
  };
}

async function openApp(cardDataDir = directory) {
  app = await buildApp({
    catalogDatabasePath: join(directory, "catalog.sqlite"),
    serveWeb: false,
    imageCacheDirectory: false,
    deckKitCardDataDir: cardDataDir,
  });
  const { writeToken } = (await app.inject("/api/health")).json();
  const headers = { origin: "http://127.0.0.1:4310", "x-mtg-tool-write-token": writeToken };
  return headers;
}

async function setup(deckEntries = entries(), options: { cards?: unknown[]; files?: Record<string, unknown> } = {}) {
  directory = await mkdtemp(join(tmpdir(), "mtg-analysis-cache-"));
  if (options.cards) await writeFile(join(directory, "cards.json"), JSON.stringify(options.cards));
  else
    await copyFile(
      new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url),
      join(directory, "cards.json"),
    );
  for (const [file, content] of Object.entries(options.files ?? {}))
    await writeFile(join(directory, file), typeof content === "string" ? content : JSON.stringify(content));
  const headers = await openApp();
  const created = await app.inject({ method: "POST", url: "/api/decks", headers, payload: { title: "Cache" } });
  expect(created.statusCode, created.body).toBe(201);
  const document = created.json<{ document: DeckDocument }>().document;
  const saved = await app.inject({
    method: "POST",
    url: `/api/decks/${document.deckId}/versions`,
    headers,
    payload: {
      expectedActiveVersionId: document.version.versionId,
      document: { ...document, version: { ...document.version, entries: deckEntries } },
    },
  });
  expect(saved.statusCode, saved.body).toBe(200);
  const current = saved.json<{ document: DeckDocument }>().document;
  return {
    headers,
    document: current,
    emptyVersionId: document.version.versionId,
    validationUrl: `/api/decks/${document.deckId}/validation`,
    manaUrl: `/api/decks/${document.deckId}/mana`,
    bracketUrl: `/api/decks/${document.deckId}/bracket`,
    bracketRefreshUrl: `/api/decks/${document.deckId}/bracket/refresh`,
  };
}

it("returns exact, repeatable draw odds for the requested saved version", async () => {
  const { document, emptyVersionId } = await setup([
    entry("commander", "Atraxa, Grand Unifier"),
    entry("mainboard", "Plains", 5),
    entry("mainboard", "Sol Ring", 35),
    entry("sideboard", "Unresolved Sideboard Card"),
  ]);
  const path = `/api/decks/${document.deckId}`;
  const query = `?versionId=${document.version.versionId}`;
  const response = await app.inject(`${path}/draw-consistency${query}`);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  const result = response.json();
  expect((await app.inject(`${path}/draw-consistency${query}`)).json()).toEqual(result);
  expect(result).toMatchObject({
    state: "known",
    assumptions: expect.arrayContaining([expect.stringContaining("40-card library, 7-card opener")]),
    averageLandsInOpener: (7 * 5) / 40,
    commanderOnCurve: 0,
  });
  // Sum C(5,k) × C(35,n-k), for k=2..4 at n=7 and k=3..5 at n=10.
  expect(result.keepableOpener).toBeCloseTo(3_802_645 / 18_643_560, 12);
  expect(result.threeLandsByTurnThree).toBeCloseTo(75_685_632 / 847_660_528, 12);
  expect(result).not.toHaveProperty("rampByTurnThree");
  expect(result).not.toHaveProperty("twoRampByTurnThree");
  expect((await app.inject(`${path}/draw-consistency?versionId=${emptyVersionId}`)).json()).toEqual({
    state: "unknown",
  });
  expect((await app.inject(`${path}/draw-consistency?versionId=${randomUUID()}`)).statusCode).toBe(404);
  expect((await app.inject(`${path}/draw-consistency${query}&versionId=${emptyVersionId}`)).statusCode).toBe(400);
  expect((await app.inject({ url: `${path}/draw-consistency`, headers: { host: "example.com" } })).statusCode).toBe(
    403,
  );
  expect(
    (await app.inject({ url: `${path}/draw-consistency`, headers: { origin: "https://example.com" } })).statusCode,
  ).toBe(403);
});

it("returns an unknown draw result for an unresolved library card", async () => {
  const { document } = await setup([entry("mainboard", "Plains", 40), entry("mainboard", "Unresolved Library Card")]);
  const response = await app.inject(`/api/decks/${document.deckId}/draw-consistency`);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json()).toEqual({ state: "unknown" });
});

it("returns per-colour pips and sources plus tapped land counts for the saved version", async () => {
  const { document, emptyVersionId } = await setup([
    entry("commander", "Atraxa, Grand Unifier"),
    entry("mainboard", "Plains", 8),
    entry("mainboard", "Glacial Fortress", 2),
    entry("mainboard", "Arcane Signet"),
    entry("mainboard", "Sol Ring"),
    entry("mainboard", "Counterspell", 2),
  ]);
  const path = `/api/decks/${document.deckId}/mana-pips`;
  const query = `?versionId=${document.version.versionId}`;
  const response = await app.inject(`${path}${query}`);
  expect(response.statusCode, response.body).toBe(200);
  expect(response.headers["cache-control"]).toBe("no-store");
  expect(response.json()).toEqual({
    state: "known",
    // Atraxa adds W/B/G, two Counterspells add four blue pips.
    pips: { W: 1, U: 4, B: 1, R: 0, G: 1 },
    hybridPips: [],
    phyrexianPips: { W: 0, U: 0, B: 0, R: 0, G: 0 },
    // Atraxa's identity is WBG: Glacial Fortress's blue and Arcane Signet's colours are filtered to it.
    sources: { W: 11, U: 0, B: 1, R: 0, G: 1 },
    lands: { untapped: 8, tapped: 0, conditional: 2, unknown: 0 },
    notCounted: { count: 0, names: [] },
  });
  expect((await app.inject(`${path}?versionId=${emptyVersionId}`)).json()).toEqual({ state: "unknown" });
  expect((await app.inject(`${path}?versionId=${randomUUID()}`)).statusCode).toBe(404);
  expect((await app.inject(`${path}${query}&versionId=${emptyVersionId}`)).statusCode).toBe(400);
  expect((await app.inject({ url: path, headers: { host: "example.com" } })).statusCode).toBe(403);
  expect((await app.inject({ url: path, headers: { origin: "https://example.com" } })).statusCode).toBe(403);
});

const COMBO_REPLY = { results: { identity: "WUBG", included: [], almostIncluded: [] } };
function bracketReply() {
  return {
    bracketTag: "C",
    cards: entries().map((deckEntry) => ({
      card: { name: deckEntry.name },
      quantity: 1,
      gameChanger: false,
      massLandDenial: false,
      extraTurn: false,
      banned: false,
    })),
    combos: [],
  };
}

function stubSpellbook() {
  const fetch = vi.fn(
    async (input: string | URL | Request) =>
      new Response(JSON.stringify(String(input).includes("find-my-combos") ? COMBO_REPLY : bracketReply()), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

async function refresh(context: Awaited<ReturnType<typeof setup>>, refreshSpellbook = true) {
  const response = await app.inject({
    method: "POST",
    url: context.bracketRefreshUrl,
    headers: context.headers,
    payload: { versionId: context.document.version.versionId, refreshSpellbook },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response;
}

describe("build analysis result cache (#1330)", () => {
  it("serves the same mana version from the cache with identical bytes", async () => {
    const context = await setup();
    const first = await app.inject(context.manaUrl);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toMatchObject({ status: "ok" });
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(1);
    const second = await app.inject(context.manaUrl);
    expect(second.statusCode, second.body).toBe(200);
    expect(second.body).toBe(first.body);
    expect(second.headers["cache-control"]).toBe("no-store");
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(1);
  });

  it("recomputes mana for a new version and a changed catalog identity", async () => {
    const context = await setup();
    expect((await app.inject(context.manaUrl)).statusCode).toBe(200);
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(1);

    const appended = await app.inject({
      method: "POST",
      url: `/api/decks/${context.document.deckId}/versions`,
      headers: context.headers,
      payload: {
        expectedActiveVersionId: context.document.version.versionId,
        document: {
          ...context.document,
          version: {
            ...context.document.version,
            entries: [...context.document.version.entries, entry("mainboard", "Arcane Signet")],
          },
        },
      },
    });
    expect(appended.statusCode, appended.body).toBe(200);
    expect((await app.inject(context.manaUrl)).statusCode).toBe(200);
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(2);

    const catalog = openDatabase(join(directory, "catalog.sqlite"));
    try {
      catalog.sqlite
        .prepare(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
          provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
          VALUES (?, 'scryfall', 'oracle_cards', '2026-09-13T12:00:00.000Z', 'known', NULL,
            '2026-09-13T12:01:00.000Z', ?, 'fixture', 'active')`)
        .run("30000000-0000-4000-8000-000000000002", "b".repeat(64));
    } finally {
      catalog.close();
    }
    expect((await app.inject(context.manaUrl)).statusCode).toBe(200);
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(3);
  });

  it("recomputes mana when the card data changes", async () => {
    const context = await setup();
    expect((await app.inject(context.manaUrl)).statusCode).toBe(200);
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(1);
    const before = await cardDataIdentity(directory);
    const file = join(directory, "cards.json");
    await writeFile(file, `${await readFile(file, "utf8")}\n`);
    const touched = new Date(Date.now() + 60_000);
    await utimes(file, touched, touched);
    expect(await cardDataIdentity(directory)).not.toBe(before);
    expect((await app.inject(context.manaUrl)).statusCode).toBe(200);
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(2);
  });

  it("does not cache a failed mana computation", async () => {
    const context = await setup();
    vi.mocked(manaLedgerForList).mockRejectedValueOnce(new Error("mana failed"));
    const failed = await app.inject(context.manaUrl);
    expect(failed.statusCode).toBe(503);
    const recovered = await app.inject(context.manaUrl);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(recovered.json()).toMatchObject({ status: "ok" });
    expect(vi.mocked(manaLedgerForList)).toHaveBeenCalledTimes(2);
  });

  it("serves a checked bracket from the cache with identical bytes until the Spellbook cache changes", async () => {
    const context = await setup();
    const fetch = stubSpellbook();
    const refreshed = await refresh(context);
    expect(refreshed.json().bracket.verdict.status).toBe("known");
    // The refresh computes through the kit's own function, not this route's import.
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(0);

    // The refresh's checked result fills the entry the next read uses.
    await app.close();
    context.headers = await openApp();
    const first = await app.inject(context.bracketUrl);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual(refreshed.json());
    expect(first.headers["cache-control"]).toBe("no-store");
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(0);

    expect((await refresh(context)).json()).toEqual(refreshed.json());
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(refreshBracketForList).toHaveBeenCalledTimes(1);

    const cacheFile = join(directory, "spellbook-brackets.json");
    const before = await spellbookCacheIdentity(directory);
    const cached = JSON.parse(await readFile(cacheFile, "utf8"));
    await writeFile(cacheFile, JSON.stringify(cached));
    const touched = new Date(Date.now() + 60_000);
    await utimes(cacheFile, touched, touched);
    expect(await spellbookCacheIdentity(directory)).not.toBe(before);
    expect((await app.inject(context.bracketUrl)).json()).toEqual({ ...first.json(), identityStale: true });
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(0);
    expect((await refresh(context, false)).json()).not.toHaveProperty("identityStale");
    expect((await app.inject(context.bracketUrl)).json()).not.toHaveProperty("identityStale");
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);
  });

  it("marks a stored bracket stale when the cEDH signal changes or expires", async () => {
    const context = await setup();
    await refresh(context, false);
    const file = join(directory, "cedh-signal.json");
    const now = new Date().toISOString();
    await writeFile(
      file,
      JSON.stringify({
        staples: ["a"],
        threshold: 0.2,
        source: "TopDeck.gg",
        date: now,
        built_at: now,
        training_dates: { topdeck: now },
      }),
    );
    expect((await app.inject(context.bracketUrl)).json().identityStale).toBe(true);
    await refresh(context, false);
    expect((await app.inject(context.bracketUrl)).json()).not.toHaveProperty("identityStale");
    const old = "2000-01-01T00:00:00Z";
    await writeFile(
      file,
      JSON.stringify({
        staples: ["a"],
        threshold: 0.2,
        source: "TopDeck.gg",
        date: old,
        built_at: old,
        training_dates: { topdeck: old },
      }),
    );
    expect((await app.inject(context.bracketUrl)).json().identityStale).toBe(true);
  });
  it("only persists an unchecked bracket on the guarded POST", async () => {
    const context = await setup();
    const first = await app.inject(context.bracketUrl);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().bracket.verdict.status).toBe("unknown");
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);
    expect(first.json().needsStore).toBe(true);
    expect((await app.inject(context.bracketUrl)).json().needsStore).toBe(true);
    const saved = await refresh(context, false);
    expect(saved.json().bracket.verdict.status).toBe("unknown");
    expect(saved.json()).not.toHaveProperty("needsStore");
    expect((await app.inject(context.bracketUrl)).json()).toEqual(saved.json());
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);
  });

  it("does not cache a failed bracket computation", async () => {
    const context = await setup();
    vi.mocked(bracketForList).mockRejectedValueOnce(new Error("bracket failed"));
    const failed = await app.inject(context.bracketUrl);
    expect(failed.statusCode).toBe(503);
    const recovered = await app.inject(context.bracketUrl);
    expect(recovered.statusCode, recovered.body).toBe(200);
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(2);
  });

  it("marks a stored bracket stale when the kit lib identity changes", async () => {
    const context = await setup();
    vi.mocked(kitLibSha256).mockResolvedValueOnce(`sha256:${"a".repeat(64)}`);
    await refresh(context, false);
    vi.mocked(bracketForList).mockClear();
    await app.close();
    context.headers = await openApp();

    const stale = await app.inject(context.bracketUrl);
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().identityStale).toBe(true);
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(0);

    const refreshed = await refresh(context, false);
    expect(refreshed.json()).not.toHaveProperty("identityStale");
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);

    const updated = await app.inject(context.bracketUrl);
    expect(updated.json()).toEqual(refreshed.json());
    expect(updated.json()).not.toHaveProperty("identityStale");
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);
  });
});

const WRECKER = "Forge Listed Wrecker";
const forgeLists = (massLandDenial: string[]) => ({
  source: "authored fixture",
  forge_build: "test",
  game_changers: [],
  mass_land_denial: massLandDenial,
  extra_turns: [],
  chained_extra_turns: [],
  combos: [],
});
const oracleTags = () => ({
  source: "authored fixture",
  updated_at: "2026-01-01T00:00:00Z",
  tags: { "mass-land-denial": [] },
});
function wreckerCard() {
  return {
    oracle_id: "00000000-0000-0000-0000-0000000000ab",
    name: WRECKER,
    mana_cost: "{2}",
    cmc: 2,
    type_line: "Artifact",
    oracle_text: "Scry 1.",
    colors: [],
    color_identity: [],
    keywords: [],
    legalities: { commander: "legal" },
    game_changer: false,
  };
}
async function authoredCards() {
  const cards = JSON.parse(
    await readFile(new URL("../../../../packages/deck-kit/test/fixtures/cards.json", import.meta.url), "utf8"),
  ) as Record<string, unknown>[];
  cards.push(wreckerCard());
  return cards;
}
const wreckerEntries = () => [
  entry("commander", "Atraxa, Grand Unifier"),
  entry("mainboard", "Sol Ring"),
  entry("mainboard", "Counterspell"),
  entry("mainboard", WRECKER),
];

type RuleProjection = { id: string; label: string; status: string; detail: string; source?: string };
type LevelProjection = { number: number; status: string; rules: RuleProjection[] };
type BracketResult = {
  identityStale?: boolean;
  bracket: {
    levels: LevelProjection[];
    low: number;
    high: number;
    firm: unknown;
    massLandDenialCount?: number;
  };
};
const ruleOf = (result: BracketResult, levelNumber: number, id: string) =>
  result.bracket.levels.find((level) => level.number === levelNumber)?.rules.find((rule) => rule.id === id);

function storedRow(context: Awaited<ReturnType<typeof setup>>) {
  let row: unknown;
  withCatalog(({ sqlite }) => {
    row = sqlite
      .prepare("SELECT * FROM deck_version_checks WHERE deck_id = ? AND version_id = ?")
      .get(context.document.deckId, context.document.version.versionId);
  });
  return row;
}

describe("local bracket evidence (#1787)", () => {
  it("uses the same Forge lists and oracle tags as the kit at brackets 3, 4 and 5", async () => {
    const context = await setup(wreckerEntries(), {
      cards: await authoredCards(),
      files: { "forge-lists.json": forgeLists([WRECKER]), "oracle-tags.json": oracleTags() },
    });
    const savedResponse = await refresh(context, false);
    const saved = savedResponse.json() as BracketResult;
    const direct = await app.inject(context.bracketUrl);
    expect(direct.json()).toEqual(saved);
    expect(ruleOf(saved, 3, "mass_land_denial")?.status).toBe("flagged");
    expect(ruleOf(saved, 4, "mass_land_denial")?.status).toBe("flagged");
    expect(ruleOf(saved, 5, "mass_land_denial")?.status).toBe("unrestricted");

    const text = ["Commander", "1 Atraxa, Grand Unifier", "Deck", "1 Sol Ring", "1 Counterspell", `1 ${WRECKER}`].join(
      "\n",
    );
    const deck = resolveDeck(parseDeckText(text), await loadCards(directory));
    const kit = analyzeDeck(deck, {
      tags: await loadOracleTags(directory),
      forgeLists: loadForgeLists(directory),
      profile: COMMANDER_PROFILE,
      speed: false,
    }) as unknown as {
      bracket: {
        brackets: { number: number; status: string; rules: RuleProjection[] }[];
        counts: { massLandDenial?: number };
        estimate: { low: number; high: number; firm: unknown };
      };
    };
    const pickRule = ({ id, label, status, detail, source }: RuleProjection) => ({
      id,
      label,
      status,
      detail,
      ...(source ? { source } : {}),
    });
    const levels = [3, 4, 5];
    expect(
      saved.bracket.levels
        .filter(({ number }) => levels.includes(number))
        .map(({ number, status, rules }) => ({
          number,
          status,
          rules: rules.map(pickRule),
        })),
    ).toEqual(
      levels.map((number) => {
        const level = kit.bracket.brackets.find((candidate) => candidate.number === number);
        if (!level) throw new Error(`kit is missing bracket ${number}`);
        return { number, status: level.status, rules: level.rules.map(pickRule) };
      }),
    );
    expect(saved.bracket.massLandDenialCount).toBe(kit.bracket.counts.massLandDenial);
    expect(saved.bracket.low).toBe(kit.bracket.estimate.low);
    expect(saved.bracket.high).toBe(kit.bracket.estimate.high);
    expect(saved.bracket.firm).toEqual(kit.bracket.estimate.firm);
  });

  it.each(["oracle-tags.json", "forge-lists.json"] as const)(
    "marks the stored bracket stale for changed, same-size or removed %s",
    async (file) => {
      const context = await setup(entries(), {
        files: { "oracle-tags.json": oracleTags(), "forge-lists.json": forgeLists([]) },
      });
      const storedValidation = await validate(context);
      await refresh(context, false);
      const filePath = join(directory, file);
      const original = await readFile(filePath);
      const originalText = original.toString("utf8");
      const originalStats = await stat(filePath);
      const sameSize =
        file === "oracle-tags.json"
          ? originalText.replace("2026-01-01", "2026-01-02")
          : originalText.replace('"test"', '"tEst"');
      expect(sameSize).not.toBe(originalText);
      expect(Buffer.byteLength(sameSize)).toBe(original.length);

      const mutations: (() => Promise<void>)[] = [
        () => writeFile(filePath, `${originalText}\n`),
        async () => {
          await writeFile(filePath, sameSize);
          await utimes(filePath, originalStats.atime, originalStats.mtime);
        },
        () => unlink(filePath),
      ];
      for (const [index, mutate] of mutations.entries()) {
        await mutate();
        const callsBeforeStale = vi.mocked(bracketForList).mock.calls.length;
        const stale = await app.inject(context.bracketUrl);
        expect(stale.statusCode, stale.body).toBe(200);
        expect(stale.json().identityStale, `mutation ${index}`).toBe(true);
        expect(vi.mocked(bracketForList).mock.calls.length).toBe(callsBeforeStale);
        const staleValidation = await app.inject(context.validationUrl);
        expect(staleValidation.json()).toEqual(storedValidation);
        expect(staleValidation.json()).not.toHaveProperty("identityStale");

        const refreshed = await refresh(context, false);
        expect(refreshed.json()).not.toHaveProperty("identityStale");
        expect(vi.mocked(bracketForList).mock.calls.length).toBe(callsBeforeStale + 1);
        const callsAfterRefresh = vi.mocked(bracketForList).mock.calls.length;
        const fresh = await app.inject(context.bracketUrl);
        expect(fresh.statusCode, fresh.body).toBe(200);
        expect(fresh.json()).toEqual(refreshed.json());
        expect(fresh.json()).not.toHaveProperty("identityStale");
        expect(vi.mocked(bracketForList).mock.calls.length).toBe(callsAfterRefresh);

        if (index < mutations.length - 1) {
          await writeFile(filePath, original);
          await utimes(filePath, originalStats.atime, originalStats.mtime);
          await refresh(context, false);
        }
      }
    },
  );

  it("does not upgrade a Forge-only mass land denial restriction when the Forge file is removed", async () => {
    const context = await setup(wreckerEntries(), {
      cards: await authoredCards(),
      files: { "forge-lists.json": forgeLists([WRECKER]) },
    });
    const flagged = (await refresh(context, false)).json() as BracketResult;
    expect(ruleOf(flagged, 3, "mass_land_denial")?.status).toBe("flagged");
    await unlink(join(directory, "forge-lists.json"));
    const missing = (await refresh(context, false)).json() as BracketResult;
    expect(ruleOf(missing, 3, "mass_land_denial")?.status).toBe("unknown");
    expect(ruleOf(missing, 4, "mass_land_denial")?.status).toBe("unknown");
    expect(missing.bracket.massLandDenialCount).toBeUndefined();
  });

  it.each(["oracle-tags.json", "forge-lists.json"] as const)(
    "returns 503 for a corrupt %s, keeps the stored row and still opens the deck",
    async (file) => {
      const context = await setup(wreckerEntries(), {
        cards: await authoredCards(),
        files: { "forge-lists.json": forgeLists([WRECKER]), "oracle-tags.json": oracleTags() },
      });
      await refresh(context, false);
      const before = storedRow(context);
      expect(before).toBeTruthy();
      await writeFile(join(directory, file), "{ not json");
      const failed = await app.inject({
        method: "POST",
        url: context.bracketRefreshUrl,
        headers: context.headers,
        payload: { versionId: context.document.version.versionId, refreshSpellbook: false },
      });
      expect(failed.statusCode, failed.body).toBe(503);
      expect(failed.json()).toEqual({ error: "Deck bracket could not be calculated." });
      expect(storedRow(context)).toEqual(before);

      const deck = await app.inject(`/api/decks/${context.document.deckId}`);
      expect(deck.statusCode, deck.body).toBe(200);
      expect(deck.json().document.checks.bracket).toMatchObject({ status: "ok", identityStale: true });
      const stored = await app.inject(context.bracketUrl);
      expect(stored.statusCode, stored.body).toBe(200);
      expect(stored.json().identityStale).toBe(true);
    },
  );

  it("keeps results separate per data root and reuses a saved result after restart", async () => {
    const cards = await authoredCards();
    const context = await setup(wreckerEntries(), {
      cards,
      files: { "forge-lists.json": forgeLists([WRECKER]), "oracle-tags.json": oracleTags() },
    });
    const saved = (await refresh(context, false)).json() as BracketResult;
    expect(ruleOf(saved, 3, "mass_land_denial")?.status).toBe("flagged");

    await app.close();
    context.headers = await openApp();
    vi.mocked(bracketForList).mockClear();
    const restarted = await app.inject(context.bracketUrl);
    expect(restarted.statusCode, restarted.body).toBe(200);
    expect(restarted.json()).toEqual(saved);
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(0);

    const otherRoot = join(directory, "other-root");
    await mkdir(otherRoot);
    await writeFile(join(otherRoot, "cards.json"), JSON.stringify(cards));
    await writeFile(join(otherRoot, "oracle-tags.json"), JSON.stringify(oracleTags()));
    await writeFile(join(otherRoot, "forge-lists.json"), JSON.stringify(forgeLists([])));
    await app.close();
    context.headers = await openApp(otherRoot);
    const stale = await app.inject(context.bracketUrl);
    expect(stale.statusCode, stale.body).toBe(200);
    expect(stale.json().identityStale).toBe(true);
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(0);

    const refreshed = await refresh(context, false);
    expect(refreshed.json()).not.toHaveProperty("identityStale");
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);
    const other = refreshed.json() as BracketResult;
    expect(ruleOf(other, 3, "mass_land_denial")?.status).not.toBe(ruleOf(saved, 3, "mass_land_denial")?.status);

    await app.close();
    context.headers = await openApp(otherRoot);
    const reused = await app.inject(context.bracketUrl);
    expect(reused.json()).toEqual(other);
    expect(vi.mocked(bracketForList)).toHaveBeenCalledTimes(1);
  });
});

function withCatalog(callback: (connection: ReturnType<typeof openDatabase>) => void) {
  const connection = openDatabase(join(directory, "catalog.sqlite"));
  try {
    callback(connection);
  } finally {
    connection.close();
  }
}

async function validate(context: Awaited<ReturnType<typeof setup>>) {
  const response = await app.inject({
    method: "POST",
    url: context.validationUrl,
    headers: context.headers,
    payload: { versionId: context.document.version.versionId },
  });
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

describe("stored deck version checks", () => {
  it("stores only on a guarded request, survives API restart, and keeps history until deletion", async () => {
    const context = await setup();
    const { document } = context;
    const versionId = document.version.versionId;
    expect((await app.inject(context.validationUrl)).json()).toEqual({ state: "not-validated" });
    expect((await app.inject({ method: "POST", url: context.validationUrl, payload: { versionId } })).statusCode).toBe(
      403,
    );
    expect(vi.mocked(evaluateCommanderDeckValidation)).not.toHaveBeenCalled();
    const saved = await validate(context);
    expect(saved).toMatchObject({ state: "evaluated", validatedAt: expect.any(String) });
    await refresh(context, false);
    await app.close();
    context.headers = await openApp();
    expect((await app.inject(context.validationUrl)).json()).toEqual(saved);
    expect(vi.mocked(evaluateCommanderDeckValidation)).toHaveBeenCalledTimes(1);
    const list = async () => (await app.inject("/api/decks")).json().decks[0].validation;
    expect(await list()).toEqual({ versionId, state: saved.result.state });

    const appended = await app.inject({
      method: "POST",
      url: `/api/decks/${document.deckId}/versions`,
      headers: context.headers,
      payload: {
        expectedActiveVersionId: versionId,
        document: {
          ...document,
          version: { ...document.version, entries: [...document.version.entries, entry("mainboard", "Plains")] },
        },
      },
    });
    expect(appended.statusCode, appended.body).toBe(200);
    expect((await app.inject(context.validationUrl)).json()).toEqual({ state: "not-validated" });
    expect(await list()).toBeNull();
    expect((await app.inject(`${context.validationUrl}?versionId=${versionId}`)).json()).toEqual(saved);
    withCatalog(({ sqlite }) => {
      expect(sqlite.prepare("SELECT version_id FROM deck_version_checks").pluck().all()).toEqual([versionId]);
    });

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/decks/${document.deckId}`,
      headers: context.headers,
      payload: { expectedActiveVersionId: appended.json().document.version.versionId },
    });
    expect(deleted.statusCode, deleted.body).toBe(204);
    withCatalog(({ sqlite }) => {
      expect(sqlite.prepare("SELECT COUNT(*) FROM deck_version_checks").pluck().get()).toBe(0);
    });
  });

  it("returns stale validation from storage until a guarded validation replaces it", async () => {
    const context = await setup();
    const saved = await validate(context);
    withCatalog(({ sqlite }) => {
      sqlite
        .prepare(`INSERT INTO source_snapshots (id, provider, feed, provider_updated_at, provider_updated_state,
        provider_updated_reason, retrieved_at, content_sha256, source_schema, status)
        VALUES (?, 'scryfall', 'oracle_cards', '2026-09-13T12:00:00.000Z', 'known', NULL,
          '2026-09-13T12:01:00.000Z', ?, 'fixture', 'active')`)
        .run(randomUUID(), "b".repeat(64));
    });
    expect((await app.inject(context.validationUrl)).json()).toEqual({ ...saved, identityStale: true });
    expect(vi.mocked(evaluateCommanderDeckValidation)).toHaveBeenCalledTimes(1);
    const fresh = await validate(context);
    expect((await app.inject(context.validationUrl)).json()).toEqual(fresh);
    expect(fresh).not.toHaveProperty("identityStale");
  });

  it("ignores corrupt results and returns computed results when persistence fails", async () => {
    const context = await setup();
    await validate(context);
    await refresh(context, false);
    withCatalog(({ sqlite }) => {
      sqlite.exec("UPDATE deck_version_checks SET validation_json='{', bracket_json='{}'");
      sqlite.exec(`CREATE TRIGGER reject_check BEFORE UPDATE ON deck_version_checks
        BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END`);
    });
    expect((await app.inject(context.validationUrl)).json()).toEqual({ state: "not-validated" });
    expect((await app.inject(context.bracketUrl)).json()).toMatchObject({ status: "ok", needsStore: true });
    expect(await validate(context)).toMatchObject({ state: "evaluated" });
    expect((await refresh(context, false)).json()).toMatchObject({ status: "ok", needsStore: true });
    expect((await app.inject(context.validationUrl)).json()).toEqual({ state: "not-validated" });
    withCatalog(({ sqlite }) => sqlite.exec("DROP TRIGGER reject_check"));
    const validation = await validate(context);
    const bracket = await refresh(context, false);
    expect((await app.inject(context.validationUrl)).json()).toEqual(validation);
    expect((await app.inject(context.bracketUrl)).json()).toEqual(bracket.json());
  });
});
