import {
  DECK_TITLE_MAX_LENGTH,
  type DeckDocument,
  type DeckKitBuildRequest,
  type DeckKitReadRequestResult,
  deckDocumentSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerChat } from "./answer.js";
import type { ChatAnswer, ChatContext, ChatTableRow } from "./answer-types.js";
import { answerWish, buildReply, nameReply } from "./build-answers.js";
import { deckNames } from "./deck-names.js";
import { readChatText } from "./read-text.js";

const pending = vi.hoisted(() => ({ calls: [] as { deckId: string; request: DeckKitBuildRequest }[] }));
vi.mock("../decks/build/build-request.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../decks/build/build-request.js")>()),
  requestDeckBuild: (deckId: string, request: DeckKitBuildRequest) => {
    pending.calls.push({ deckId, request });
  },
}));

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";
const newDeckId = "10000000-0000-4000-8000-000000000002";
const atraxOracle = "00000000-0000-4000-8000-000000000004";
const partnerOracle = "00000000-0000-4000-8000-000000000005";
const islandOracle = "00000000-0000-4000-8000-000000000006";
const printingOne = "30000000-0000-4000-8000-000000000001";
const snapshot = "40000000-0000-4000-8000-000000000001";
const catalogReview = {
  version: 1,
  storeId: "60000000-0000-4000-8000-000000000001",
  generationId: "generation-one",
  dependencySetId: "60000000-0000-4000-8000-000000000002",
  activationSequence: "1",
  referenceEpoch: "2",
  gateRevision: "3",
  sourceSnapshotId: snapshot,
};
const match = (name: string, oracleId: string) => ({
  oracleId,
  canonicalName: name,
  matchedName: name,
  matchKind: "primary",
  sourceSnapshotId: snapshot,
  addPrinting: {
    printingId: printingOne,
    finish: "nonfoil",
    faceIndex: 0,
    imageSize: "normal",
    smallImage: false,
  },
});

const unknown = { state: "unknown", reason: "not-provided" };

function deckEntry(board: "commander" | "mainboard", name: string, oracleId: string, quantity = 1) {
  return {
    entryId: crypto.randomUUID(),
    board,
    quantity,
    name,
    identity: { state: "known", oracleId },
    printing: { state: "unlocked" },
  };
}

function deckDocument(
  options: {
    format?: DeckDocument["version"]["format"];
    title?: string;
    version?: string;
    commanders?: { name: string; oracleId: string }[];
    otherCards?: number;
  } = {},
): DeckDocument {
  const commanders = options.commanders ?? [{ name: "Atraxa, Grand Unifier", oracleId: atraxOracle }];
  const entries = [
    ...commanders.map((commander) => deckEntry("commander", commander.name, commander.oracleId)),
    ...(options.otherCards ? [deckEntry("mainboard", "Island", islandOracle, options.otherCards)] : []),
  ];
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-12-10T00:00:00Z",
    version: {
      versionId: options.version ?? versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-12-10T00:00:00Z",
      title: options.title ?? "Beginner Dragons",
      format: options.format ?? "commander-paper-multiplayer",
      notes: "",
      entries,
      preferences: {
        schemaVersion: 1,
        budget: unknown,
        collectionMode: unknown,
        availability: unknown,
        strategy: unknown,
        normalizedStrategyTags: unknown,
        powerIntent: unknown,
        complexity: unknown,
        proxies: unknown,
        infiniteCombos: unknown,
        tutors: unknown,
        reservedList: unknown,
        protectedCards: [],
        dislikedCards: [],
        printingChoices: {
          gameMedium: "paper",
          preferredLanguages: unknown,
          allowedFinishes: unknown,
          conditions: unknown,
        },
        socialPolicy: neutralSocialPolicy(),
      },
    },
  });
}

type Call = { url: string; method: string; body: unknown; writeToken: string | undefined };

function stubServer(options: {
  read: DeckKitReadRequestResult;
  decks?: (DeckDocument | undefined)[];
  searchMatches?: unknown[];
}) {
  const calls: Call[] = [];
  const decks = [...(options.decks ?? [])];
  vi.stubGlobal("window", { location: { hash: "" } });
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      const headers = init?.headers as Record<string, string> | undefined;
      calls.push({ url, method, body, writeToken: headers?.["x-mtg-tool-write-token"] });
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/deck-kit/read-request") return Response.json(options.read);
      if (parsed.pathname === "/api/cards/search") {
        return Response.json({ query: parsed.searchParams.get("q") ?? "", matches: options.searchMatches ?? [] });
      }
      if (method === "GET" && parsed.pathname === "/api/decks") {
        return Response.json({ decks: [], catalogReview });
      }
      if (method === "GET" && parsed.pathname === `/api/decks/${deckId}`) {
        const deck = decks.length > 1 ? decks.shift() : decks[0];
        if (!deck) return Response.json({ error: "Deck not found" }, { status: 404 });
        return Response.json({ document: deck });
      }
      if (method === "POST" && parsed.pathname === "/api/decks") {
        const bodyValue = body as { title: string; format: string; commanders: DeckDocument["version"]["entries"] };
        const created = deckDocumentSchema.parse({
          schemaVersion: 1,
          deckId: newDeckId,
          createdAt: "2026-12-10T00:00:00Z",
          version: {
            versionId: "20000000-0000-4000-8000-000000000002",
            revision: 1,
            previousVersionId: null,
            createdAt: "2026-12-10T00:00:00Z",
            title: bodyValue.title,
            format: bodyValue.format,
            notes: "",
            entries: bodyValue.commanders,
            preferences: {
              schemaVersion: 1,
              budget: unknown,
              collectionMode: unknown,
              availability: unknown,
              strategy: unknown,
              normalizedStrategyTags: unknown,
              powerIntent: unknown,
              complexity: unknown,
              proxies: unknown,
              infiniteCombos: unknown,
              tutors: unknown,
              reservedList: unknown,
              protectedCards: [],
              dislikedCards: [],
              printingChoices: {
                gameMedium: "paper",
                preferredLanguages: unknown,
                allowedFinishes: unknown,
                conditions: unknown,
              },
              socialPolicy: neutralSocialPolicy(),
            },
          },
        });
        return Response.json({ document: created }, { status: 201 });
      }
      throw new Error(`unexpected request ${method} ${url}`);
    }),
  );
  return calls;
}

const context = (overrides: Partial<ChatContext> = {}): ChatContext => ({
  place: null,
  cards: [],
  compared: null,
  signal: new AbortController().signal,
  writeToken: "token",
  deckEditor: null,
  ...overrides,
});

const send = (request: string, ctx = context(), title?: string) =>
  answerChat({ kind: "build", request, ...(title === undefined ? {} : { title }) }, ctx);

const readyRequest = (overrides: Partial<DeckKitBuildRequest> = {}): DeckKitBuildRequest => ({
  deck: "new",
  commanders: [{ name: "Atraxa, Grand Unifier", oracleId: atraxOracle }],
  pool: "any",
  bracket: 2,
  maxTotal: 50,
  maxPerCard: 2,
  themes: ["dragons"],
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
  ...overrides,
});

const ready = (request: DeckKitBuildRequest): DeckKitReadRequestResult => ({ status: "ready", request });

function reviewOf(answer: ChatAnswer) {
  const block = answer.blocks[0];
  if (block?.kind !== "review") throw new Error("expected a review block");
  return block;
}

const factMap = (facts: ChatTableRow[] | undefined) =>
  Object.fromEntries((facts ?? []).map((row) => [row.label, row.value]));

afterEach(() => {
  pending.calls = [];
  vi.unstubAllGlobals();
});

describe("build answers", () => {
  it("shows the missing card data message", async () => {
    const calls = stubServer({ read: { status: "missing-card-cache" } });
    expect(await send("Build a dragon deck")).toEqual({
      blocks: [
        {
          kind: "text",
          text: "The card data for building decks isn't here yet. In Settings, open Card updates and press Update now, then try again.",
        },
      ],
    });
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      url: "/api/deck-kit/read-request",
      method: "POST",
      body: { text: "Build a dragon deck", openDeck: false },
      writeToken: "token",
    });
  });

  it("shows each question with its choices and its choice intent", async () => {
    const calls = stubServer({
      read: {
        status: "question",
        questions: [
          {
            message: "Is $50 for the whole deck or for each card?",
            choices: [
              { label: "Whole deck", text: "Build a deck around Atraxa, Grand Unifier for $50 total" },
              { label: "Each card", text: "Build a deck around Atraxa, Grand Unifier for $50 per card" },
            ],
          },
          { message: "Which commander should the deck have?", choices: [] },
        ],
      },
    });
    expect(await send("Build a dragon deck")).toEqual({
      buildQuestions: expect.arrayContaining([
        expect.objectContaining({ message: "Is $50 for the whole deck or for each card?" }),
      ]),
      blocks: [
        { kind: "text", text: "Is $50 for the whole deck or for each card?" },
        {
          kind: "choices",
          choices: [
            {
              label: "Whole deck",
              intent: { kind: "build", request: "Build a deck around Atraxa, Grand Unifier for $50 total" },
            },
            {
              label: "Each card",
              intent: { kind: "build", request: "Build a deck around Atraxa, Grand Unifier for $50 per card" },
            },
          ],
        },
        { kind: "text", text: "Which commander should the deck have?" },
      ],
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["POST /api/deck-kit/read-request"]);
  });

  it("shows the $50 question for Build this for $50 and sends no write", async () => {
    const calls = stubServer({
      read: {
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
      },
    });
    const answer = await send("Build this for $50", {
      ...context(),
      place: { kind: "deck", deckId, unsaved: false },
    });
    expect(answer.blocks[0]).toEqual({ kind: "text", text: "Is $50 for the whole deck or for each card?" });
    expect(calls).toEqual([
      expect.objectContaining({
        url: "/api/deck-kit/read-request",
        method: "POST",
        body: { text: "Build this for $50", openDeck: true },
      }),
    ]);
  });

  it("stops a precon, an unsaved deck, a non-Commander deck and a deck with no commander", async () => {
    const calls = stubServer({
      read: ready(readyRequest({ deck: "open", commanders: [] })),
      decks: [deckDocument({ otherCards: 63 })],
    });
    const precon = await send("Fill this with dragons", {
      ...context(),
      place: { kind: "precon", preconId: "precon-one" },
    });
    expect(precon).toEqual({ blocks: [{ kind: "text", text: "Add this precon to your decks first." }] });
    expect(calls[0]).toMatchObject({ body: { text: "Fill this with dragons", openDeck: true } });

    const unsaved = await send("Fill this with dragons", {
      ...context(),
      place: { kind: "deck", deckId, unsaved: true },
    });
    expect(unsaved).toEqual({ blocks: [{ kind: "text", text: "Save this deck first, then ask again." }] });

    vi.unstubAllGlobals();
    const modernCalls = stubServer({
      read: ready(readyRequest({ deck: "open", commanders: [] })),
      decks: [deckDocument({ format: "modern-paper", otherCards: 1 })],
    });
    expect(
      await send("Fill this with dragons", { ...context(), place: { kind: "deck", deckId, unsaved: false } }),
    ).toEqual({
      blocks: [{ kind: "text", text: "I can only build Commander decks." }],
    });
    expect(modernCalls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /api/deck-kit/read-request",
      `GET /api/decks/${deckId}`,
    ]);

    vi.unstubAllGlobals();
    stubServer({
      read: ready(readyRequest({ deck: "open", commanders: [] })),
      decks: [deckDocument({ commanders: [], otherCards: 4 })],
    });
    expect(
      await send("Fill this with dragons", { ...context(), place: { kind: "deck", deckId, unsaved: false } }),
    ).toEqual({
      blocks: [{ kind: "text", text: "Add a commander to this deck first." }],
    });
  });

  it.each([
    [38, 38, "38"],
    [36, 38, "36 to 38"],
    [38, null, "at least 38"],
    [null, 36, "at most 36"],
  ])("reviews deck limits with a land wish of %s to %s", async (minLands, maxLands, lands) => {
    stubServer({
      read: ready(
        readyRequest({
          minLands,
          maxLands,
          maxAverageManaValue: 2.5,
          onlyTypes: ["creature"],
          leaveOutTypes: ["planeswalker", "artifact"],
          exclude: ["Armageddon"],
          rarities: ["common", "uncommon"],
        }),
      ),
    });
    const review = reviewOf(await send("Build a deck with limits", context(), "Limited deck"));
    expect(factMap(review.facts)).toMatchObject({
      Name: "Limited deck",
      Lands: lands,
      "Average mana value": "up to 2.5",
      Only: "creatures",
      "Leave out": "planeswalkers, artifacts, Armageddon",
      Rarity: "common, uncommon",
    });
  });

  it("reviews requested amount wishes as rows", async () => {
    stubServer({
      read: ready(
        readyRequest({
          typeAmounts: [
            { type: "creatures", min: 30 },
            { type: "spells", max: 28 },
          ],
          amounts: [
            { job: "ramp", min: 12 },
            { job: "draw", max: 3 },
            { job: "removal", min: 4, max: 6 },
            { job: "wipes", min: 10, max: 10 },
            { job: "tutors", max: 1 },
          ],
        }),
      ),
    });
    const review = reviewOf(await send("Build a deck with amounts", context(), "Amounts deck"));
    expect(factMap(review.facts)).toMatchObject({
      Name: "Amounts deck",
      Ramp: "at least 12",
      "Card draw": "at most 3",
      Removal: "4 to 6",
      "Board wipes": "10",
      Tutors: "at most 1",
      Creatures: "at least 30",
      "Instants and sorceries": "at most 28",
    });
  });

  it("reviews counterspell, mana rock and sac outlet amount wishes as rows", async () => {
    stubServer({
      read: ready(
        readyRequest({
          typeAmounts: [
            { type: "counterspells", min: 15 },
            { type: "mana-rocks", max: 3 },
            { type: "sac-outlets", min: 5, max: 5 },
          ],
        }),
      ),
    });
    const review = reviewOf(await send("Build a deck with card kinds", context(), "Card kinds deck"));
    expect(factMap(review.facts)).toMatchObject({
      Name: "Card kinds deck",
      Counterspells: "at least 15",
      "Mana rocks": "at most 3",
      "Sac outlets": "5",
    });
  });

  it("reviews a new deck with its facts and creates it on Build it", async () => {
    const calls = stubServer({
      read: ready(
        readyRequest({
          maxTotal: 1234.5,
          maxPerCard: 2,
          keep: ["Sol Ring"],
          exclude: ["Armageddon"],
          avoid: ["tokens"],
          noGos: ["two-card-combos"],
        }),
      ),
      searchMatches: [match("Atraxa, Grand Unifier", atraxOracle)],
    });
    const answer = await send("Build Atraxa, Grand Unifier for $50 total", context(), "Goblin Party");
    const review = reviewOf(answer);
    expect(review.title).toBe("What I understood");
    expect(review.confirm).toBe("Build it");
    expect(review.cancel).toEqual({ label: "Change something", text: "Build Atraxa, Grand Unifier for $50 total" });
    expect(review.rows).toEqual([]);
    expect(review.notes).toEqual(["This makes a new deck. The cards wait in Build mode until you press Save."]);
    expect(review.facts?.[0]).toEqual({ label: "Name", value: "Goblin Party" });
    expect(factMap(review.facts)).toEqual({
      Name: "Goblin Party",
      Commander: "Atraxa, Grand Unifier",
      Theme: "dragons",
      "Cards from": "Any card",
      Budget: "Up to $1,234.50 in total, basic lands not counted",
      "Per card": "Up to $2.00",
      Bracket: "2",
      "Must have": "Sol Ring",
      "Leave out": "Armageddon",
      Avoid: "tokens",
      "Not wanted": "two-card combos",
    });
    expect(review.facts?.[1]?.valueCard).toMatchObject({ oracleId: atraxOracle, name: "Atraxa, Grand Unifier" });
    expect(calls).toHaveLength(1);
    expect(pending.calls).toEqual([]);

    const result = await review.run();
    expect(window.location.hash).toBe(`#decks/${newDeckId}`);
    expect(pending.calls).toEqual([
      {
        deckId: newDeckId,
        request: readyRequest({
          maxTotal: 1234.5,
          maxPerCard: 2,
          keep: ["Sol Ring"],
          exclude: ["Armageddon"],
          avoid: ["tokens"],
          noGos: ["two-card-combos"],
        }),
      },
    ]);
    expect(result).toEqual({
      blocks: [
        {
          kind: "text",
          text: "Made “Goblin Party”. I'm building it now. The new cards wait in Build mode until you press Save.",
        },
        { kind: "link", label: "Open deck", hash: `#decks/${newDeckId}` },
      ],
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /api/deck-kit/read-request",
      expect.stringMatching(/^GET \/api\/cards\/search\?/),
      "GET /api/decks",
      "POST /api/decks",
    ]);
    const create = calls.at(-1)!;
    expect(create.body).toEqual({
      title: "Goblin Party",
      format: "commander-paper-multiplayer",
      expectedCatalogReview: catalogReview,
      commanders: [
        expect.objectContaining({
          board: "commander",
          quantity: 1,
          name: "Atraxa, Grand Unifier",
          identity: { state: "known", oracleId: atraxOracle },
          printing: { state: "printing", printingId: printingOne, finish: { state: "exact", value: "nonfoil" } },
        }),
      ],
    });
  });

  it("asks for the deck name with the suggested title button and writes nothing yet", async () => {
    const calls = stubServer({ read: ready(readyRequest()) });
    expect(await send("Build a dragon deck", context())).toEqual({
      blocks: [
        {
          kind: "text",
          text: "What should the deck be called? Select a name below, or type your own in the chat box.",
        },
        {
          kind: "choices",
          choices: [
            ...["Atraxa, Grand Unifier", "Atraxa's Hoard", "Fire and Wings"].map((name) => ({
              label: name,
              intent: { kind: "build", request: "Build a dragon deck", title: name },
            })),
          ],
        },
      ],
      nameQuestion: {
        request: "Build a dragon deck",
        suggested: "Atraxa, Grand Unifier",
        names: ["Atraxa, Grand Unifier", "Atraxa's Hoard", "Fire and Wings"],
      },
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["POST /api/deck-kit/read-request"]);
    expect(pending.calls).toEqual([]);
  });

  it("creates the deck under the suggested name when its button is pressed", async () => {
    const calls = stubServer({
      read: ready(readyRequest()),
      searchMatches: [match("Atraxa, Grand Unifier", atraxOracle)],
    });
    const naming = await send("Build a dragon deck", context());
    const choices = naming.blocks[1];
    if (choices?.kind !== "choices") throw new Error("expected choices");
    const review = reviewOf(await answerChat(choices.choices[0]!.intent, context()));
    expect(review.facts?.[0]).toEqual({ label: "Name", value: "Atraxa, Grand Unifier" });
    expect(factMap(review.facts)).toMatchObject({
      Name: "Atraxa, Grand Unifier",
      Commander: "Atraxa, Grand Unifier",
    });
    const result = await review.run();
    expect(result.blocks[0]).toEqual({
      kind: "text",
      text: "Made “Atraxa, Grand Unifier”. I'm building it now. The new cards wait in Build mode until you press Save.",
    });
    const create = calls.at(-1)!;
    expect(create.method).toBe("POST");
    expect(create.url).toBe("/api/decks");
    expect(create.body).toMatchObject({ title: "Atraxa, Grand Unifier" });
  });

  it("reviews the collection pool, no limit, and two commanders with a title cut to the limit", async () => {
    const longA = `${"A".repeat(300)}`;
    const longB = `${"B".repeat(300)}`;
    const request = "Build a deck from my collection plus $30 of new cards";
    const cutTitle = `${longA} and ${longB}`.slice(0, 500);
    stubServer({
      read: ready(
        readyRequest({
          commanders: [
            { name: longA, oracleId: atraxOracle },
            { name: longB, oracleId: partnerOracle },
          ],
          pool: "collection",
          bracket: null,
          maxTotal: 30,
          maxPerCard: null,
          themes: [],
        }),
      ),
      searchMatches: [match(longA, atraxOracle), match(longB, partnerOracle)],
    });
    const naming = await send(request, context());
    expect(naming).toEqual({
      blocks: [
        {
          kind: "text",
          text: "What should the deck be called? Select a name below, or type your own in the chat box.",
        },
        {
          kind: "choices",
          choices: deckNames([{ name: longA }, { name: longB }], []).map((name) => ({
            label: name,
            intent: { kind: "build", request, title: name },
          })),
        },
      ],
      nameQuestion: { request, suggested: cutTitle, names: deckNames([{ name: longA }, { name: longB }], []) },
    });
    const namingBlock = naming.blocks[1];
    if (namingBlock?.kind !== "choices") throw new Error("expected choices");
    const review = reviewOf(await answerChat(namingBlock.choices[0]!.intent, context()));
    const facts = review.facts ?? [];
    expect(facts.slice(0, 3).map((row) => [row.label, row.value])).toEqual([
      ["Name", cutTitle],
      ["Commander", longA],
      ["Partner", longB],
    ]);
    expect(factMap(facts)).toEqual({
      Name: cutTitle,
      Commander: longA,
      Partner: longB,
      Theme: "Up to the commander",
      "Cards from": "Your collection, plus up to $30.00 of new cards",
      Bracket: "Any",
    });
    expect(factMap(facts)).not.toHaveProperty("Budget");
    const result = await review.run();
    const create = result.blocks;
    expect(create).toHaveLength(2);
    expect(create[0]).toEqual({
      kind: "text",
      text: `Made “${cutTitle}”. I'm building it now. The new cards wait in Build mode until you press Save.`,
    });
    expect(cutTitle).toHaveLength(500);

    vi.unstubAllGlobals();
    pending.calls = [];
    stubServer({
      read: ready(readyRequest({ pool: "any", maxTotal: null, maxPerCard: null, themes: [] })),
    });
    const unlimited = reviewOf(await send("Build a dragon deck", context(), "Dragon deck"));
    expect(factMap(unlimited.facts)).toMatchObject({
      Name: "Dragon deck",
      Theme: "Up to the commander",
      "Cards from": "Any card",
      Budget: "No limit",
      Bracket: "2",
    });
  });

  it("reviews an open deck replacement and rechecks the saved revision on Build it", async () => {
    const deck = deckDocument({ otherCards: 63, title: "Beginner Dragons" });
    const calls = stubServer({
      read: ready(readyRequest({ deck: "open", commanders: [] })),
      decks: [deck, deck],
    });
    const answer = await send("Fill this with dragons", {
      ...context(),
      place: { kind: "deck", deckId, unsaved: false },
    });
    const review = reviewOf(answer);
    expect(review.cancel).toEqual({ label: "Change something", text: "Fill this with dragons" });
    expect(factMap(review.facts)).toMatchObject({
      Commander: "Atraxa, Grand Unifier",
      Theme: "dragons",
      "Cards from": "Any card",
      Budget: "Up to $50.00 in total, basic lands not counted",
      "Per card": "Up to $2.00",
      Bracket: "2",
    });
    expect(review.facts?.[0]?.valueCard).toMatchObject({ oracleId: atraxOracle });
    expect(review.notes).toEqual([
      "This replaces the 63 other cards in “Beginner Dragons”. The commander stays. Nothing is saved until you press Save, and one Undo brings the old cards back.",
    ]);
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /api/deck-kit/read-request",
      `GET /api/decks/${deckId}`,
    ]);
    const result = await review.run();
    expect(pending.calls).toEqual([{ deckId, request: readyRequest({ deck: "open", commanders: [] }) }]);
    expect(result).toEqual({
      blocks: [{ kind: "text", text: "I'm building it now. The new cards wait in Build mode until you press Save." }],
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual([
      "POST /api/deck-kit/read-request",
      `GET /api/decks/${deckId}`,
      `GET /api/decks/${deckId}`,
    ]);
  });

  it("says the deck changed when the open deck revision moved before Build it", async () => {
    const before = deckDocument({ otherCards: 1 });
    const after = deckDocument({ otherCards: 1, version: "20000000-0000-4000-8000-000000000009" });
    stubServer({
      read: ready(readyRequest({ deck: "open", commanders: [] })),
      decks: [before, after],
    });
    const review = reviewOf(
      await send("Fill this with dragons", { ...context(), place: { kind: "deck", deckId, unsaved: false } }),
    );
    expect(review.notes[0]).toBe(
      "This replaces the 1 other card in “Beginner Dragons”. The commander stays. Nothing is saved until you press Save, and one Undo brings the old cards back.",
    );
    expect(await review.run()).toEqual({ blocks: [{ kind: "text", text: "The deck changed. Ask again." }] });
    expect(pending.calls).toEqual([]);
  });

  it("uses the fill note for an open deck with no other cards", async () => {
    stubServer({
      read: ready(readyRequest({ deck: "open", commanders: [] })),
      decks: [deckDocument({ otherCards: 0 })],
    });
    const review = reviewOf(
      await send("Finish this deck", { ...context(), place: { kind: "deck", deckId, unsaved: false } }),
    );
    expect(review.notes).toEqual([
      "This fills “Beginner Dragons” around its commander. Nothing is saved until you press Save.",
    ]);
  });
});

describe("wish answers without a build verb", () => {
  const text = "lifegain vampires for $75";
  const bareRequest = readyRequest({
    pool: "any",
    bracket: null,
    maxTotal: null,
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
  });
  const choiceText = 'Make a commander deck with "Edgar Markov" for $75';
  const commanderQuestion = (choices = [{ label: "Edgar Markov", text: choiceText }]) => ({
    status: "question" as const,
    questions: [
      {
        message: "Which commander should the deck have?",
        commanderPrompt: "Make a commander deck",
        choices,
      },
    ],
  });
  const nameAnswer = (themes: string[]) => ({
    blocks: [
      { kind: "text", text: "What should the deck be called? Select a name below, or type your own in the chat box." },
      {
        kind: "choices",
        choices: [
          ...deckNames(bareRequest.commanders, themes).map((name) => ({
            label: name,
            intent: { kind: "build", request: text, title: name },
          })),
        ],
      },
    ],
    nameQuestion: {
      request: text,
      suggested: "Atraxa, Grand Unifier",
      names: deckNames(bareRequest.commanders, themes),
    },
  });
  const questionAnswer = {
    blocks: [
      { kind: "text", text: "Which commander should the deck have?" },
      {
        kind: "choices",
        choices: [{ label: "Edgar Markov", intent: { kind: "build", request: choiceText } }],
      },
    ],
    buildQuestions: commanderQuestion().questions,
  };
  type WishCase = {
    name: string;
    reads?: DeckKitReadRequestResult[];
    error?: boolean;
    aborted?: boolean;
    expected: "name" | "question" | "null" | "throw";
    calls: number;
    text?: string;
  };
  const cases: WishCase[] = [
    {
      name: "ready with only a theme",
      reads: [ready({ ...bareRequest, themes: ["vampires"] })],
      expected: "name",
      calls: 1,
    },
    {
      name: "ready with only a budget",
      reads: [ready({ ...bareRequest, maxTotal: 75 })],
      expected: "name",
      calls: 1,
    },
    {
      name: "ready with only a commander",
      reads: [ready(bareRequest)],
      expected: "null",
      calls: 1,
    },
    {
      name: "ready for the open deck",
      reads: [ready({ ...bareRequest, deck: "open", maxTotal: 75 })],
      expected: "null",
      calls: 1,
    },
    {
      name: "one commander question whose first choice reads ready",
      reads: [commanderQuestion(), ready({ ...bareRequest, maxTotal: 75 })],
      expected: "question",
      calls: 2,
    },
    {
      name: "one commander question whose first choice asks again",
      reads: [
        commanderQuestion(),
        {
          status: "question",
          questions: [{ message: "Is $75 for the whole deck?", choices: [] }],
        },
      ],
      expected: "null",
      calls: 2,
    },
    {
      name: "a commander question without choices",
      reads: [commanderQuestion([])],
      expected: "null",
      calls: 1,
    },
    {
      name: "two questions",
      reads: [
        {
          status: "question",
          questions: [commanderQuestion().questions[0]!, { message: "Is $75 for the whole deck?", choices: [] }],
        },
      ],
      expected: "null",
      calls: 1,
    },
    {
      name: "missing card cache",
      reads: [{ status: "missing-card-cache" }],
      expected: "null",
      calls: 1,
    },
    {
      name: "server error",
      error: true,
      expected: "null",
      calls: 1,
    },
    {
      name: "aborted request",
      aborted: true,
      expected: "throw",
      calls: 1,
    },
    {
      name: "over the reader's text limit",
      text: "a".repeat(501),
      reads: [],
      expected: "null",
      calls: 0,
    },
  ];

  it.each(cases)(
    "$name",
    async ({ name, reads = [], error, aborted, expected: outcome, calls: expectedCalls, text: entryText }) => {
      const bodies: unknown[] = [];
      vi.stubGlobal("window", { location: { hash: "" } });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
          const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
          const parsed = new URL(url, "http://localhost");
          if (parsed.pathname !== "/api/deck-kit/read-request" || init?.method !== "POST")
            throw new Error(`unexpected request ${url}`);
          bodies.push(JSON.parse(String(init.body)));
          if (aborted || init.signal?.aborted) throw new DOMException("Aborted", "AbortError");
          if (error) return Response.json({ error: "no" }, { status: 500 });
          const next = reads.shift();
          if (!next) throw new Error("unexpected extra read-request");
          return Response.json(next);
        }),
      );
      const input = entryText ?? text;
      const call = answerWish(input, context(aborted ? { signal: AbortSignal.abort() } : {}));
      if (outcome === "throw") {
        await expect(call).rejects.toThrow();
      } else if (outcome === "null") {
        await expect(call).resolves.toBeNull();
      } else {
        await expect(call).resolves.toEqual({
          intent: { kind: "build", request: input },
          answer:
            outcome === "name" ? nameAnswer(name === "ready with only a theme" ? ["vampires"] : []) : questionAnswer,
        });
      }
      expect(bodies).toHaveLength(expectedCalls);
      if (expectedCalls > 0) expect(bodies[0]).toEqual({ text: input, openDeck: false });
    },
  );
});

describe("commander follow-up replies", () => {
  const pending = {
    message: "Which commander should the deck have?",
    commanderPrompt: "Make a commander deck",
    choices: [
      {
        label: "Inspirit, Flagship Vessel",
        text: 'Build a deck around "Inspirit, Flagship Vessel"',
      },
    ],
  };
  const unclear = { kind: "unclear", reason: "what", text: "" } as const;

  it("carries commanderPrompt and its choices on the question answer", async () => {
    const calls = stubServer({
      read: {
        status: "question",
        questions: [
          {
            message: "Which commander should the deck have?",
            choices: [{ label: "Inspirit, Flagship Vessel", text: pending.choices[0]!.text }],
            commanderPrompt: pending.commanderPrompt,
          },
        ],
      },
    });
    expect(await send("Make a commander deck")).toEqual({
      blocks: [
        { kind: "text", text: "Which commander should the deck have?" },
        {
          kind: "choices",
          choices: [
            {
              label: "Inspirit, Flagship Vessel",
              intent: { kind: "build", request: pending.choices[0]!.text },
            },
          ],
        },
      ],
      buildQuestions: [pending],
    });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["POST /api/deck-kit/read-request"]);
  });

  it("builds the pending deck request from a quoted unrecognized bare name", () => {
    const noChoices = [{ ...pending, choices: [] }];
    expect(buildReply('"Inspirit, Flagship Vessel"', noChoices, unclear)).toEqual({
      kind: "build",
      request: 'Make a commander deck with "Inspirit, Flagship Vessel"',
    });
    expect(buildReply("“Inspirit, Flagship Vessel”", noChoices, unclear)).toEqual({
      kind: "build",
      request: 'Make a commander deck with "Inspirit, Flagship Vessel"',
    });
  });

  it("reuses an offered commander choice ignoring case and punctuation", () => {
    expect(buildReply("inspirit flagship vessel", [pending], unclear)).toEqual({
      kind: "build",
      request: 'Build a deck around "Inspirit, Flagship Vessel"',
    });
  });

  const budget = {
    message: "Is $50 for the whole deck or for each card?",
    choices: [
      { label: "Whole deck", text: "Build a bracket 3 deck for $50 total" },
      { label: "Each card", text: "Build a bracket 3 deck for $50 per card" },
    ],
  };
  it.each(["2", "#2", "option 2", "the second one", "Each card", "Use each card, please."])(
    "replays the selected constraint for %s",
    (reply) => {
      expect(buildReply(reply, [budget], unclear)).toEqual({ kind: "build", request: budget.choices[1]!.text });
    },
  );
  it("accepts an explicit commander and matches labels across question groups", () => {
    expect(buildReply('Use "Giada, Font of Hope" as my commander', [pending], unclear)).toEqual({
      kind: "build",
      request: 'Make a commander deck with "Giada, Font of Hope"',
    });
    expect(buildReply("Use Giada", [pending], unclear)).toEqual({
      kind: "build",
      request: "Make a commander deck with Giada",
    });
    expect(buildReply("Whole deck", [pending, budget], unclear)).toEqual({
      kind: "build",
      request: budget.choices[0]!.text,
    });
  });
  it("keeps unclear selections pending without sending a build", () => {
    for (const questions of [[pending], [pending, budget]]) {
      expect(buildReply("2", questions, unclear)).toMatchObject({
        buildQuestions: questions,
        blocks: [{ kind: "text" }],
      });
    }
    expect(buildReply("Don't use Giada", [pending], unclear)).toBeNull();
    expect(buildReply("Giada", [budget], unclear)).toBeNull();
  });

  it("ignores question prose, embedded double quotes, overlong requests, explicit intents and no pending question", () => {
    expect(buildReply("Which commander should I use?", [pending], unclear)).toBeNull();
    expect(buildReply("which commander should i pick", [pending], unclear)).toBeNull();
    expect(buildReply('In"spirit', [pending], unclear)).toBeNull();
    expect(buildReply("A".repeat(500), [pending], unclear)).toBeNull();
    expect(
      buildReply("Show Inspirit", [pending], {
        kind: "open",
        card: { by: "name", name: "Inspirit" },
      }),
    ).toBeNull();
    expect(buildReply("Build a dragon deck", [pending], { kind: "build", request: "Build a dragon deck" })).toBeNull();
    expect(buildReply("Inspirit, Flagship Vessel", undefined, unclear)).toBeNull();
  });
});

describe("deck name replies", () => {
  const question = {
    request: "Build a dragon deck",
    suggested: "Atraxa, Grand Unifier",
    names: ["Atraxa, Grand Unifier", "Atraxa's Hoard", "Fire and Wings"],
  };
  const known = { decks: [], wishlists: [], binders: [] };
  const ruled = (text: string) => readChatText(text, known);

  it.each([
    ["Goblin Party", "Goblin Party"],
    ["Ramp", "Ramp"],
    ["Lands", "Lands"],
    ["Sol Ring", "Sol Ring"],
    ["Draw Go", "Draw Go"],
    ["Krenko's Army!", "Krenko's Army!"],
    ["No Mercy", "No Mercy"],
    ['"Show and Tell"', "Show and Tell"],
    ['"how much is Sol Ring?"', "how much is Sol Ring?"],
    ["Build-a-Bear", "Build-a-Bear"],
    ["Help", "Help"],
    ["Call it Goblin Party", "Goblin Party"],
    ["let's name it Ramp", "Ramp"],
    ['call it "Show and Tell"', "Show and Tell"],
    ["You choose.", question.suggested],
    ["yes", question.suggested],
    ['"Whatever"', "Whatever"],
  ])("takes %s as the name %s", (text, title) => {
    expect(nameReply(text, question, ruled(text))).toEqual({
      kind: "build",
      request: question.request,
      title,
    });
  });

  it.each([
    "how much is Sol Ring",
    "what is my deck worth?",
    "build a deck with Krenko",
    "show me dragons",
    "add Sol Ring to my wishlist",
  ])("answers %s as usual instead of a name", (text) => {
    expect(nameReply(text, question, ruled(text))).toBeNull();
  });

  it.each(["cancel", "Never mind."])("lets %s cancel the naming", (text) => {
    expect(nameReply(text, question, ruled(text))).toEqual({
      blocks: [{ kind: "text", text: "OK. I didn't make a deck." }],
    });
  });

  it("accepts a name exactly at the limit and asks again one character over", () => {
    const atLimit = "A".repeat(DECK_TITLE_MAX_LENGTH);
    expect(nameReply(atLimit, question, ruled(atLimit))).toEqual({
      kind: "build",
      request: question.request,
      title: atLimit,
    });
    const overLimit = "A".repeat(DECK_TITLE_MAX_LENGTH + 1);
    expect(nameReply(overLimit, question, ruled(overLimit))).toEqual({
      blocks: [
        {
          kind: "text",
          text: `That name is too long. Use up to ${DECK_TITLE_MAX_LENGTH} characters.`,
        },
        {
          kind: "choices",
          choices: [
            ...question.names.map((name) => ({
              label: name,
              intent: { kind: "build", request: question.request, title: name },
            })),
          ],
        },
      ],
      nameQuestion: question,
    });
  });

  it("ignores a reply when no name is pending and returns null for empty quotes", () => {
    expect(nameReply("Goblin Party", undefined, ruled("Goblin Party"))).toBeNull();
    expect(nameReply('""', question, ruled('""'))).toBeNull();
  });
});
