import { afterEach, describe, expect, it, vi } from "vitest";
import { collectionPrintingCountsSchema } from "@mtg-tool/shared";
import type { ChatCard, ChatContext } from "./answer-types.js";
import { loadChatCard, resolveCard } from "./resolve-card.js";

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

const picker = (number: number, name: string, price: string | null, extra: Record<string, unknown> = {}) => ({
  state: "resolved",
  faces: [face(name, "{6}{R}{R}", "Legendary Creature — Dragon")],
  variants: [
    {
      printingId: printing(number),
      canonicalName: name,
      setCode: "tst",
      setName: "Test set",
      collectorNumber: String(number),
      language: "en",
      finish: "nonfoil",
      eligible: true,
      comparisonPrice:
        price === null
          ? { state: "unknown", reason: "not-in-source" }
          : { state: "known", amount: price, observationId: 1 },
      ...extra,
    },
  ],
});

type CardFixture = { number: number; name: string; price?: string | null };

function server(search: Record<string, unknown[]>, cards: CardFixture[], counts: Record<string, unknown[]> = {}) {
  const calls: string[] = [];
  const byOracle = new Map(cards.map((card) => [oracle(card.number), card]));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      calls.push(url);
      const parsed = new URL(url, "http://localhost");
      if (parsed.pathname === "/api/cards/search") {
        const query = parsed.searchParams.get("q") ?? "";
        return Response.json({ query, matches: search[query.toLowerCase()] ?? [] });
      }
      if (parsed.pathname === "/api/cards/printing-picker") {
        const oracleId = parsed.searchParams.get("oracleId") ?? "";
        const card = byOracle.get(oracleId);
        if (!card) return Response.json({ state: "unresolved" }, { status: 404 });
        return Response.json(picker(card.number, card.name, card.price ?? null));
      }
      if (parsed.pathname === "/api/collection/printing-counts") {
        return Response.json({ counts: counts[parsed.searchParams.get("oracleId") ?? ""] ?? [] });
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

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("resolveCard", () => {
  it("takes one exact match even when other cards contain the words", async () => {
    server(
      {
        "fixture dawn": [match(1, "Fixture Dawn"), match(2, "Fixture Dawn Extra")],
      },
      [
        { number: 1, name: "Fixture Dawn", price: "3.91" },
        { number: 2, name: "Fixture Dawn Extra" },
      ],
    );
    const result = await resolveCard({ by: "name", name: "Fixture Dawn" }, context());
    expect(result).toMatchObject({
      card: {
        oracleId: oracle(1),
        name: "Fixture Dawn",
        printingId: printing(1),
        detail: "8 mana · Creature · own 0",
        price: "$3.91",
      },
    });
  });

  it("ignores accents and apostrophe style on an exact match", async () => {
    server(
      {
        "lim-dul's vault": [match(1, "Lim-Dûl's Vault")],
        "sarkhan’s triumph": [match(2, "Sarkhan's Triumph")],
      },
      [
        { number: 1, name: "Lim-Dûl's Vault" },
        { number: 2, name: "Sarkhan's Triumph" },
      ],
    );
    const accented = await resolveCard({ by: "name", name: "Lim-Dul's Vault" }, context());
    expect("card" in accented && accented.card.name).toBe("Lim-Dûl's Vault");
    const apostrophe = await resolveCard({ by: "name", name: "Sarkhan’s Triumph" }, context());
    expect("card" in apostrophe && apostrophe.card.name).toBe("Sarkhan's Triumph");
  });

  it("matches the face name of a two-sided card", async () => {
    server(
      {
        fire: [match(1, "Fire // Ice", { matchedName: "Fire", matchKind: "face" })],
      },
      [{ number: 1, name: "Fire // Ice" }],
    );
    const result = await resolveCard({ by: "name", name: "Fire" }, context());
    expect("card" in result && result.card.name).toBe("Fire // Ice");
  });

  it("prefers the card with that whole name over a two-sided card with a face of that name", async () => {
    server(
      {
        fire: [match(1, "Fire // Ice", { matchedName: "Fire", matchKind: "face" }), match(2, "Fire")],
      },
      [
        { number: 1, name: "Fire // Ice" },
        { number: 2, name: "Fire" },
      ],
    );
    const result = await resolveCard({ by: "name", name: "Fire" }, context());
    expect("card" in result && result.card.name).toBe("Fire");
  });

  it("takes a plural s off once and tries an exact match", async () => {
    const calls = server(
      {
        islands: [],
        island: [match(1, "Island")],
      },
      [{ number: 1, name: "Island" }],
    );
    const result = await resolveCard({ by: "name", name: "Islands" }, context());
    expect("card" in result && result.card.name).toBe("Island");
    expect(calls.some((url) => url.includes("q=Islands"))).toBe(true);
    expect(calls.some((url) => url.includes("q=Island"))).toBe(true);
  });

  it("tries the phrase first and only accepts an exact full-name match", async () => {
    server(
      {
        "seven dwarves": [match(1, "Seven Dwarves")],
        dwarves: [match(1, "Seven Dwarves")],
      },
      [{ number: 1, name: "Seven Dwarves" }],
    );
    const phrase = await resolveCard({ by: "name", name: "Dwarves" }, context(), "Seven Dwarves");
    expect("card" in phrase && phrase.card.name).toBe("Seven Dwarves");
    const noPhrase = await resolveCard({ by: "name", name: "Dwarves" }, context());
    expect("choices" in noPhrase && noPhrase.choices.map((card) => card.name)).toEqual(["Seven Dwarves"]);
  });

  it("does not use a non-exact phrase result and falls back to the name", async () => {
    server(
      {
        "seven dwarves": [match(2, "Seven Dwarves Plus")],
        dwarves: [match(1, "Seven Dwarves")],
      },
      [
        { number: 1, name: "Seven Dwarves" },
        { number: 2, name: "Seven Dwarves Plus" },
      ],
    );
    const result = await resolveCard({ by: "name", name: "Dwarves" }, context(), "Seven Dwarves");
    expect("choices" in result && result.choices.map((card) => card.name)).toEqual(["Seven Dwarves"]);
  });

  it("returns choices for several loose matches and never takes the first hit", async () => {
    const names = [
      "Lightning Bolt",
      "Firebolt",
      "Thunderbolt",
      "Bolt Hound",
      "Bolt Bend",
      "Bolt of",
      "More Bolt",
      "Extra Bolt",
    ];
    server(
      { bolt: names.map((name, index) => match(index + 1, name)) },
      names.map((name, index) => ({ number: index + 1, name })),
    );
    const result = await resolveCard({ by: "name", name: "Bolt" }, context());
    expect("choices" in result).toBe(true);
    if (!("choices" in result)) return;
    expect(result.choices).toHaveLength(6);
    expect(result.more).toBe(2);
    expect(result.choices.map((card) => card.name)).toEqual(names.slice(0, 6));
  });

  it("tries the whole phrase first without inventing other articles", async () => {
    const calls = server({ "an offer you can't refuse": [match(3, "An Offer You Can't Refuse")] }, [
      { number: 3, name: "An Offer You Can't Refuse" },
    ]);
    const result = await resolveCard(
      { by: "name", name: "offer you can't refuse" },
      context(),
      "an offer you can't refuse",
    );
    expect("card" in result && result.card.name).toBe("An Offer You Can't Refuse");
    expect(calls.filter((url) => url.includes("/api/cards/search"))).toHaveLength(1);
  });

  it("returns the missing name when nothing matches", async () => {
    const calls = server({}, []);
    const result = await resolveCard({ by: "name", name: "Nothing Here" }, context());
    expect(result).toEqual({ missing: "Nothing Here" });
    expect(calls.some((url) => url.includes("q=Nothing"))).toBe(true);
  });

  it("uses the provided counts promise without a per-card counts request", async () => {
    const calls = server({}, [{ number: 1, name: "Fixture Card" }]);
    const counts = collectionPrintingCountsSchema.parse({
      counts: [
        {
          printingId: printing(1),
          finish: "nonfoil",
          quantity: 3,
          holders: [{ kind: "binder", collectionId: printing(9), displayName: "Blue", quantity: 3 }],
        },
      ],
    }).counts;
    const result = await loadChatCard(oracle(1), context().signal, {
      name: "Fixture Card",
      counts: Promise.resolve(counts),
    });
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0]!, "http://localhost").pathname).toBe("/api/cards/printing-picker");
    expect(result).toMatchObject({
      counts,
      card: { oracleId: oracle(1), name: "Fixture Card", detail: "8 mana · Creature · own 3" },
    });
  });

  it("reads result, last and id references without a search", async () => {
    const calls = server({ anything: [] }, [{ number: 1, name: "Opt", price: "0.50" }]);
    const cardA: ChatCard = {
      oracleId: oracle(1),
      name: "Opt",
      printingId: printing(1),
      detail: "1 mana · Instant · own 0",
      price: "$0.50",
    };
    const cardB: ChatCard = { ...cardA, oracleId: oracle(2), name: "Ponder" };
    const byResult = await resolveCard({ by: "result", position: 2 }, context({ cards: [cardA, cardB] }));
    expect("card" in byResult && byResult.card.name).toBe("Ponder");
    const byLast = await resolveCard({ by: "last" }, context({ cards: [cardA] }));
    expect("card" in byLast && byLast.card.name).toBe("Opt");
    const lastMany = await resolveCard({ by: "last" }, context({ cards: [cardA, cardB] }));
    expect("choices" in lastMany && lastMany.choices).toHaveLength(2);
    const beforeCalls = calls.length;
    const byId = await resolveCard(
      { by: "id", oracleId: oracle(1), name: "Opt", printingId: printing(1), finish: "nonfoil" },
      context(),
    );
    expect("card" in byId && byId.card.name).toBe("Opt");
    expect(calls.length).toBe(beforeCalls + 2);
  });
});
