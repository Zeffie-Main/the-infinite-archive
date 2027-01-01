import {
  commanderDeckValidationResponseSchema,
  deckDocumentSchema,
  deckEntryCatalogFactsResponseSchema,
  deckEntrySchema,
  deckSummarySchema,
  namedCollectionOverviewSchema,
  namedCollectionReviewPageSchema,
  neutralSocialPolicy,
  wishlistListResponseSchema,
  wishlistResponseSchema,
  type DeckDocument,
  type DeckEntry,
  type DeckEntryCatalogFactsResponse,
  type DeckKitAnalyzeResult,
  type DeckKitBracketResult,
  type DeckKitManaResult,
  type DeckKitProposalsResult,
  type DeckSummary,
  type PreconFactsResponse,
} from "@mtg-tool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { answerChat } from "./answer.js";
import { readChatText } from "./read-text.js";
import { answerFacts, answerPrice } from "./deck-answers.js";
import type { ChatAnswer, ChatContext, ChatPlace } from "./answer-types.js";

const unknown = { state: "unknown", reason: "not-provided" } as const;

const uuid = (prefix: string, n: number) => `${prefix}-0000-4000-8000-${String(n).padStart(12, "0")}`;
const deckId = uuid("10000000", 1);
const versionId = uuid("20000000", 1);
const wishlistId = uuid("60000000", 1);
const binderId = uuid("90000000", 1);
const createdAt = "2026-12-10T00:00:00Z";

function deckPreferences() {
  return {
    schemaVersion: 1 as const,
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
      gameMedium: "paper" as const,
      preferredLanguages: unknown,
      allowedFinishes: unknown,
      conditions: unknown,
    },
    socialPolicy: neutralSocialPolicy(),
  };
}

function makeEntry(
  n: number,
  name: string,
  options: { board?: DeckEntry["board"]; quantity?: number; oracleId?: string } = {},
): DeckEntry {
  return deckEntrySchema.parse({
    entryId: uuid("30000000", n),
    board: options.board ?? "mainboard",
    quantity: options.quantity ?? 1,
    name,
    identity: { state: "known", oracleId: options.oracleId ?? uuid("40000000", n) },
    printing: { state: "unlocked" },
  });
}

function makeDocument(entries: DeckEntry[], title = "Beginner Dragons"): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt,
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt,
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries,
      tokens: [],
      preferences: deckPreferences(),
    },
  });
}

function makeFact(
  entryId: string,
  type: string | null = "Creature",
  manaValue: number | null = 2,
  displayName?: string,
): DeckEntryCatalogFactsResponse["facts"][number] {
  return {
    entryId,
    ...(displayName ? { displayName } : {}),
    manaValue: manaValue === null ? unknown : { state: "known", value: manaValue },
    type: type === null ? unknown : { state: "known", value: type },
    colors: { state: "known", value: [] },
    rarity: { state: "known", value: "common" },
    set: { state: "known", value: "tst" },
    manaCost: unknown,
    art: { state: "unknown", reason: "not-in-source" },
  };
}

function makeFacts(
  entries: readonly DeckEntry[],
  describe: (entry: DeckEntry) => { type?: string | null; manaValue?: number | null } = () => ({}),
  priceSummary?: DeckEntryCatalogFactsResponse["priceSummary"],
  entryPrices?: DeckEntryCatalogFactsResponse["entryPrices"],
): DeckEntryCatalogFactsResponse {
  const playable = entries.filter((entry) => entry.board === "commander" || entry.board === "mainboard");
  const totalQuantity = playable.reduce((total, entry) => total + entry.quantity, 0);
  const facts = entries.map((entry) => {
    const info = describe(entry);
    return makeFact(entry.entryId, info.type ?? "Creature", info.manaValue ?? 2);
  });
  const body = {
    versionId,
    priceSummary: priceSummary ?? {
      state: "complete" as const,
      amount: "0",
      currency: "USD" as const,
      pricedQuantity: totalQuantity,
      totalQuantity,
    },
    ...(entryPrices === undefined ? {} : { entryPrices }),
    facts,
  };
  return deckEntryCatalogFactsResponseSchema.parse(body);
}

function makeSummary(title: string, id = deckId): DeckSummary {
  return deckSummarySchema.parse({
    deckId: id,
    createdAt,
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId,
    revision: 1,
    title,
    entryCount: 1,
    commanderColors: [],
    commanderColorState: "none",
    artwork: null,
    registered: false,
  });
}

function context(place: ChatPlace = null, signal = new AbortController().signal): ChatContext {
  return { place, cards: [], compared: null, signal, writeToken: "token", deckEditor: null };
}

function stubFetch(routes: (url: URL, init: RequestInit) => unknown) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init: RequestInit = {}) => {
    if (init.signal?.aborted) {
      const error = new Error("The operation was aborted.");
      error.name = "AbortError";
      throw error;
    }
    const url = new URL(String(input), "http://127.0.0.1");
    const result = await routes(url, init);
    if (result instanceof Response) return result;
    return new Response(JSON.stringify(result), { status: 200, headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function routeDeck(document: DeckDocument, routes: (url: URL) => unknown): (url: URL) => unknown {
  return (url) => {
    if (url.pathname === `/api/decks/${deckId}`) return { document };
    return routes(url);
  };
}

function textOf(answer: ChatAnswer): string[] {
  return answer.blocks.filter((block) => block.kind === "text").map((block) => block.text);
}

function firstTable(answer: ChatAnswer) {
  const table = answer.blocks.find((block) => block.kind === "table");
  if (!table || table.kind !== "table") throw new Error(`No table in ${JSON.stringify(answer)}`);
  return table;
}

function checksWith(metrics: Array<Record<string, unknown>>, status = "fail"): DeckKitAnalyzeResult {
  return {
    status: "ok",
    analysis: {
      precon: {
        status,
        failing: metrics.filter((metric) => metric.status === "fail").map((metric) => String(metric.label)),
        unknown: [],
        unreviewed: [],
        metrics,
      },
    },
  } as unknown as DeckKitAnalyzeResult;
}

function bracketWith(options: { text?: string; firm?: boolean; why?: string[] }): DeckKitBracketResult {
  return {
    status: "ok",
    bracket: {
      low: 2,
      high: 2,
      text: options.text ?? "2",
      verdict: { status: "known", unchecked: [] },
      basis: "",
      unknowns: [],
      warpReasons: [],
      levels: [],
      gameChangers: [],
      sources: [],
      why: options.why,
      ...(options.firm === false
        ? {}
        : {
            firm: {
              bracket: 2,
              confidence: "high",
              reasons: ["Game Changers ≤ 0: 1 known, cap 0"],
              unchecked: [],
            },
          }),
    },
    pins: {
      kit: { libSha256: "sha256:kit" },
      cardData: { sha256: "sha256:cards" },
      profile: { id: "commander", version: "1", hash: "sha256:profile" },
    },
  } as unknown as DeckKitBracketResult;
}

function validationResponse(state: "valid" | "invalid" | "unknown" | "in-progress", issues: string[] = []) {
  return commanderDeckValidationResponseSchema.parse({
    state: "evaluated",
    deckId,
    deckVersionId: versionId,
    deckRevision: 1,
    result: {
      schemaVersion: 1,
      state,
      format: "commander-paper-multiplayer",
      playableQuantity: 100,
      requiredPlayableQuantity: 100,
      issues,
    },
  });
}

function standardDeck() {
  const entries = [
    makeEntry(1, "Lathliss, Dragon Queen", { board: "commander" }),
    makeEntry(2, "Mountain", { quantity: 38 }),
    makeEntry(3, "Dragon Whelp", { quantity: 40 }),
    makeEntry(4, "Spit Flame", { quantity: 21 }),
  ];
  const document = makeDocument(entries);
  const facts = makeFacts(entries, (entry) => {
    if (entry.name === "Mountain") return { type: "Basic Land — Mountain", manaValue: 0 };
    if (entry.name === "Dragon Whelp") return { type: "Creature — Dragon", manaValue: 4 };
    if (entry.name === "Spit Flame") return { type: "Instant", manaValue: 3 };
    return { type: "Legendary Creature — Dragon", manaValue: 6 };
  });
  return { entries, document, facts };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("answerFacts target resolution", () => {
  it("finds a deck by name case-insensitively and answers with its saved document", async () => {
    const { document } = standardDeck();
    const fetchMock = stubFetch((url) => {
      if (url.pathname === "/api/decks") return { decks: [makeSummary("Beginner Dragons")] };
      if (url.pathname === `/api/decks/${deckId}`) return { document };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "deck", name: "beginner dragons" } },
      context(),
    );
    expect(textOf(answer)).toEqual(["99 cards plus the commander."]);
    expect(fetchMock).toHaveBeenCalledWith(`/api/decks/${deckId}`, expect.objectContaining({ cache: "no-store" }));
  });

  it("announces two decks sharing one name instead of choosing", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/decks")
        return {
          decks: [
            makeSummary("Beginner Dragons", uuid("10000000", 2)),
            makeSummary("Beginner Dragons", uuid("10000000", 3)),
          ],
        };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts(
      { kind: "facts", about: "lands", of: { kind: "deck", name: "Beginner Dragons" } },
      context(),
    );
    expect(textOf(answer)).toEqual(["You have two decks called Beginner Dragons. Open the one you mean."]);
  });

  it("names a missing deck", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/decks") return { decks: [makeSummary("Beginner Dragons")] };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts({ kind: "facts", about: "lands", of: { kind: "deck", name: "Nope" } }, context());
    expect(textOf(answer)).toEqual(["I can't find a deck called Nope."]);
    expect(answer.foundNothing).toBe(true);
  });

  it("finds a deck by the start of a word in its name", async () => {
    const { document } = standardDeck();
    const fetchMock = stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === "/api/decks") return { decks: [makeSummary("Beginner Dragons")] };
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts({ kind: "facts", about: "size", of: { kind: "deck", name: "dragon" } }, context());
    expect(textOf(answer)).toEqual(["99 cards plus the commander."]);
    expect(answer.foundNothing).toBeUndefined();
    expect(fetchMock).toHaveBeenCalledWith(`/api/decks/${deckId}`, expect.anything());
  });

  it("asks which deck when more than one matches part of the name", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/decks")
        return {
          decks: [makeSummary("Beginner Dragons"), makeSummary("Copy of Beginner Dragons", uuid("10000000", 2))],
        };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts({ kind: "facts", about: "size", of: { kind: "deck", name: "dragon" } }, context());
    expect(textOf(answer)).toEqual(["Which deck do you mean: Beginner Dragons or Copy of Beginner Dragons?"]);
    expect(answer.foundNothing).toBeUndefined();
  });

  it("prefers an exact deck name over a partial match", async () => {
    const { document } = standardDeck();
    const fetchMock = stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === "/api/decks")
          return {
            decks: [makeSummary("Dragons"), makeSummary("Beginner Dragons", uuid("10000000", 2))],
          };
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "deck", name: "Dragons" } },
      context(),
    );
    expect(textOf(answer)).toEqual(["99 cards plus the commander."]);
    expect(fetchMock).toHaveBeenCalledWith(`/api/decks/${deckId}`, expect.anything());
  });

  it("ignores short words and names that are not the start of a word", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/decks") return { decks: [makeSummary("Beginner Dragons")] };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    for (const asked of ["be", "of", "agon"]) {
      const answer = await answerFacts({ kind: "facts", about: "size", of: { kind: "deck", name: asked } }, context());
      expect(textOf(answer)).toEqual([`I can't find a deck called ${asked}.`]);
      expect(answer.foundNothing).toBe(true);
    }
  });

  it("joins matching names and caps the list at five", async () => {
    const titles = ["Dragon Alpha", "Dragon Beta", "Dragon Gamma"];
    stubFetch((url) => {
      if (url.pathname === "/api/decks") {
        return { decks: titles.map((title, index) => makeSummary(title, uuid("10000000", index + 10))) };
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const three = await answerFacts({ kind: "facts", about: "size", of: { kind: "deck", name: "dragon" } }, context());
    expect(textOf(three)).toEqual(["Which deck do you mean: Dragon Alpha, Dragon Beta or Dragon Gamma?"]);
    titles.push("Dragon Delta", "Dragon Epsilon", "Dragon Zeta");
    const six = await answerFacts({ kind: "facts", about: "size", of: { kind: "deck", name: "dragon" } }, context());
    expect(textOf(six)).toEqual([
      "Which deck do you mean: Dragon Alpha, Dragon Beta, Dragon Gamma, Dragon Delta, Dragon Epsilon, or another one?",
    ]);
  });

  it("finds wishlists and binders by part of their names too", async () => {
    const wishlist = makeWishlistResponse();
    const summary = makeBinderSummary();
    stubFetch((url) => {
      if (url.pathname === "/api/wishlists") return makeWishlistList(wishlist);
      if (url.pathname === `/api/wishlists/${wishlistId}`) return wishlist;
      if (url.pathname === "/api/collection/named/collections") return summary;
      if (url.pathname === `/api/collection/named/collections/${binderId}`) return makeBinderPage();
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const wish = await answerFacts({ kind: "facts", about: "size", of: { kind: "wishlist", name: "big" } }, context());
    expect(textOf(wish)).toEqual(["2 cards in Big Upgrades."]);
    const binder = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "binder", name: "every" } },
      context(),
    );
    expect(textOf(binder)).toEqual(["10 cards in Every Card."]);
    const missing = await answerFacts({ kind: "facts", about: "size", of: { kind: "binder", name: "zzz" } }, context());
    expect(textOf(missing)).toEqual(["I can't find a binder called zzz."]);
    expect(missing.foundNothing).toBe(true);
  });

  it("asks for an open deck with a real deck name when none fits", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/decks") return { decks: [makeSummary("Beginner Dragons")] };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts({ kind: "facts", about: "lands", of: { kind: "deck", name: null } }, context());
    expect(textOf(answer)).toEqual(["Open a deck first, or name one: “how many lands in Beginner Dragons?”"]);
  });

  it("uses {kind:'open'} and a null name for the open place", async () => {
    const { document } = standardDeck();
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`)
          return makeFacts(document.version.entries, (entry) => {
            if (entry.name === "Mountain") return { type: "Basic Land — Mountain", manaValue: 0 };
            return { type: "Creature", manaValue: 2 };
          });
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    const open = await answerFacts({ kind: "facts", about: "size", of: { kind: "open" } }, context(place));
    const named = await answerFacts({ kind: "facts", about: "size", of: { kind: "deck", name: null } }, context(place));
    expect(textOf(open)).toEqual(["99 cards plus the commander."]);
    expect(textOf(named)).toEqual(["99 cards plus the commander."]);
  });

  it("reports only size and list for a wishlist or binder and refuses other facts", async () => {
    const wishlist = makeWishlistResponse();
    stubFetch((url) => {
      if (url.pathname === `/api/wishlists/${wishlistId}`) return wishlist;
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const place: ChatPlace = { kind: "wishlist", wishlistId };
    const refused = await answerFacts({ kind: "facts", about: "lands", of: { kind: "open" } }, context(place));
    expect(textOf(refused)).toEqual(["That only works for a deck."]);

    const fact = makeFact(wishlist.items[0]!.itemId, "Artifact", 1);
    wishlist.facts = [fact];
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(wishlistResponseSchema.parse(wishlist))),
    );
    const size = await answerFacts({ kind: "facts", about: "size", of: { kind: "open" } }, context(place));
    expect(textOf(size)).toEqual(["2 cards in Big Upgrades."]);

    const list = await answerFacts({ kind: "facts", about: "list", of: { kind: "open" } }, context(place));
    const cards = list.blocks.find((block) => block.kind === "cards");
    expect(cards?.kind === "cards" && cards.cards.map((card) => card.name)).toEqual(["Sol Ring"]);
    expect(list.blocks.at(-1)).toEqual({
      kind: "link",
      label: "Open wishlist",
      hash: `#wishlist/${wishlistId}`,
    });

    const binderPage = makeBinderPage();
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(namedCollectionReviewPageSchema.parse(binderPage))),
    );
    const binderPlace: ChatPlace = { kind: "binder", collectionId: binderId };
    const binderList = await answerFacts({ kind: "facts", about: "list", of: { kind: "open" } }, context(binderPlace));
    const binderCards = binderList.blocks.find((block) => block.kind === "cards");
    expect(binderCards?.kind === "cards" && binderCards.cards[0]?.name).toBe("Sol Ring");
    expect(binderList.blocks.at(-1)).toEqual({
      kind: "link",
      label: "Open binder",
      hash: `#collection/named/${binderId}`,
    });
  });

  it("answers binder size from the binder summary", async () => {
    const summary = makeBinderSummary({ displayName: "Every Card", totalQuantity: 12051 });
    stubFetch((url) => {
      if (url.pathname === "/api/collection/named/collections") return summary;
      if (url.pathname === `/api/collection/named/collections/${binderId}`)
        return makeBinderPage({ totalQuantity: 12051, matchingQuantity: 12051 });
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "binder", name: "every card" } },
      context(),
    );
    expect(textOf(answer)).toEqual(["12,051 cards in Every Card."]);
  });

  it("counts the cards of all binders when nothing is open", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/collection/named/collections") return makeBinderSummary({ totalQuantity: 12051 });
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts({ kind: "facts", about: "size", of: { kind: "open" } }, context());
    expect(textOf(answer)).toEqual(["12,051 cards in your binder."]);
  });

  it("answers explicit ownership totals from the collection regardless of the open place", async () => {
    stubFetch(() => makeBinderSummary({ totalQuantity: 12051 }));
    const intent = readChatText("How many cards do I own?", { decks: [], wishlists: [], binders: [] });
    const places: ChatPlace[] = [
      { kind: "deck", deckId, unsaved: false },
      { kind: "wishlist", wishlistId },
      { kind: "binder", collectionId: binderId },
    ];
    for (const place of places) {
      expect(textOf(await answerChat(intent, context(place)))).toEqual(["12,051 cards in your binder."]);
    }
  });

  it("distinguishes an empty collection from unavailable collection totals", async () => {
    let response: unknown = { state: "available", collections: [] };
    stubFetch(() => response);
    const intent = { kind: "facts", about: "size", of: { kind: "open" } } as const;
    expect(textOf(await answerFacts(intent, context()))).toEqual(["You have no binders yet."]);
    response = { state: "unavailable", reason: "named-collection-metadata-absent" };
    expect(textOf(await answerFacts(intent, context()))).toEqual(["I can't tell how many cards you own right now."]);
  });

  it("finds a wishlist by name from the wishlist list", async () => {
    const wishlist = makeWishlistResponse();
    stubFetch((url) => {
      if (url.pathname === "/api/wishlists") return makeWishlistList(wishlist);
      if (url.pathname === `/api/wishlists/${wishlistId}`) return wishlist;
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "wishlist", name: "big upgrades" } },
      context(),
    );
    expect(textOf(answer)).toEqual(["2 cards in Big Upgrades."]);
  });

  it("announces two wishlists sharing one name", async () => {
    const wishlist = makeWishlistResponse();
    const list = makeWishlistList(wishlist);
    const second = wishlistListResponseSchema.parse({
      wishlists: [...list.wishlists, { ...list.wishlists[0]!, wishlistId: uuid("60000000", 2) }],
    });
    stubFetch((url) => {
      if (url.pathname === "/api/wishlists") return second;
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "wishlist", name: "Big Upgrades" } },
      context(),
    );
    expect(textOf(answer)).toEqual(["You have two wishlists called Big Upgrades. Open the one you mean."]);
  });

  it("uses a precon's own facts routes and refuses the rest", async () => {
    const entries = [
      makeEntry(1, "Precon Commander", { board: "commander" }),
      makeEntry(2, "Precon Land", { quantity: 99 }),
    ];
    const preconFacts: PreconFactsResponse = {
      entries,
      facts: [
        makeFact(entries[0]!.entryId, "Legendary Creature", 5),
        makeFact(entries[1]!.entryId, "Basic Land — Forest", 0),
      ],
      tokens: [],
    };
    stubFetch((url) => {
      if (url.pathname === "/api/precons/precon-1/facts") return preconFacts;
      if (url.pathname === "/api/precons/precon-1") return { marketPriceUsd: 23.13 };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const place: ChatPlace = { kind: "precon", preconId: "precon-1" };
    expect(textOf(await answerFacts({ kind: "facts", about: "size", of: { kind: "open" } }, context(place)))).toEqual([
      "99 cards plus the commander.",
    ]);
    expect(textOf(await answerFacts({ kind: "facts", about: "lands", of: { kind: "open" } }, context(place)))).toEqual([
      "99 lands.",
    ]);
    expect(textOf(await answerFacts({ kind: "facts", about: "list", of: { kind: "open" } }, context(place)))).toEqual(
      [],
    );
    expect(
      textOf(await answerFacts({ kind: "facts", about: "bracket", of: { kind: "open" } }, context(place))),
    ).toEqual(["Add this precon to your decks first."]);
  });

  it("adds the unsaved notice as the last block only for the open unsaved deck", async () => {
    const { document } = standardDeck();
    stubFetch(
      routeDeck(document, () => {
        throw new Error("unexpected");
      }),
    );
    const unsaved: ChatPlace = { kind: "deck", deckId, unsaved: true };
    const answer = await answerFacts({ kind: "facts", about: "size", of: { kind: "open" } }, context(unsaved));
    expect(answer.blocks).toEqual([
      { kind: "text", text: "99 cards plus the commander." },
      { kind: "text", text: "Your unsaved changes aren't counted yet." },
    ]);
    const saved: ChatPlace = { kind: "deck", deckId, unsaved: false };
    const clean = await answerFacts({ kind: "facts", about: "size", of: { kind: "open" } }, context(saved));
    expect(clean.blocks).toHaveLength(1);
  });
});

function makeWishlistResponse(overrides: Partial<ReturnType<typeof wishlistResponseSchema.parse>> = {}) {
  const itemId = uuid("70000000", 1);
  const oracleId = uuid("40000000", 1);
  return wishlistResponseSchema.parse({
    wishlistId,
    name: "Big Upgrades",
    accentColor: null,
    coverImage: null,
    revision: 1,
    createdAt,
    updatedAt: createdAt,
    entries: 1,
    copies: 2,
    value: { currency: "USD", amount: "5.50", unknownPrices: 0 },
    items: [
      {
        itemId,
        oracleId,
        name: "Sol Ring",
        quantity: 2,
        printingId: null,
        finish: null,
        note: "",
        createdAt,
        updatedAt: createdAt,
      },
    ],
    printingLabels: {},
    facts: [makeFact(itemId, "Artifact", 1)],
    owned: { [oracleId]: 2 },
    ...overrides,
  });
}

function makeWishlistList(wishlist: ReturnType<typeof wishlistResponseSchema.parse>) {
  const { items: _items, printingLabels: _labels, facts: _facts, owned: _owned, ...summary } = wishlist;
  return wishlistListResponseSchema.parse({
    wishlists: [{ ...summary, fallbackImage: null }],
  });
}

function makeBinderSummary(overrides: Record<string, unknown> = {}) {
  const parsed = namedCollectionOverviewSchema.parse({
    state: "available",
    collections: [
      {
        collectionId: binderId,
        displayName: "Every Card",
        accentColor: null,
        coverImage: null,
        kind: "manual",
        activeSnapshotId: "snapshot-1",
        totalLots: 2,
        totalQuantity: 10,
        currentValue: { state: "known", amount: "12.10", currency: "USD", pricedLots: 2, pricedQuantity: 8 },
        ...overrides,
      },
    ],
  });
  if (parsed.state !== "available") throw new Error("fixture overview must be available");
  return parsed;
}

function makeBinderPage(overrides: Record<string, unknown> = {}) {
  return namedCollectionReviewPageSchema.parse({
    collectionId: binderId,
    displayName: "Every Card",
    accentColor: null,
    coverImage: null,
    kind: "manual",
    activeSnapshotId: "snapshot-1",
    previousSnapshotId: null,
    totalLots: 1,
    totalQuantity: 10,
    matchingLots: 1,
    matchingQuantity: 10,
    currentValue: { state: "known", amount: "12.10", currency: "USD", pricedLots: 1, pricedQuantity: 8 },
    offset: 0,
    limit: 60,
    items: [
      {
        collectionId: binderId,
        snapshotId: "snapshot-1",
        lotId: uuid("80000000", 1),
        oracleId: uuid("40000000", 1),
        printingId: uuid("50000000", 1),
        finish: "nonfoil",
        condition: "near_mint",
        quantity: 2,
        signed: null,
        proxy: null,
        altered: null,
        misprint: null,
        createdAt,
        cardName: "Sol Ring",
        setCode: "tst",
        collectorNumber: "001",
        comparisonPrice: { state: "known", amount: "4.00", currency: "USD", observedAt: createdAt },
        group: { lots: 1, versions: 1, quantity: 2, pricedQuantity: 2, value: "8.00" },
      },
    ],
    ...overrides,
  });
}

describe("answerFacts deck facts", () => {
  it("counts a deck without a commander as plain cards", async () => {
    const entries = [makeEntry(1, "Sol Ring", { quantity: 59 }), makeEntry(2, "Island", { quantity: 1 })];
    const document = makeDocument(entries);
    stubFetch(
      routeDeck(document, () => {
        throw new Error("unexpected");
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(textOf(answer)).toEqual(["60 cards."]);
  });

  it("lists the first 12 cards in deck view order with more and the open-deck link", async () => {
    const entries = [makeEntry(1, "Commander", { board: "commander" })];
    for (let n = 2; n <= 17; n++) entries.push(makeEntry(n, `Card ${String(n).padStart(2, "0")}`));
    const document = makeDocument(entries);
    const facts = makeFacts(entries);
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return facts;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "list", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    const block = answer.blocks.find((candidate) => candidate.kind === "cards");
    expect(block?.kind === "cards").toBe(true);
    if (block?.kind !== "cards") return;
    expect(block.cards).toHaveLength(12);
    expect(block.cards[0]?.name).toBe("Commander");
    expect(block.cards[1]?.name).toBe("Card 02");
    expect(block.more).toBe(5);
    expect(answer.blocks.at(-1)).toEqual({ kind: "link", label: "Open deck", hash: `#decks/${deckId}` });
  });

  it("shows lands with matching land cards from the facts", async () => {
    const { document, facts } = standardDeck();
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return facts;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "lands", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(textOf(answer)).toEqual(["38 lands."]);
    const cards = answer.blocks.find((candidate) => candidate.kind === "cards");
    expect(cards?.kind === "cards" && cards.cards.map((card) => card.name)).toEqual(["Mountain"]);
    expect(cards?.kind === "cards" && cards.cards[0]?.quantity).toBe(38);
  });

  it("does not invent lands when card facts are unknown", async () => {
    const entries = [makeEntry(1, "Mystery Card")];
    const document = makeDocument(entries);
    const facts = deckEntryCatalogFactsResponseSchema.parse({
      versionId,
      priceSummary: { state: "complete", amount: "0", currency: "USD", pricedQuantity: 1, totalQuantity: 1 },
      facts: [
        {
          entryId: entries[0]!.entryId,
          manaValue: unknown,
          type: unknown,
          colors: unknown,
          rarity: unknown,
          set: unknown,
          manaCost: unknown,
          art: { state: "unknown", reason: "not-in-source" },
        },
      ],
    });
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return facts;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "lands", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(textOf(answer)).toEqual(["I can't tell that for this deck."]);
  });

  it("counts ramp, draw, removal and wipes from the checks panel", async () => {
    const { document } = standardDeck();
    const metrics = [
      { key: "ramp", label: "ramp", value: 10, status: "pass", pass: true, target: "≥ 10 (9 with average MV under 3)" },
      { key: "draw", label: "draw", value: 6, status: "fail", pass: false, target: "≥ 11" },
      { key: "removal", label: "removal", value: 7, status: "pass", pass: true, target: "≥ 6" },
      { key: "wipes", label: "board wipes", value: 2, status: "pass", pass: true, target: "≥ 2" },
    ];
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return checksWith(metrics);
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    expect(textOf(await answerFacts({ kind: "facts", about: "ramp", of: { kind: "open" } }, context(place)))).toEqual([
      "10 ramp cards. You want about 10.",
    ]);
    expect(textOf(await answerFacts({ kind: "facts", about: "draw", of: { kind: "open" } }, context(place)))).toEqual([
      "6 draw cards. You want about 11.",
    ]);
    expect(
      textOf(await answerFacts({ kind: "facts", about: "removal", of: { kind: "open" } }, context(place))),
    ).toEqual(["7 removal cards. You want about 6."]);
    expect(textOf(await answerFacts({ kind: "facts", about: "wipes", of: { kind: "open" } }, context(place)))).toEqual([
      "2 board wipes. You want about 2.",
    ]);
  });

  it("omits the target sentence when the checks response has no target", async () => {
    const { document } = standardDeck();
    const result = checksWith([{ key: "ramp", label: "ramp", value: 8, status: "unreviewed", pass: null }]);
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "ramp", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(textOf(answer)).toEqual(["8 ramp cards."]);
  });

  it("returns unknown when the checks panel has no metric", async () => {
    const { document } = standardDeck();
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return { status: "missing-card-cache" };
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "draw", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(textOf(answer)).toEqual(["I can't tell that for this deck."]);
  });

  it("answers legality with the app's own validation wording", async () => {
    const { document } = standardDeck();
    let response: unknown = validationResponse("valid");
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/validation`) return response;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    expect(
      textOf(await answerFacts({ kind: "facts", about: "legality", of: { kind: "open" } }, context(place))),
    ).toEqual(["Legal in Commander."]);
    response = validationResponse("invalid", ["count-under", "off-color"]);
    expect(
      textOf(await answerFacts({ kind: "facts", about: "legality", of: { kind: "open" } }, context(place))),
    ).toEqual([
      "Not legal in Commander: The deck has fewer than 100 playable cards. One or more cards are outside the Commander's color identity.",
    ]);
    response = validationResponse("in-progress", ["count-under", "commander-missing"]);
    expect(
      textOf(await answerFacts({ kind: "facts", about: "legality", of: { kind: "open" } }, context(place))),
    ).toEqual(["Keep building; validation becomes final at 100 playable cards."]);
    response = validationResponse("unknown", ["card-facts-missing"]);
    expect(
      textOf(await answerFacts({ kind: "facts", about: "legality", of: { kind: "open" } }, context(place))),
    ).toEqual(["I can't tell that for this deck."]);
    response = { state: "not-validated" };
    expect(
      textOf(await answerFacts({ kind: "facts", about: "legality", of: { kind: "open" } }, context(place))),
    ).toEqual(["I can't tell that for this deck."]);
  });

  it("answers bracket with its first plain reason, range text, or unknown", async () => {
    const { document } = standardDeck();
    let result: DeckKitBracketResult | Record<string, unknown> = bracketWith({
      why: ["It plays a Game Changer.", "It has a two-card combo."],
    });
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/bracket`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    expect(
      textOf(await answerFacts({ kind: "facts", about: "bracket", of: { kind: "open" } }, context(place))),
    ).toEqual(["Bracket 2. It plays a Game Changer."]);
    result = bracketWith({});
    expect(
      textOf(await answerFacts({ kind: "facts", about: "bracket", of: { kind: "open" } }, context(place))),
    ).toEqual(["Bracket 2."]);
    result = bracketWith({ firm: false, text: "1–4" });
    expect(
      textOf(await answerFacts({ kind: "facts", about: "bracket", of: { kind: "open" } }, context(place))),
    ).toEqual(["Bracket 1–4."]);
    result = { status: "missing-card-cache" };
    expect(
      textOf(await answerFacts({ kind: "facts", about: "bracket", of: { kind: "open" } }, context(place))),
    ).toEqual(["I can't tell that for this deck."]);
  });

  it("returns the mana panel's sources per colour as a table", async () => {
    const { document } = standardDeck();
    const mana = {
      status: "ok",
      ledger: {
        colors: {
          W: {
            landSources: 5,
            lands: [],
            fetches: [],
            early: [{ name: "Plains", quantity: 2, mv: 0 }],
            restricted: [],
          },
          U: { landSources: 4, lands: [], fetches: [], early: [], restricted: [] },
        },
        by_cast_turn: { W: { 1: { cards: [], checked: 4, on_time: 3 } } },
        target: 0.9,
        model: "m",
        identityKnown: true,
        inputNames: {},
        unknownNames: [],
        conditionalSources: [],
        unclassifiedSources: [],
        unclassifiedDemand: [],
      },
      pins: {
        kit: { libSha256: "sha256:kit" },
        cardData: { sha256: "sha256:cards" },
        profile: { id: "commander", version: "1", hash: "sha256:profile" },
      },
    } as unknown as DeckKitManaResult;
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/mana`) return mana;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "mana", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(firstTable(answer)).toEqual({
      kind: "table",
      caption: "Mana",
      rows: [
        { label: "White", value: "7 sources · 3 of 4 on time" },
        { label: "Blue", value: "4 sources" },
      ],
    });
  });

  it("lists the checks that miss their targets and says when all are met", async () => {
    const { document } = standardDeck();
    let result = checksWith(
      [
        { key: "lands", label: "lands", value: 38, status: "pass", pass: true },
        { key: "draw", label: "draw", value: 6, status: "fail", pass: false, target: "≥ 10" },
        { key: "wipes", label: "board wipes", value: 1, status: "fail", pass: false, target: "≥ 2" },
      ],
      "fail",
    );
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    const failing = await answerFacts({ kind: "facts", about: "needs", of: { kind: "open" } }, context(place));
    expect(firstTable(failing)).toEqual({
      kind: "table",
      caption: "What it still needs",
      rows: [
        { label: "Card draw", value: "6 of 10" },
        { label: "Board wipes", value: "1 of 2" },
      ],
    });
    result = checksWith([{ key: "draw", label: "draw", value: 12, status: "pass", pass: true }], "pass");
    expect(textOf(await answerFacts({ kind: "facts", about: "needs", of: { kind: "open" } }, context(place)))).toEqual([
      "It meets all its targets.",
    ]);
    result = checksWith(
      [{ key: "draw", label: "draw", value: 0, status: "unreviewed", pass: null, target: "≥ 11" }],
      "unreviewed",
    );
    expect(
      firstTable(await answerFacts({ kind: "facts", about: "needs", of: { kind: "open" } }, context(place))),
    ).toEqual({
      kind: "table",
      caption: "What it still needs",
      rows: [{ label: "Card draw", value: "0 of 11" }],
    });
  });

  it("lists land, tapped land, unreviewed role misses in metric order with the low-curve logic off", async () => {
    const { document } = standardDeck();
    const result = checksWith(
      [
        {
          key: "lands",
          label: "lands",
          value: 40,
          status: "fail",
          pass: false,
          target: "37–38 (36 with average MV under 3)",
        },
        {
          key: "tappedAlwaysFetch",
          label: "tapped lands (always+fetch)",
          value: 12,
          status: "fail",
          pass: false,
          target: "≤ 8",
        },
        {
          key: "tappedFirstThree",
          label: "P(tapped in first three lands)",
          value: 0.9,
          status: "fail",
          pass: false,
          target: "≤ 0.52",
        },
        {
          key: "nonlandAverageMv",
          label: "nonland average MV",
          value: null,
          status: "unknown",
          pass: null,
          target: "≤ 3.52",
        },
        {
          key: "ramp",
          label: "ramp",
          value: 8,
          status: "unreviewed",
          pass: null,
          target: "≥ 10 (9 with average MV under 3)",
        },
        { key: "draw", label: "draw", value: 11, status: "unreviewed", pass: null, target: "≥ 11" },
        { key: "removal", label: "removal", value: 5, status: "unreviewed", pass: null, target: "≥ 6" },
        { key: "wipes", label: "board wipes", value: 3, status: "unreviewed", pass: null, target: "≥ 2" },
      ],
      "fail",
    );
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "needs", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(firstTable(answer)).toEqual({
      kind: "table",
      caption: "What it still needs",
      rows: [
        { label: "Lands", value: "40, at most 38" },
        { label: "Tapped lands", value: "12, at most 8" },
        { label: "Ramp", value: "8 of 10" },
        { label: "Removal", value: "5 of 6" },
      ],
    });
  });

  it("uses the low-curve targets when the average mana value is known", async () => {
    const { document } = standardDeck();
    const result = checksWith(
      [
        {
          key: "lands",
          label: "lands",
          value: 36,
          status: "pass",
          pass: true,
          target: "37–38 (36 with average MV under 3)",
        },
        {
          key: "tappedAlwaysFetch",
          label: "tapped lands (always+fetch)",
          value: 8,
          status: "pass",
          pass: true,
          target: "≤ 8",
        },
        {
          key: "tappedFirstThree",
          label: "P(tapped in first three lands)",
          value: null,
          status: "unknown",
          pass: null,
          target: "≤ 0.52",
        },
        {
          key: "nonlandAverageMv",
          label: "nonland average MV",
          value: 2.8,
          status: "pass",
          pass: true,
          target: "≤ 3.52",
        },
        {
          key: "ramp",
          label: "ramp",
          value: 9,
          status: "unreviewed",
          pass: null,
          target: "≥ 10 (9 with average MV under 3)",
        },
        { key: "draw", label: "draw", value: 11, status: "pass", pass: true, target: "≥ 11" },
        { key: "removal", label: "removal", value: 6, status: "pass", pass: true, target: "≥ 6" },
        { key: "wipes", label: "board wipes", value: 2, status: "pass", pass: true, target: "≥ 2" },
      ],
      "pass",
    );
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    expect(
      textOf(
        await answerFacts(
          { kind: "facts", about: "needs", of: { kind: "open" } },
          context({ kind: "deck", deckId, unsaved: false }),
        ),
      ),
    ).toEqual(["It meets all its targets."]);
  });

  it("says it cannot tell when nothing misses but the average mana value is unknown", async () => {
    const { document } = standardDeck();
    const result = checksWith(
      [
        {
          key: "lands",
          label: "lands",
          value: 37,
          status: "pass",
          pass: true,
          target: "37–38 (36 with average MV under 3)",
        },
        {
          key: "tappedAlwaysFetch",
          label: "tapped lands (always+fetch)",
          value: 8,
          status: "pass",
          pass: true,
          target: "≤ 8",
        },
        {
          key: "nonlandAverageMv",
          label: "nonland average MV",
          value: null,
          status: "unknown",
          pass: null,
          target: "≤ 3.52",
        },
        {
          key: "ramp",
          label: "ramp",
          value: 10,
          status: "pass",
          pass: true,
          target: "≥ 10 (9 with average MV under 3)",
        },
        { key: "draw", label: "draw", value: 11, status: "pass", pass: true, target: "≥ 11" },
        { key: "removal", label: "removal", value: 6, status: "pass", pass: true, target: "≥ 6" },
        { key: "wipes", label: "board wipes", value: 2, status: "pass", pass: true, target: "≥ 2" },
      ],
      "pass",
    );
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    expect(
      textOf(
        await answerFacts(
          { kind: "facts", about: "needs", of: { kind: "open" } },
          context({ kind: "deck", deckId, unsaved: false }),
        ),
      ),
    ).toEqual(["I can't tell that for this deck."]);
  });

  it("formats average mana value misses with at most two decimals", async () => {
    const { document } = standardDeck();
    const result = checksWith([
      {
        key: "nonlandAverageMv",
        label: "nonland average MV",
        value: 3.615,
        status: "fail",
        pass: false,
        target: "≤ 3.52",
      },
    ]);
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/checks`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerFacts(
      { kind: "facts", about: "needs", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(firstTable(answer).rows).toEqual([{ label: "Average mana value", value: "3.62, at most 3.52" }]);
  });

  it("shows at most five untested upgrade swaps with the added card", async () => {
    const { document } = standardDeck();
    const makeProposal = (n: number) => ({
      id: `p${n}`,
      status: "provisional" as const,
      cut: { name: `Cut ${n}`, quantity: 1 },
      add: { name: `Add ${n}`, oracleId: uuid("40000000", 100 + n), priceUsd: "1.20" },
      target: null,
      rationale: [],
      provisionalReasons: [],
    });
    let result: DeckKitProposalsResult = {
      status: "ok",
      proposals: [1, 2, 3, 4, 5, 6].map(makeProposal),
      pins: {
        kit: { libSha256: "sha256:kit" },
        cardData: { sha256: "sha256:cards" },
        profile: { id: "commander", version: "1", hash: "sha256:profile" },
      },
    };
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/proposals`) return result;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    const answer = await answerFacts({ kind: "facts", about: "upgrades", of: { kind: "open" } }, context(place));
    const table = firstTable(answer);
    expect(table.caption).toBe("Untested ideas");
    expect(table.rows).toHaveLength(5);
    expect(table.rows[0]).toMatchObject({
      label: "Swap Cut 1 for Add 1",
      value: "$1.20",
      card: { oracleId: uuid("40000000", 101), name: "Add 1" },
    });
    result = {
      ...result,
      proposals: [1, 2, 3].map((n) => ({
        ...makeProposal(n),
        cut: { name: "Same Cut", quantity: 1 },
        reasonSummary: "Leaves the deck with fewer tapped lands.",
      })),
    };
    const one = await answerFacts({ kind: "facts", about: "upgrades", of: { kind: "open" } }, context(place));
    expect(firstTable(one).rows.map((row) => row.label)).toEqual(["Swap Same Cut for Add 1"]);
    expect(textOf(one)).toEqual(["Leaves the deck with fewer tapped lands."]);
    result = { ...result, proposals: [] };
    expect(
      textOf(await answerFacts({ kind: "facts", about: "upgrades", of: { kind: "open" } }, context(place))),
    ).toEqual(["I have no swap to suggest right now."]);
  });
});

function priceDeck(partial = false) {
  const entries = [
    makeEntry(1, "Alpha", { quantity: 2 }),
    makeEntry(2, "Beta"),
    makeEntry(3, "Gamma", { quantity: 2 }),
    makeEntry(4, "Delta"),
    makeEntry(5, "Epsilon"),
    makeEntry(6, "Zeta", { board: "sideboard", quantity: 4 }),
  ];
  const document = makeDocument(entries);
  const facts = entries.map((entry) => {
    const type =
      entry.name === "Alpha"
        ? "Artifact Creature — Golem"
        : entry.name === "Beta"
          ? "Land Creature — Forest"
          : entry.name === "Gamma"
            ? "Instant"
            : entry.name === "Delta"
              ? "Planeswalker"
              : entry.name === "Epsilon"
                ? "Battle"
                : "Sorcery";
    return makeFact(entry.entryId, type, 2);
  });
  const entryPrices = [
    { entryId: entries[0]!.entryId, amount: "1.25" },
    { entryId: entries[1]!.entryId, amount: "3.00" },
    { entryId: entries[2]!.entryId, amount: "0.50" },
    { entryId: entries[3]!.entryId, amount: partial ? null : "0.25" },
    { entryId: entries[4]!.entryId, amount: "2.00" },
  ];
  const priceSummary: DeckEntryCatalogFactsResponse["priceSummary"] = partial
    ? {
        state: "partial",
        amount: "8.5",
        currency: "USD",
        pricedQuantity: 6,
        totalQuantity: 7,
        unpriced: [{ entryId: entries[3]!.entryId, name: "Delta", quantity: 1 }],
      }
    : {
        state: "complete",
        amount: "8.75",
        currency: "USD",
        pricedQuantity: 7,
        totalQuantity: 7,
      };
  return {
    entries,
    document,
    facts: deckEntryCatalogFactsResponseSchema.parse({ versionId, priceSummary, entryPrices, facts }),
  };
}

describe("answerPrice", () => {
  it("breaks a deck total down by card type with shares adding up to priceSummary.amount", async () => {
    const { document, facts, entries } = priceDeck();
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return facts;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "total" },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    const table = firstTable(answer);
    expect(table.caption).toBe("What this deck costs");
    expect(table.rows.map((row) => row.label)).toEqual(["Land", "Creature", "Battle", "Instant", "Planeswalker"]);
    expect(table.rows.map((row) => row.value)).toEqual(["$3.00", "$2.50", "$2.00", "$1.00", "$0.25"]);
    expect(table.total).toEqual({ label: "Total", value: "$8.75" });
    const cents = (value: string) => Math.round(Number(value.replace(/[$,]/g, "")) * 100);
    expect(table.rows.reduce((sum, row) => sum + cents(row.value), 0)).toBe(cents(table.total!.value));
    expect(table.rows.reduce((sum, row) => sum + (row.share ?? 0), 0)).toBeCloseTo(1, 10);
    expect(facts.entryPrices).toHaveLength(5);
    expect(facts.entryPrices?.some((price) => price.entryId === entries[5]!.entryId)).toBe(false);
  });

  it("labels a partial deck total and offers the missing-price chip", async () => {
    const { document, facts } = priceDeck(true);
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return facts;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerPrice(
      { kind: "price", of: { kind: "deck", name: null }, view: "total" },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    const table = firstTable(answer);
    expect(table.total).toEqual({ label: "Total for the 6 of 7 cards with a price", value: "$8.50" });
    expect(table.rows.reduce((sum, row) => sum + Number(row.value.replace(/[$,]/g, "")) * 100, 0)).toBe(850);
    expect(answer.blocks.at(-1)).toEqual({
      kind: "choices",
      choices: [
        {
          label: "Which have no price?",
          intent: { kind: "price", of: { kind: "deck", name: null }, view: "missing" },
        },
      ],
    });
  });

  it("reports unavailable prices and the missing-price list", async () => {
    const { document, entries, facts } = priceDeck();
    const unavailable = deckEntryCatalogFactsResponseSchema.parse({
      versionId,
      priceSummary: { state: "unavailable", currency: "USD", pricedQuantity: 0, totalQuantity: 7 },
      entryPrices: facts.entryPrices?.map((price) => ({ ...price, amount: null })),
      facts: facts.facts,
    });
    let response = unavailable;
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return response;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const place: ChatPlace = { kind: "deck", deckId, unsaved: false };
    expect(textOf(await answerPrice({ kind: "price", of: { kind: "open" }, view: "total" }, context(place)))).toEqual([
      "None of these cards has a current price.",
    ]);
    expect(textOf(await answerPrice({ kind: "price", of: { kind: "open" }, view: "missing" }, context(place)))).toEqual(
      ["None of these cards has a current price."],
    );
    response = priceDeck(true).facts;
    expect(textOf(await answerPrice({ kind: "price", of: { kind: "open" }, view: "missing" }, context(place)))).toEqual(
      ["No price for Delta."],
    );
    response = priceDeck().facts;
    expect(textOf(await answerPrice({ kind: "price", of: { kind: "open" }, view: "missing" }, context(place)))).toEqual(
      ["Every card has a price."],
    );
    expect(entries).toHaveLength(6);
  });

  it("lists the 15 dearest entries by quantity times price and the remainder", async () => {
    const entries: DeckEntry[] = [];
    for (let n = 1; n <= 18; n++)
      entries.push(makeEntry(n, `Card ${String(n).padStart(2, "0")}`, { quantity: n === 1 ? 2 : 1 }));
    const document = makeDocument(entries);
    const facts = entries.map((entry) => makeFact(entry.entryId, "Creature", 2));
    const entryPrices = entries.map((entry, index) => ({
      entryId: entry.entryId,
      amount: (20 - index).toFixed(2),
    }));
    const totalQuantity = entries.reduce((sum, entry) => sum + entry.quantity, 0);
    const factsResponse = deckEntryCatalogFactsResponseSchema.parse({
      versionId,
      priceSummary: {
        state: "complete",
        amount: "227.00",
        currency: "USD",
        pricedQuantity: totalQuantity,
        totalQuantity,
      },
      entryPrices,
      facts,
    });
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return factsResponse;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "cards" },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    const table = firstTable(answer);
    expect(table.rows).toHaveLength(15);
    expect(table.rows[0]).toEqual({ label: "2 × Card 01", value: "$40.00" });
    expect(table.rows[1]).toEqual({ label: "1 × Card 02", value: "$19.00" });
    // 16 cards are shown (2 + 14), leaving 3 copies worth 5 + 4 + 3 = $12.
    expect(textOf(answer)).toContain("And 3 more cards for $12.00.");
  });

  it("keeps unpriced cards out of the priced remainder", async () => {
    const entries = Array.from({ length: 17 }, (_, index) => makeEntry(index + 1, `Card ${index + 1}`));
    const document = makeDocument(entries);
    const facts = entries.map((entry) => makeFact(entry.entryId, "Creature", 2));
    let pricedQuantity = 15;
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname !== `/api/decks/${deckId}/versions/${versionId}/facts`)
          throw new Error(`Unexpected ${url.pathname}`);
        return deckEntryCatalogFactsResponseSchema.parse({
          versionId,
          priceSummary: {
            state: "partial",
            amount: String(pricedQuantity),
            currency: "USD",
            pricedQuantity,
            totalQuantity: 17,
            unpriced: entries
              .slice(pricedQuantity)
              .map((entry) => ({ entryId: entry.entryId, name: entry.name, quantity: 1 })),
          },
          entryPrices: entries.map((entry, index) => ({
            entryId: entry.entryId,
            amount: index < pricedQuantity ? "1" : null,
          })),
          facts,
        });
      }),
    );
    const intent = { kind: "price", of: { kind: "open" }, view: "cards" } as const;
    const place = context({ kind: "deck", deckId, unsaved: false });
    expect(textOf(await answerPrice(intent, place))).toEqual(["No price for Card 16, Card 17."]);
    pricedQuantity = 16;
    expect(textOf(await answerPrice(intent, place))).toEqual(["And 1 more card for $1.00.", "No price for Card 17."]);
  });

  it("uses singular wording when one card is left in the price list", async () => {
    const entries: DeckEntry[] = [];
    for (let n = 1; n <= 16; n++) entries.push(makeEntry(n, `Card ${String(n).padStart(2, "0")}`));
    const document = makeDocument(entries);
    const facts = entries.map((entry) => makeFact(entry.entryId, "Creature", 2));
    const entryPrices = entries.map((entry, index) => ({
      entryId: entry.entryId,
      amount: (17 - index).toFixed(2),
    }));
    const factsResponse = deckEntryCatalogFactsResponseSchema.parse({
      versionId,
      priceSummary: {
        state: "complete",
        amount: "152.00",
        currency: "USD",
        pricedQuantity: 16,
        totalQuantity: 16,
      },
      entryPrices,
      facts,
    });
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return factsResponse;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "cards" },
      context({ kind: "deck", deckId, unsaved: false }),
    );
    expect(firstTable(answer).rows).toHaveLength(15);
    expect(textOf(answer)).toContain("And 1 more card for $2.00.");
  });

  it("answers wishlist price from value with unknown prices in a sentence", async () => {
    const wishlist = makeWishlistResponse({
      value: { currency: "USD", amount: "5.50", unknownPrices: 2 },
    });
    stubFetch((url) => {
      if (url.pathname === `/api/wishlists/${wishlistId}`) return wishlist;
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const place: ChatPlace = { kind: "wishlist", wishlistId };
    const total = await answerPrice({ kind: "price", of: { kind: "open" }, view: "total" }, context(place));
    expect(firstTable(total)).toEqual({
      kind: "table",
      caption: "What this wishlist costs",
      rows: [],
      total: { label: "Total", value: "$5.50" },
    });
    expect(textOf(total)).toEqual(["2 cards have no price."]);
    const missing = wishlistResponseSchema.parse({
      ...wishlist,
      value: { currency: "USD", amount: null, unknownPrices: 1 },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json(missing)),
    );
    expect(textOf(await answerPrice({ kind: "price", of: { kind: "open" }, view: "missing" }, context(place)))).toEqual(
      ["No price for Sol Ring."],
    );
  });

  it("lists a wishlist's most expensive cards first and leaves out cards without a price", async () => {
    const base = makeWishlistResponse();
    const names = ["Cheap Card", "Dear Card", "Unpriced Card"];
    const prices: Record<string, string | null> = { "Cheap Card": "0.50", "Dear Card": "12", "Unpriced Card": null };
    const items = names.map((name, index) => ({
      ...base.items[0]!,
      itemId: uuid("70000000", index + 1),
      oracleId: uuid("40000000", index + 1) as (typeof base.items)[number]["oracleId"],
      name,
      quantity: index + 1,
    }));
    const wishlist = makeWishlistResponse({ entries: 3, copies: 6, items, facts: [], owned: {} });
    stubFetch((url) => {
      if (url.pathname === `/api/wishlists/${wishlistId}`) return wishlist;
      if (url.pathname === "/api/collection/printing-counts") return { counts: [] };
      if (url.pathname === "/api/cards/printing-picker") {
        const item = items.find((candidate) => candidate.oracleId === url.searchParams.get("oracleId"))!;
        const amount = prices[item.name] ?? null;
        return {
          state: "resolved",
          faces: [],
          variants: [
            {
              printingId: uuid("20000000", 1),
              canonicalName: item.name,
              setCode: "tst",
              setName: "Test set",
              collectorNumber: "1",
              language: "en",
              finish: "nonfoil",
              eligible: true,
              comparisonPrice:
                amount === null
                  ? { state: "unknown", reason: "not-in-source" }
                  : { state: "known", amount, observationId: 1 },
            },
          ],
        };
      }
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "cards" },
      context({ kind: "wishlist", wishlistId }),
    );
    expect(answer.blocks).toMatchObject([
      {
        kind: "cards",
        cards: [
          { name: "Dear Card", price: "$12.00", quantity: 2 },
          { name: "Cheap Card", price: "$0.50", quantity: 1 },
        ],
        more: 0,
      },
    ]);
  });

  it("answers binder price from its summary value and points card views to the binder", async () => {
    const summary = makeBinderSummary();
    const page = makeBinderPage();
    stubFetch((url) => {
      if (url.pathname === "/api/collection/named/collections")
        return { state: "available", collections: summary.collections };
      if (url.pathname === `/api/collection/named/collections/${binderId}`) return page;
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const place: ChatPlace = { kind: "binder", collectionId: binderId };
    const total = await answerPrice({ kind: "price", of: { kind: "open" }, view: "total" }, context(place));
    expect(firstTable(total).total).toEqual({ label: "Total", value: "$12.10" });
    expect(textOf(total)).toEqual(["2 cards have no price."]);
    expect(
      textOf(
        await answerPrice({ kind: "price", of: { kind: "binder", name: "every card" }, view: "cards" }, context()),
      ),
    ).toEqual(["Open the binder and sort by price to see that."]);
    expect(
      textOf(
        await answerPrice({ kind: "price", of: { kind: "binder", name: "Every Card" }, view: "missing" }, context()),
      ),
    ).toEqual(["Open the binder and sort by price to see that."]);
  });

  it("adds the unsaved notice to a price answer about the open unsaved deck", async () => {
    const { document, facts } = priceDeck();
    stubFetch(
      routeDeck(document, (url) => {
        if (url.pathname === `/api/decks/${deckId}/versions/${versionId}/facts`) return facts;
        throw new Error(`Unexpected ${url.pathname}`);
      }),
    );
    const answer = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "total" },
      context({ kind: "deck", deckId, unsaved: true }),
    );
    expect(answer.blocks.at(-1)).toEqual({
      kind: "text",
      text: "Your unsaved changes aren't counted yet.",
    });
  });

  it("passes the context signal through and rejects when it is already aborted", async () => {
    const controller = new AbortController();
    controller.abort();
    const fetchMock = stubFetch(() => {
      throw new Error("should not read data");
    });
    const error = await answerFacts(
      { kind: "facts", about: "size", of: { kind: "open" } },
      context({ kind: "deck", deckId, unsaved: false }, controller.signal),
    ).catch((caught: unknown) => caught);
    expect((error as Error).name).toBe("AbortError");
    expect(fetchMock).toHaveBeenCalledWith(
      `/api/decks/${deckId}`,
      expect.objectContaining({ signal: controller.signal }),
    );
    const priceError = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "total" },
      context({ kind: "deck", deckId, unsaved: false }, controller.signal),
    ).catch((caught: unknown) => caught);
    expect((priceError as Error).name).toBe("AbortError");
  });

  it("supports pricing a precon total from its detail route", async () => {
    stubFetch((url) => {
      if (url.pathname === "/api/precons/precon-1") return { marketPriceUsd: 23.13 };
      throw new Error(`Unexpected ${url.pathname}`);
    });
    const answer = await answerPrice(
      { kind: "price", of: { kind: "open" }, view: "total" },
      context({ kind: "precon", preconId: "precon-1" }),
    );
    expect(firstTable(answer)).toEqual({
      kind: "table",
      caption: "What this deck costs",
      rows: [],
      total: { label: "Total", value: "$23.13" },
    });
  });
});
