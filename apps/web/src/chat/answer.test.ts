import { afterEach, describe, expect, it, vi } from "vitest";
import { answerChat } from "./answer.js";
import { readChatText } from "./read-text.js";
import type { ChatAnswer, ChatContext, ComparedCard } from "./answer-types.js";

const oracle = (number: number) => `10000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const printing = (number: number) => `20000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const snapshot = "30000000-0000-4000-8000-000000000001";

const match = (number: number, name: string, extra: Record<string, unknown> = {}) => ({
  oracleId: oracle(number),
  canonicalName: name,
  matchedName: name,
  matchKind: "primary",
  sourceSnapshotId: snapshot,
  ...extra,
});

const face = (name: string, manaCost: string | null, typeLine: string | null) => ({
  faceIndex: 0,
  name,
  manaCost,
  typeLine,
  power: null,
  toughness: null,
  loyalty: null,
  defense: null,
  oracleText: null,
});

type CardFixture = {
  number: number;
  name: string;
  price?: string | null;
  manaCost?: string | null;
  typeLine?: string | null;
  counts?: unknown[];
};

const picker = (card: CardFixture) => ({
  state: "resolved",
  faces: [
    face(
      card.name,
      card.manaCost === undefined ? "{U}" : card.manaCost,
      card.typeLine === undefined ? "Instant" : card.typeLine,
    ),
  ],
  variants: [
    {
      printingId: printing(card.number),
      canonicalName: card.name,
      setCode: "tst",
      setName: "Test set",
      collectorNumber: String(card.number),
      language: "en",
      finish: "nonfoil",
      eligible: true,
      comparisonPrice:
        card.price === null
          ? { state: "unknown", reason: "not-in-source" }
          : { state: "known", amount: card.price ?? "0.50", observationId: 1 },
    },
  ],
});

function server(
  search: Record<string, unknown[]>,
  cards: CardFixture[],
  options: {
    fail?: string;
    directory?: (filters: unknown[], query: string | null) => unknown[];
    binders?: number[][];
    binderTotals?: number[];
    binderPriceMatches?: Record<number, { printingId: string; finish: "nonfoil" | "foil"; amount: string }>;
    pickerMissing?: string[];
    batchCounts?: (ids: string[], signal?: AbortSignal) => unknown;
  } = {},
) {
  const calls: string[] = [];
  const byOracle = new Map(cards.map((card) => [oracle(card.number), card]));
  const binderSummaries = options.binders?.map((_, index) => ({
    collectionId: printing(50 + index),
    displayName: `Binder ${index}`,
    accentColor: null,
    coverImage: null,
    kind: "manual",
    activeSnapshotId: snapshot,
    totalLots: 1,
    totalQuantity: 1,
    currentValue: { state: "unknown", reason: "no-known-prices", pricedLots: 0, pricedQuantity: 0 },
  }));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (init?.signal?.aborted) {
        const error = new Error("The operation was aborted.");
        error.name = "AbortError";
        throw error;
      }
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      if (options.fail && url.includes(options.fail)) {
        return Response.json({ error: "Fixture read failure" }, { status: 500 });
      }
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/cards/search") {
        const query = parsed.searchParams.get("q") ?? "";
        return Response.json({ query, matches: search[query.toLowerCase()] ?? [] });
      }
      if (parsed.pathname === "/api/cards/directory" && options.directory) {
        const matches = options.directory(
          JSON.parse(parsed.searchParams.get("filters") ?? "[]"),
          parsed.searchParams.get("q"),
        );
        return Response.json({ cards: matches, totalCards: matches.length });
      }
      if (parsed.pathname === "/api/collection/named/collections" && binderSummaries) {
        return Response.json({ state: "available", collections: binderSummaries });
      }
      const binder = binderSummaries?.find((binder) => parsed.pathname.endsWith("/" + binder.collectionId));
      if (binder) {
        const index = binderSummaries!.indexOf(binder);
        const price = options.binderPriceMatches?.[index];
        const items = options.binders![index]!.map((number) => ({
          collectionId: binder.collectionId,
          snapshotId: snapshot,
          lotId: printing(60 + number),
          oracleId: oracle(number),
          printingId: price?.printingId ?? printing(number),
          finish: price?.finish ?? "nonfoil",
          condition: "near_mint",
          quantity: 1,
          signed: null,
          proxy: null,
          altered: null,
          misprint: null,
          createdAt: "2026-12-26",
          cardName: byOracle.get(oracle(number))!.name,
          comparisonPrice: price
            ? { state: "known", amount: price.amount, currency: "USD", observedAt: "2026-12-26" }
            : { state: "missing" },
        }));
        return Response.json({
          ...binder,
          previousSnapshotId: null,
          matchingLots: items.length,
          matchingQuantity: items.length,
          matchingCards: options.binderTotals?.[index] ?? items.length,
          offset: 0,
          limit: 100,
          items,
        });
      }
      if (parsed.pathname === "/api/cards/printing-picker") {
        const oracleId = parsed.searchParams.get("oracleId") ?? "";
        const card = byOracle.get(oracleId);
        if (!card || options.pickerMissing?.includes(oracleId)) {
          return Response.json({ state: "unresolved" }, { status: 404 });
        }
        return Response.json(picker(card));
      }
      if (parsed.pathname === "/api/collection/printing-counts") {
        const batch = parsed.searchParams.get("oracleIds");
        if (batch !== null) {
          const ids = batch.split(",");
          const override = await options.batchCounts?.(ids, init?.signal ?? undefined);
          if (override instanceof Response) return override;
          if (override !== undefined) return Response.json(override);
          return Response.json({
            results: ids.map((id) => ({ oracleId: id, counts: byOracle.get(id)?.counts ?? [] })),
          });
        }
        const card = byOracle.get(parsed.searchParams.get("oracleId") ?? "");
        return Response.json({ counts: card?.counts ?? [] });
      }
      throw new Error(`unexpected request ${url}`);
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

const send = (intent: Parameters<typeof answerChat>[0], ctx = context()) => answerChat(intent, ctx);

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("find", () => {
  const known = { decks: [], binders: [], wishlists: [] };

  it.each(["Opt", "Lightning Bolt", "Black Lotus", "Wrath of God", "Blue Elemental Blast", "Cheap Shot"])(
    "prefers the whole card name %s",
    async (name) => {
      const directory = vi.fn(() => []);
      server({ [name.toLowerCase()]: [match(1, name)] }, [{ number: 1, name }], { directory });
      const answer = await send(readChatText("find " + name, known));
      expect(answer.blocks[0]).toMatchObject({ kind: "cards", cards: [{ name }] });
      expect(directory).not.toHaveBeenCalled();
    },
  );

  it("keeps 'show me dragons' as a name search", async () => {
    const name = "Shivan Dragon";
    const directory = vi.fn(() => []);
    server({ dragon: [match(1, name)] }, [{ number: 1, name }], { directory });
    const answer = await send(readChatText("show me dragons", known));
    expect(answer.blocks[0]).toMatchObject({ kind: "cards", cards: [{ name }] });
    expect(directory).not.toHaveBeenCalled();
  });

  it("treats 'cost less than $5' as a price filter instead of rules text", async () => {
    const directory = vi.fn((_filters: unknown[], _query: string | null) => []);
    server({}, [], { directory });
    const answer = await send(readChatText("green cards that cost less than $5", known));
    expect(directory).toHaveBeenCalledTimes(1);
    const [filters, query] = directory.mock.calls[0]!;
    expect(query).toBeNull();
    expect(filters).toEqual([
      { kind: "card-color", mode: "including", colors: ["G"] },
      { kind: "price", operator: "lt", value: "5" },
    ]);
    expect(answer.blocks).toEqual([{ kind: "text", text: "No card matches Green · under $5.00." }]);
  });

  it("answers none when a real card type finds nothing, instead of dropping the word", async () => {
    const directory = vi.fn((filters: unknown[], query: string | null) =>
      !query && filters.length === 1 && (filters[0] as { value?: string }).value === "dragon"
        ? [match(1, "Fixture Dragon")]
        : [],
    );
    server({}, [{ number: 1, name: "Fixture Dragon" }], { directory });
    const answer = await send(readChatText("find red dragons over $5", known));
    expect(answer.blocks).toEqual([{ kind: "text", text: 'No card matches Red · over $5.00 · type "dragon".' }]);
    expect(answer.foundNothing).toBeUndefined();
  });

  it("uses Cards filters, excludes no-price fixtures, and reports unread modifiers", async () => {
    const fixtures = [
      { number: 1, name: "Fixture Priced", price: "0.50" },
      { number: 2, name: "Fixture Unpriced", price: null },
    ];
    const directory = vi.fn((filters: unknown[], query: string | null) =>
      query || filters.some((filter) => (filter as { value?: string }).value === "fly")
        ? []
        : fixtures
            .filter(
              (card) => !filters.some((filter) => (filter as { kind: string }).kind === "price") || card.price !== null,
            )
            .map((card) => match(card.number, card.name)),
    );
    server({}, fixtures, { directory });
    const answer = await send(readChatText("find blue creatures that fly for under $1", known));
    expect(directory).toHaveBeenLastCalledWith(
      [
        { kind: "card-color", mode: "including", colors: ["U"] },
        { kind: "type-line", value: "creature" },
        { kind: "price", operator: "lt", value: "1" },
      ],
      null,
    );
    expect(answer.blocks).toMatchObject([
      { kind: "text", text: "Blue · Creature · under $1.00" },
      { kind: "text", text: 'Not used: "fly"' },
      { kind: "cards", cards: [{ name: "Fixture Priced" }], more: 0, search: true },
    ]);
  });

  it("shows and opens the price-matched printing rather than the regular directory representative", async () => {
    const priceMatch = { printingId: printing(2), finish: "foil", amount: "0.75" };
    const calls = server({}, [{ number: 1, name: "Fixture Reprint", price: "20" }], {
      directory: () => [match(1, "Fixture Reprint", { printingId: printing(1), priceMatch })],
    });
    const answer = await send(readChatText("find cheap blue creatures", known));
    expect(calls.some((url) => url.includes("priceMatch=1"))).toBe(true);
    expect(answer.blocks).toMatchObject([
      { kind: "text" },
      { kind: "cards", cards: [{ printingId: printing(2), finish: "foil", price: "$0.75" }] },
    ]);
  });

  it.each([
    ["under $20", 2, "foil", "$0.75"],
    ["over $0.50", 3, "nonfoil", "$12.00"],
  ])("shows the winning owned finish across binders for %s", async (bound, id, finish, price) => {
    server({}, [{ number: 1, name: "Fixture Reprint", price: "20" }], {
      binders: [[1], [1]],
      binderPriceMatches: {
        0: { printingId: printing(3), finish: "nonfoil", amount: "12.00" },
        1: { printingId: printing(2), finish: "foil", amount: "0.75" },
      },
    });
    const answer = await send(readChatText(`do I own any blue creatures ${bound}?`, known));
    expect(answer.blocks).toMatchObject([
      { kind: "text" },
      { kind: "cards", cards: [{ printingId: printing(id), finish, price }] },
    ]);
  });

  it("reads a description without a search verb", async () => {
    const directory = vi.fn(() => [match(1, "Fixture Draw")]);
    server({}, [{ number: 1, name: "Fixture Draw" }], { directory });
    const answer = await send(readChatText("blue creatures that draw cards for under a dollar", known));
    expect(answer.blocks).toMatchObject([
      { kind: "text", text: expect.stringContaining("Blue · Creature · under $1.00 · draws cards (by rules text)") },
      { kind: "cards", cards: [{ name: "Fixture Draw" }] },
    ]);
    expect(directory).toHaveBeenCalledWith(
      expect.arrayContaining([{ kind: "any-of", branches: expect.any(Array) }]),
      null,
    );
  });

  it("reports the filters when nothing matches", async () => {
    server({}, [], { directory: () => [] });
    expect(await send(readChatText("find blue creatures under $1", known))).toEqual({
      blocks: [{ kind: "text", text: "No card matches Blue · Creature · under $1.00." }],
      foundNothing: true,
    });
  });

  it.each([
    [
      [
        [1, 2],
        [2, 3],
      ],
      [2, 2],
      0,
    ],
    [[[1, 2]], [12], 10],
    [
      [
        [1, 2],
        [2, 3],
      ],
      [12, 2],
      null,
    ],
  ])("reports only known distinct owned counts", async (binders, binderTotals, more) => {
    const cards = [1, 2, 3].map((number) => ({ number, name: `Fixture ${number}` }));
    server({}, cards, { binders, binderTotals });
    const answer = await send(readChatText("find white creatures I own", known));
    expect(answer.blocks).toMatchObject([{ kind: "text" }, { kind: "cards", more }]);
  });

  it("restricts a description to owned cards", async () => {
    server(
      {},
      [
        { number: 1, name: "Fixture Unowned" },
        {
          number: 2,
          name: "Fixture Owned",
          counts: [
            {
              printingId: printing(2),
              finish: "nonfoil",
              quantity: 1,
              holders: [{ kind: "binder", collectionId: printing(9), displayName: "Blue", quantity: 1 }],
            },
          ],
        },
      ],
      { binders: [[2], [2]] },
    );
    const answer = await send(readChatText("do I own blue creatures?", known));
    expect(answer.blocks).toMatchObject([
      { kind: "text", text: "Blue · Creature" },
      { kind: "cards", cards: [{ name: "Fixture Owned" }], more: 0 },
    ]);
  });

  it("reads one count batch for multiple owned description results and no per-result counts", async () => {
    const calls = server(
      {},
      [
        {
          number: 1,
          name: "Fixture A",
          counts: [
            {
              printingId: printing(1),
              finish: "nonfoil",
              quantity: 2,
              holders: [{ kind: "binder", collectionId: printing(9), displayName: "Blue", quantity: 2 }],
            },
          ],
        },
        {
          number: 2,
          name: "Fixture B",
          counts: [
            {
              printingId: printing(2),
              finish: "foil",
              quantity: 5,
              holders: [{ kind: "binder", collectionId: printing(9), displayName: "Blue", quantity: 5 }],
            },
          ],
        },
        { number: 3, name: "Fixture C", counts: [] },
      ],
      { binders: [[1], [2, 3]] },
    );
    const answer = await send(readChatText("find white creatures I own", known));
    expect(answer.blocks).toMatchObject([
      { kind: "text" },
      {
        kind: "cards",
        cards: [
          { name: "Fixture A", detail: "1 mana · Instant · own 2" },
          { name: "Fixture B", detail: "1 mana · Instant · own 5" },
          { name: "Fixture C", detail: "1 mana · Instant · own 0" },
        ],
      },
    ]);
    const requests = calls.map((url) => new URL(url, "http://localhost"));
    const counts = requests.filter((url) => url.pathname === "/api/collection/printing-counts");
    expect(counts).toHaveLength(1);
    expect(counts[0]!.searchParams.get("oracleIds")).toBe([oracle(1), oracle(2), oracle(3)].join(","));
    expect(counts[0]!.searchParams.has("oracleId")).toBe(false);
    expect(requests.filter((url) => url.pathname === "/api/cards/printing-picker")).toHaveLength(3);
  });

  it("keeps the individual count read for a single owned description result", async () => {
    const calls = server({}, [{ number: 1, name: "Fixture Only", counts: [] }], { binders: [[1]] });
    const answer = await send(readChatText("find white creatures I own", known));
    expect(answer.blocks).toMatchObject([
      { kind: "text" },
      { kind: "cards", cards: [{ name: "Fixture Only", detail: "1 mana · Instant · own 0" }] },
    ]);
    const counts = calls
      .map((url) => new URL(url, "http://localhost"))
      .filter((url) => url.pathname === "/api/collection/printing-counts");
    expect(counts).toHaveLength(1);
    expect(counts[0]!.searchParams.get("oracleId")).toBe(oracle(1));
    expect(counts[0]!.searchParams.has("oracleIds")).toBe(false);
  });

  const invalidBatches: Array<[label: string, make: (ids: string[]) => unknown]> = [
    ["missing row", (ids) => ({ results: ids.slice(0, -1).map((oracleId) => ({ oracleId, counts: [] })) })],
    ["malformed counts", (ids) => ({ results: ids.map((oracleId) => ({ oracleId, counts: { bad: true } })) })],
    [
      "unexpected id",
      (ids) => ({
        results: ids.map((oracleId, index) => ({ oracleId: index === 0 ? oracle(99) : oracleId, counts: [] })),
      }),
    ],
    [
      "duplicate id",
      (ids) => ({
        results: ids.map((oracleId, index) => ({ oracleId: index === 1 ? ids[0]! : oracleId, counts: [] })),
      }),
    ],
  ];
  it.each(invalidBatches)("rejects an invalid owned count batch: %s", async (_label, make) => {
    server(
      {},
      [
        { number: 1, name: "Fixture A" },
        { number: 2, name: "Fixture B" },
      ],
      {
        binders: [[1], [2]],
        batchCounts: (ids) => make(ids),
      },
    );
    await expect(send(readChatText("find white creatures I own", known))).rejects.toThrow();
  });

  it("keeps the other owned description results when one picker is missing", async () => {
    const calls = server(
      {},
      [
        { number: 1, name: "Fixture A" },
        { number: 2, name: "Fixture B" },
      ],
      {
        binders: [[1], [2]],
        pickerMissing: [oracle(1)],
      },
    );
    const answer = await send(readChatText("find white creatures I own", known));
    expect(answer.blocks).toMatchObject([
      { kind: "text" },
      { kind: "cards", cards: [{ name: "Fixture B", detail: "1 mana · Instant · own 0" }] },
    ]);
    const counts = calls
      .map((url) => new URL(url, "http://localhost"))
      .filter((url) => url.pathname === "/api/collection/printing-counts");
    expect(counts).toHaveLength(1);
    expect(counts[0]!.searchParams.get("oracleIds")).toBe([oracle(1), oracle(2)].join(","));
  });

  it("fails the owned description when the count batch read fails", async () => {
    const calls = server(
      {},
      [
        { number: 1, name: "Fixture A" },
        { number: 2, name: "Fixture B" },
      ],
      {
        binders: [[1], [2]],
        fail: "printing-counts",
      },
    );
    await expect(send(readChatText("find white creatures I own", known))).rejects.toThrow();
    expect(calls.some((url) => url.includes("oracleIds="))).toBe(true);
    expect(calls.some((url) => url.includes("printing-counts?oracleId="))).toBe(false);
  });

  it("passes the abort signal to the count batch and rejects on cancellation", async () => {
    const controller = new AbortController();
    let batchStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      batchStarted = resolve;
    });
    let batchSignal: AbortSignal | undefined;
    server(
      {},
      [
        { number: 1, name: "Fixture A" },
        { number: 2, name: "Fixture B" },
      ],
      {
        binders: [[1], [2]],
        batchCounts: (_ids, signal) => {
          batchSignal = signal;
          batchStarted();
          return new Promise((_resolve, reject) => {
            signal?.addEventListener("abort", () => {
              const error = new Error("The operation was aborted.");
              error.name = "AbortError";
              reject(error);
            });
          });
        },
      },
    );
    const pending = send(readChatText("find white creatures I own", known), context({ signal: controller.signal }));
    await started;
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(batchSignal).toBe(controller.signal);
  });

  it("uses one grouped request per nonempty binder when no owned cards match", async () => {
    const calls = server({}, [], { binders: [[], [], []], directory: () => [] });
    const answer = await send(readChatText("do I own white creatures", known));
    expect(answer).toMatchObject({ foundNothing: true });
    const requests = calls.map((url) => new URL(url, "http://localhost"));
    expect(requests.filter((url) => url.pathname === "/api/collection/named/collections")).toHaveLength(1);
    const pages = requests.filter((url) => url.pathname.startsWith("/api/collection/named/collections/"));
    expect(pages.map((url) => url.pathname.split("/").at(-1))).toEqual([printing(50), printing(51), printing(52)]);
    for (const page of pages) {
      expect(page.searchParams.get("group")).toBe("card");
      expect(page.searchParams.get("owned")).toBe("1");
      expect(page.searchParams.get("limit")).toBe("100");
      expect(JSON.parse(page.searchParams.get("filters")!)).toEqual([
        { kind: "card-color", mode: "including", colors: ["W"] },
        { kind: "type-line", value: "creature" },
      ]);
    }
    expect(
      requests.some((url) => ["/api/cards/directory", "/api/collection/printing-counts"].includes(url.pathname)),
    ).toBe(false);
  });

  it.each([
    ["find red dragons", "type-line", "dragon", 'Red · type "dragon"', 1],
    ["find green elves under $1", "type-line", "elf", 'Green · under $1.00 · type "elf"', 1],
    ["white creatures with flying", "oracle-text", "flying", 'White · Creature · rules text says "flying"', 2],
    [
      "find black zombies that draw cards",
      "type-line",
      "zombie",
      'Black · draws cards (by rules text) · type "zombie"',
      1,
    ],
  ])("refines %s in order", async (query, kind, value, header, requests) => {
    const directory = vi.fn((filters: unknown[]) =>
      filters.some(
        (filter) =>
          typeof filter === "object" &&
          filter !== null &&
          "kind" in filter &&
          filter.kind === kind &&
          "value" in filter &&
          filter.value === value,
      )
        ? [match(1, "Fixture Match")]
        : [],
    );
    server({}, [{ number: 1, name: "Fixture Match" }], { directory });
    const answer = await send(readChatText(query, known));
    expect(answer.blocks).toMatchObject([
      { kind: "text", text: header },
      { kind: "cards", cards: [{ name: "Fixture Match" }] },
    ]);
    expect(directory).toHaveBeenCalledTimes(requests);
  });

  it("tries the name after subtype and rules text", async () => {
    const directory = vi.fn((_: unknown[], query: string | null) =>
      query === "Bolt" ? [match(1, "Lightning Bolt")] : [],
    );
    server({}, [{ number: 1, name: "Lightning Bolt" }], { directory });
    const answer = await send(readChatText("find red Bolt", known));
    expect(answer.blocks[0]).toMatchObject({ kind: "text", text: 'Red · name matches "Bolt"' });
    expect(directory).toHaveBeenCalledTimes(3);
  });

  it("returns up to eight cards with more and respects owned search", async () => {
    const names = Array.from({ length: 10 }, (_, index) => `Opt Variant ${index + 1}`);
    const calls = server({ opt: names.map((name, index) => match(index + 1, name)) }, [
      {
        number: 1,
        name: names[0]!,
        price: "0.50",
        manaCost: "{U}",
        typeLine: "Instant",
        counts: [
          {
            printingId: printing(1),
            finish: "nonfoil",
            quantity: 2,
            holders: [{ kind: "binder", collectionId: printing(9), displayName: "Blue", quantity: 2 }],
          },
        ],
      },
      ...names.slice(1).map((name, index) => ({ number: index + 2, name })),
    ]);
    const answer = await send({ kind: "find", query: "Opt", owned: true });
    const block = answer.blocks[0]!;
    expect(block.kind).toBe("cards");
    if (block.kind !== "cards") return;
    expect(block.cards).toHaveLength(8);
    expect(block.more).toBe(2);
    expect(block.cards[0]).toMatchObject({
      name: "Opt Variant 1",
      detail: "1 mana · Instant · own 2",
      price: "$0.50",
    });
    expect(calls.some((url) => url.includes("collectionOnly=1"))).toBe(true);
  });

  it("says when no card matches", async () => {
    server({}, []);
    expect(await send({ kind: "find", query: "Zzz", owned: false })).toEqual({
      blocks: [{ kind: "text", text: "No card matches “Zzz”." }],
      foundNothing: true,
    });
  });

  it("tries the singular once when a plural search has no results", async () => {
    server({ islands: [], island: [match(1, "Island")] }, [
      { number: 1, name: "Island", manaCost: "", typeLine: "Basic Land — Island" },
    ]);
    const answer = await send({ kind: "find", query: "Islands", owned: false });
    expect(answer.blocks[0]).toMatchObject({ kind: "cards" });
  });
});

describe("open", () => {
  it("answers with a one-row cards block", async () => {
    server({ opt: [match(1, "Opt")] }, [{ number: 1, name: "Opt" }]);
    const answer = await send({ kind: "open", card: { by: "name", name: "Opt" } });
    const block = answer.blocks[0]!;
    expect(block.kind).toBe("cards");
    if (block.kind !== "cards") return;
    expect(block.cards).toHaveLength(1);
    expect(block.more).toBe(0);
    expect(block.cards[0]!.name).toBe("Opt");
  });

  it("asks which card when a name is ambiguous and carries the same intent by id", async () => {
    server({ bolt: [match(1, "Lightning Bolt"), match(2, "Firebolt")] }, [
      { number: 1, name: "Lightning Bolt" },
      { number: 2, name: "Firebolt" },
    ]);
    const answer = await send({ kind: "open", card: { by: "name", name: "Bolt" } });
    expect(answer.blocks[0]).toEqual({ kind: "text", text: "Which card do you mean?" });
    expect(answer.blocks[1]).toMatchObject({ kind: "choices" });
    const choices = answer.blocks[1];
    if (choices?.kind !== "choices") return;
    expect(choices.choices.map((choice) => choice.label)).toEqual(["Lightning Bolt", "Firebolt"]);
    expect(choices.choices[0]!.intent).toEqual({
      kind: "open",
      card: {
        by: "id",
        oracleId: oracle(1),
        name: "Lightning Bolt",
        printingId: printing(1),
        finish: "nonfoil",
      },
    });
  });

  it("says how many more match when the choices are cut off", async () => {
    const many = Array.from({ length: 9 }, (_, index) => `Bolt Thing ${index + 1}`);
    server(
      { bolt: many.map((name, index) => match(index + 1, name)) },
      many.map((name, index) => ({ number: index + 1, name })),
    );
    const nine = await send({ kind: "open", card: { by: "name", name: "Bolt" } });
    expect(nine.blocks[0]).toEqual({
      kind: "text",
      text: "Which card do you mean? 3 more match, so type more of the name if it isn't here.",
    });
    const seven = many.slice(0, 7);
    server(
      { bolt: seven.map((name, index) => match(index + 1, name)) },
      seven.map((name, index) => ({ number: index + 1, name })),
    );
    const one = await send({ kind: "open", card: { by: "name", name: "Bolt" } });
    expect(one.blocks[0]).toEqual({
      kind: "text",
      text: "Which card do you mean? 1 more matches, so type more of the name if it isn't here.",
    });
  });
});

describe("owned", () => {
  it("counts copies and where they are", async () => {
    server({ opt: [match(1, "Opt")] }, [
      {
        number: 1,
        name: "Opt",
        counts: [
          {
            printingId: printing(1),
            finish: "nonfoil",
            quantity: 1,
            holders: [{ kind: "binder", collectionId: printing(8), displayName: "Blue", quantity: 1 }],
          },
          {
            printingId: printing(1),
            finish: "foil",
            quantity: 2,
            holders: [
              { kind: "binder", collectionId: printing(8), displayName: "Blue", quantity: 1 },
              { kind: "deck", deckId: printing(9), displayName: "Beginner Dragons", quantity: 1 },
            ],
          },
        ],
      },
    ]);
    const answer = await send({ kind: "owned", card: { by: "name", name: "Opt" } });
    expect(answer.blocks[0]).toEqual({ kind: "text", text: "You own 3 copies of Opt." });
    expect(answer.blocks[1]).toEqual({
      kind: "table",
      caption: "Where",
      rows: [
        { label: "Blue", value: "2 copies" },
        { label: "Beginner Dragons", value: "1 copy" },
      ],
    });
    expect(answer.about).toMatchObject([{ name: "Opt", oracleId: oracle(1) }]);
  });

  it("says when the card is not owned", async () => {
    server({ opt: [match(1, "Opt")] }, [{ number: 1, name: "Opt" }]);
    const answer = await send({ kind: "owned", card: { by: "name", name: "Opt" } });
    expect(answer.blocks).toEqual([{ kind: "text", text: "You don't own Opt." }]);
    expect(answer.about).toMatchObject([{ name: "Opt", oracleId: oracle(1) }]);
  });

  it("answers 'what cards do I own?' with the collection summary", async () => {
    server({}, [], { binders: [[1], [2]] });
    const answer = await send(readChatText("What cards do I own?", { decks: [], wishlists: [], binders: [] }));
    expect(answer.blocks).toEqual([{ kind: "text", text: "2 cards in your 2 binders." }]);
  });

  it("resolves articles and copy wording without dropping real article names", async () => {
    server(
      {
        "a sol ring": [],
        "sol ring": [match(1, "Sol Ring")],
        "an offer you can't refuse": [match(2, "An Offer You Can't Refuse")],
      },
      [
        { number: 1, name: "Sol Ring" },
        { number: 2, name: "An Offer You Can't Refuse" },
      ],
    );
    const known = { decks: [], wishlists: [], binders: [] };
    const ring = await send(readChatText("Do I own a Sol Ring?", known));
    expect(ring.blocks).toEqual([{ kind: "text", text: "You don't own Sol Ring." }]);
    expect(ring.about).toMatchObject([{ name: "Sol Ring" }]);
    const copies = await send(readChatText("How many copies of Sol Ring do I own?", known));
    expect(copies.blocks).toEqual([{ kind: "text", text: "You don't own Sol Ring." }]);
    const offer = await send(readChatText("Do I own An Offer You Can't Refuse?", known));
    expect(offer.blocks).toEqual([{ kind: "text", text: "You don't own An Offer You Can't Refuse." }]);
    expect(offer.about).toMatchObject([{ name: "An Offer You Can't Refuse" }]);
  });

  it("keeps article-prefixed unknown and ambiguous owned queries safe", async () => {
    server(
      {
        "a zzz": [],
        zzz: [],
        "a bolt": [],
        bolt: [match(1, "Lightning Bolt"), match(2, "Firebolt")],
      },
      [
        { number: 1, name: "Lightning Bolt" },
        { number: 2, name: "Firebolt" },
      ],
    );
    const known = { decks: [], wishlists: [], binders: [] };
    const unknown = await send(readChatText("Do I own a Zzz?", known));
    expect(unknown.blocks).toEqual([{ kind: "text", text: "No card matches “a Zzz”." }]);
    expect(unknown.foundNothing).toBe(true);
    const quoted = await send(readChatText('Do I own "a Zzz"?', known));
    expect(quoted.blocks).toEqual([{ kind: "text", text: "No card matches “a Zzz”." }]);
    expect(quoted.foundNothing).toBe(true);
    const ambiguous = await send(readChatText("Do I own a Bolt?", known));
    expect(ambiguous.blocks[0]).toEqual({ kind: "text", text: "Which card do you mean?" });
  });
});

describe("cardPrice", () => {
  it("returns a cards block with the default printing price", async () => {
    server({ opt: [match(1, "Opt")] }, [{ number: 1, name: "Opt", price: "1.25" }]);
    const answer = await send({ kind: "cardPrice", card: { by: "name", name: "Opt" } });
    const block = answer.blocks[0]!;
    expect(block.kind).toBe("cards");
    if (block.kind !== "cards") return;
    expect(block.cards[0]).toMatchObject({
      name: "Opt",
      printingId: printing(1),
      price: "$1.25",
    });
  });

  it("says when there is no current price", async () => {
    server({ opt: [match(1, "Opt")] }, [{ number: 1, name: "Opt", price: null }]);
    const answer = await send({ kind: "cardPrice", card: { by: "name", name: "Opt" } });
    expect(answer.blocks).toEqual([{ kind: "text", text: "No current price for Opt." }]);
    expect(answer.about).toMatchObject([{ name: "Opt", oracleId: oracle(1) }]);
  });

  it("reads possessive and article price questions", async () => {
    server(
      {
        "what's sol ring's": [],
        "a sol ring": [],
        "sol ring": [match(1, "Sol Ring")],
        "an offer you can't refuse": [match(2, "An Offer You Can't Refuse")],
        "offer you can't refuse": [],
      },
      [
        { number: 1, name: "Sol Ring", price: "1.25" },
        { number: 2, name: "An Offer You Can't Refuse", price: "3.10" },
      ],
    );
    const known = { decks: [], wishlists: [], binders: [] };
    const possessive = await send(readChatText("What's Sol Ring's price?", known));
    expect(possessive.blocks[0]).toMatchObject({ kind: "cards", cards: [{ name: "Sol Ring", price: "$1.25" }] });
    const article = await send(readChatText("How much is a Sol Ring?", known));
    expect(article.blocks[0]).toMatchObject({ kind: "cards", cards: [{ name: "Sol Ring", price: "$1.25" }] });
    const exact = await send(readChatText("How much is An Offer You Can't Refuse?", known));
    expect(exact.blocks[0]).toMatchObject({
      kind: "cards",
      cards: [{ name: "An Offer You Can't Refuse", price: "$3.10" }],
    });
    const lowercase = await send(readChatText("How much is an offer you can't refuse?", known));
    expect(lowercase.blocks[0]).toMatchObject({
      kind: "cards",
      cards: [{ name: "An Offer You Can't Refuse", price: "$3.10" }],
    });
  });

  it("marks a missing card name as found nothing but not a missing previous card", async () => {
    server({}, []);
    const named = await send({ kind: "cardPrice", card: { by: "name", name: "Zzz" } });
    expect(named.blocks).toEqual([{ kind: "text", text: "No card matches “Zzz”." }]);
    expect(named.foundNothing).toBe(true);
    const previous = await send({ kind: "cardPrice", card: { by: "last" } });
    expect(previous.blocks).toEqual([{ kind: "text", text: "Which card do you mean?" }]);
    expect(previous.foundNothing).toBeUndefined();
  });
});

describe("compare", () => {
  it("names the cheaper card and the difference", async () => {
    server({ opt: [match(1, "Opt")], ponder: [match(2, "Ponder")] }, [
      { number: 1, name: "Opt", price: "0.12" },
      { number: 2, name: "Ponder", price: "0.24" },
    ]);
    const answer = await send({
      kind: "compare",
      cards: [
        { by: "name", name: "Opt" },
        { by: "name", name: "Ponder" },
      ],
      pick: "both",
    });
    expect(answer.blocks[0]).toMatchObject({
      kind: "table",
      caption: "Price comparison",
      rows: [
        { label: "Opt", value: "$0.12" },
        { label: "Ponder", value: "$0.24" },
      ],
    });
    expect(answer.blocks[1]).toEqual({ kind: "text", text: "Opt costs $0.12 less." });
    expect(answer.compared?.map((item) => item.amount)).toEqual(["0.12", "0.24"]);
  });

  it("uses 'more' when asked for the dearer card", async () => {
    server({ opt: [match(1, "Opt")], ponder: [match(2, "Ponder")] }, [
      { number: 1, name: "Opt", price: "0.12" },
      { number: 2, name: "Ponder", price: "0.24" },
    ]);
    const answer = await send({
      kind: "compare",
      cards: [
        { by: "name", name: "Opt" },
        { by: "name", name: "Ponder" },
      ],
      pick: "dearer",
    });
    expect(answer.blocks[1]).toEqual({ kind: "text", text: "Ponder costs $0.12 more." });
  });

  it("says when they cost the same", async () => {
    server({ opt: [match(1, "Opt")], ponder: [match(2, "Ponder")] }, [
      { number: 1, name: "Opt", price: "0.12" },
      { number: 2, name: "Ponder", price: "0.12" },
    ]);
    const answer = await send({
      kind: "compare",
      cards: [
        { by: "name", name: "Opt" },
        { by: "name", name: "Ponder" },
      ],
      pick: "both",
    });
    expect(answer.blocks[1]).toEqual({ kind: "text", text: "They cost the same." });
  });

  it("says which card has no price and names no winner", async () => {
    server({ opt: [match(1, "Opt")], ponder: [match(2, "Ponder")] }, [
      { number: 1, name: "Opt", price: "0.12" },
      { number: 2, name: "Ponder", price: null },
    ]);
    const answer = await send({
      kind: "compare",
      cards: [
        { by: "name", name: "Opt" },
        { by: "name", name: "Ponder" },
      ],
      pick: "cheaper",
    });
    const text = answer.blocks[1];
    expect(text).toEqual({ kind: "text", text: "No current price for Ponder." });
    expect(JSON.stringify(answer)).not.toContain("cheaper by");
  });

  it("uses the previous comparison and asks when there is none", async () => {
    const card = (name: string, amount: string): ComparedCard => ({
      card: { oracleId: oracle(1), name, detail: "1 mana · Instant · own 0", price: `$${amount}` },
      amount,
    });
    const compared: [ComparedCard, ComparedCard] = [card("Opt", "0.12"), card("Ponder", "0.24")];
    const previous = await send({ kind: "compare", cards: null, pick: "cheaper" }, context({ compared }));
    expect(previous.blocks[1]).toEqual({ kind: "text", text: "Opt costs $0.12 less." });
    expect(await send({ kind: "compare", cards: null, pick: "cheaper" })).toEqual({
      blocks: [{ kind: "text", text: "Which two cards should I compare?" }],
    });
  });

  it("keeps the other card when one name is ambiguous", async () => {
    server({ bolt: [match(1, "Lightning Bolt"), match(2, "Firebolt")], opt: [match(3, "Opt")] }, [
      { number: 1, name: "Lightning Bolt" },
      { number: 2, name: "Firebolt" },
      { number: 3, name: "Opt" },
    ]);
    const answer = await send({
      kind: "compare",
      cards: [
        { by: "name", name: "Bolt" },
        { by: "name", name: "Opt" },
      ],
      pick: "both",
    });
    expect(answer.blocks[0]).toEqual({ kind: "text", text: "Which card do you mean?" });
    const choices = answer.blocks[1];
    if (choices?.kind !== "choices") throw new Error("expected choices");
    expect(choices.choices[0]!.intent).toEqual({
      kind: "compare",
      cards: [
        {
          by: "id",
          oracleId: oracle(1),
          name: "Lightning Bolt",
          printingId: printing(1),
          finish: "nonfoil",
        },
        { by: "name", name: "Opt" },
      ],
      pick: "both",
    });
  });
});

describe("help, unclear and refuse", () => {
  it("help lists six example intents", async () => {
    const answer = await send({ kind: "help" });
    expect(answer.blocks[0]).toEqual({
      kind: "text",
      text: "Ask me about your cards, decks, binders and wishlists.",
    });
    const choices = answer.blocks[1];
    if (choices?.kind !== "choices") throw new Error("expected choices");
    expect(choices.choices.map((choice) => choice.label)).toEqual([
      "Find Sol Ring",
      "How much is Sol Ring?",
      "What does it still need?",
      "Wishlist Sol Ring",
      "Add Sol Ring to this deck",
      "Build a dragon deck",
    ]);
    expect(choices.choices.map((choice) => choice.intent.kind)).toEqual([
      "find",
      "cardPrice",
      "facts",
      "change",
      "change",
      "build",
    ]);
  });

  it("unclear what offers a card search for short text only", async () => {
    const short = await send({ kind: "unclear", reason: "what", text: "blue dragons" });
    expect(short.blocks).toEqual([
      { kind: "text", text: "I can only help with your cards, decks, binders and wishlists." },
      {
        kind: "choices",
        choices: [
          {
            label: "Search cards for “blue dragons”",
            intent: { kind: "find", query: "blue dragons", owned: false },
          },
        ],
      },
    ]);
    const long = await send({ kind: "unclear", reason: "what", text: "one two three four five six" });
    expect(long.blocks).toEqual([
      { kind: "text", text: "I can only help with your cards, decks, binders and wishlists." },
    ]);
    expect(await send({ kind: "unclear", reason: "which-card", text: "" })).toEqual({
      blocks: [{ kind: "text", text: "Which card do you mean?" }],
    });
    expect(await send({ kind: "unclear", reason: "one-at-a-time", text: "" })).toEqual({
      blocks: [{ kind: "text", text: "One change at a time, please." }],
    });
    expect(await send({ kind: "unclear", reason: "use-buttons", text: "" })).toEqual({
      blocks: [{ kind: "text", text: "Please use the buttons on the review card." }],
    });
  });

  it("refuses web, game results and binder changes with their own wording", async () => {
    expect(await send({ kind: "refuse", reason: "web" })).toEqual({
      blocks: [{ kind: "text", text: "I can't look things up online. I only know what is in your archive." }],
    });
    expect(await send({ kind: "refuse", reason: "no-results" })).toEqual({
      blocks: [{ kind: "text", text: "I don't have game results for your decks." }],
    });
    expect(await send({ kind: "refuse", reason: "binder-change" })).toEqual({
      blocks: [{ kind: "text", text: "I can't change binders here. Open the binder to do that." }],
    });
    expect(await send({ kind: "refuse", reason: "delete-list" })).toEqual({
      blocks: [{ kind: "text", text: "I can't delete a deck, wishlist or binder. Use its own menu for that." }],
    });
  });

  it("says plainly what it can't do yet", async () => {
    const say = (text: string): ChatAnswer => ({ blocks: [{ kind: "text", text }] });
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        const parsed = new URL(url, "http://localhost");
        if (parsed.pathname === "/api/wishlists" && (init?.method ?? "GET") === "GET")
          return Response.json({ wishlists: [] });
        if (parsed.pathname === "/api/deck-kit/read-request" && init?.method === "POST")
          return Response.json({ status: "missing-card-cache" });
        if (parsed.pathname === "/api/wishlists" && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { name: string };
          return Response.json({
            wishlistId: oracle(7),
            name: body.name,
            accentColor: null,
            coverImage: null,
            revision: 0,
            createdAt: "2026-11-01T00:00:00.000Z",
            updatedAt: null,
            entries: 0,
            copies: 0,
            value: { currency: "USD", amount: null, unknownPrices: 0 },
            items: [],
            printingLabels: {},
            facts: [],
            owned: {},
          });
        }
        throw new Error(`unexpected request ${url}`);
      }),
    );
    expect(await send({ kind: "change", target: { kind: "open" }, changes: [] })).toEqual({
      blocks: [{ kind: "text", text: "Open a deck or a wishlist first, or name one." }],
      foundNothing: true,
    });
    expect(await send({ kind: "makeWishlist", name: "Gifts" })).toEqual({
      blocks: [
        { kind: "text", text: "Made the wishlist Gifts." },
        { kind: "link", label: "Open wishlist", hash: `#wishlist/${oracle(7)}` },
      ],
    });
    expect(await send({ kind: "renameWishlist", from: null, to: "Friday" })).toEqual({
      blocks: [
        { kind: "text", text: "You have no wishlist yet." },
        {
          kind: "choices",
          choices: [{ label: "Make a wishlist called Wishlist", intent: { kind: "makeWishlist", name: "Wishlist" } }],
        },
      ],
    });
    expect(await send({ kind: "build", request: "build a deck" })).toEqual(
      say(
        "The card data for building decks isn't here yet. In Settings, open Card updates and press Update now, then try again.",
      ),
    );
  });

  it("sends a change to the deck or wishlist it names and never to a binder", async () => {
    const say = (text: string): ChatAnswer => ({ blocks: [{ kind: "text", text }] });
    const changes = [{ op: "add" as const, card: { by: "name" as const, name: "Opt" }, count: 1 }];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) => {
        if (String(input).endsWith("/api/wishlists")) return Response.json({ wishlists: [] });
        if (String(input).endsWith("/api/decks")) return Response.json({ decks: [] });
        throw new Error(`unexpected request ${String(input)}`);
      }),
    );
    const open = { kind: "change" as const, target: { kind: "open" as const }, changes };
    const named = (kind: "deck" | "wishlist" | "binder", name: string | null) =>
      ({ kind: "change", target: { kind, name }, changes }) as const;
    expect(await send(open, context({ place: { kind: "binder", collectionId: oracle(8) } }))).toEqual(
      say("I can't change binders here. Open the binder to do that."),
    );
    expect(await send(open, context({ place: { kind: "precon", preconId: "p" } }))).toEqual(
      say("Add this precon to your decks first."),
    );
    expect(await send(named("deck", null))).toEqual(say("Open a deck first, or name one."));
    expect(await send(named("deck", "Trade"))).toEqual({
      blocks: [{ kind: "text", text: "I can't find a deck called Trade." }],
      foundNothing: true,
    });
    expect(await send(named("wishlist", "Trade"))).toEqual({
      blocks: [{ kind: "text", text: "I can't find a wishlist called Trade." }],
      foundNothing: true,
    });
    expect((await send(named("wishlist", null))).blocks[0]).toEqual({
      kind: "text",
      text: "You have no wishlist yet.",
    });
  });

  it("sends deck, wishlist and binder questions to their own answers", async () => {
    const ask = { blocks: [{ kind: "text", text: "Open a wishlist first, or name one." }] };
    expect(await send({ kind: "facts", about: "size", of: { kind: "wishlist", name: null } })).toEqual(ask);
    expect(await send({ kind: "price", of: { kind: "wishlist", name: null }, view: "total" })).toEqual(ask);
  });

  it("looks for matching cards when 'show me' names no single card", async () => {
    server({ dragons: [], dragon: [match(1, "Dragon Egg"), match(2, "Dragon Hatchling")] }, [
      { number: 1, name: "Dragon Egg" },
      { number: 2, name: "Dragon Hatchling" },
    ]);
    const answer = await send({ kind: "open", card: { by: "name", name: "dragons" } });
    expect(answer.blocks[0]).toMatchObject({
      kind: "cards",
      cards: [{ name: "Dragon Egg" }, { name: "Dragon Hatchling" }],
      more: 0,
    });
  });

  it("does not claim an exact count for a full name search page", async () => {
    const cards = Array.from({ length: 100 }, (_, index) => ({ number: index + 1, name: `Fixture ${index + 1}` }));
    server({ fixture: cards.map((card) => match(card.number, card.name)) }, cards);
    const answer = await send({ kind: "find", query: "fixture", owned: true });
    expect(answer.blocks[0]).toMatchObject({ kind: "cards", cards: expect.any(Array), more: null });
    expect((answer.blocks[0] as { cards: unknown[] }).cards).toHaveLength(8);
  });

  it("lists dragons instead of asking which card called Dragons… is meant", async () => {
    server({ dragons: [match(1, "Dragonstorm"), match(2, "Dragonshift")], dragon: [match(3, "Dragon Egg")] }, [
      { number: 1, name: "Dragonstorm" },
      { number: 2, name: "Dragonshift" },
      { number: 3, name: "Dragon Egg", manaCost: "", typeLine: "Land" },
    ]);
    const answer = await send({ kind: "open", card: { by: "name", name: "dragons" } });
    expect(answer.blocks[0]).toMatchObject({
      kind: "cards",
      cards: [{ name: "Dragon Egg", detail: "Land · own 0" }],
      search: true,
    });
  });

  it("asks which card when 'it' or 'the first one' has no card behind it", async () => {
    server({}, []);
    for (const card of [{ by: "last" } as const, { by: "result", position: 1 } as const])
      expect((await send({ kind: "cardPrice", card })).blocks).toEqual([
        { kind: "text", text: "Which card do you mean?" },
      ]);
  });

  it("takes 'how much is it' as the open wishlist when no card was shown", async () => {
    const calls = server({}, []);
    await send(
      { kind: "cardPrice", card: { by: "last" } },
      context({ place: { kind: "wishlist", wishlistId: oracle(9) } }),
    ).catch(() => undefined);
    expect(calls).toEqual([`/api/wishlists/${oracle(9)}`]);
  });

  it("rejects when a read fails", async () => {
    server({ opt: [match(1, "Opt")] }, [{ number: 1, name: "Opt" }], { fail: "printing-counts" });
    await expect(send({ kind: "cardPrice", card: { by: "name", name: "Opt" } })).rejects.toThrow();
  });
});
