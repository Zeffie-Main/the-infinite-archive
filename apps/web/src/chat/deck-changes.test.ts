import { deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildConstructionEntry, type ConstructionCard } from "../decks/construction-entry.js";
import type { DeckEditorActions } from "../decks/deck-screen-types.js";
import type { ChatContext } from "./answer-types.js";
import { changeDeck, planDeckChange } from "./deck-changes.js";
import type { ChatChange } from "./intent.js";

vi.mock("./resolve-card.js", () => ({
  resolveCard: vi.fn(async (ref) => {
    if (ref.name === "Pon")
      return {
        choices: [
          { oracleId: ponder.oracleId, name: "Ponder" },
          { oracleId: island.oracleId, name: "Pondering Mage" },
        ],
        more: 0,
      };
    const card = ref.name === "Island" ? island : ref.name === "Ponder" ? ponder : null;
    return card
      ? {
          card: {
            oracleId: card.oracleId,
            name: card.canonicalName,
            detail: "",
            price: card === island ? "$0.25" : "$4.08",
          },
        }
      : { missing: ref.name };
  }),
  searchCardMatches: vi.fn(async (name) => {
    if (name === "2 Ponder") return [{ ...ponder, matchedName: name }];
    return name === "Ponder" ? [{ ...ponder, ...printing }] : [];
  }),
}));

vi.mock("../cards/printing-wire.js", () => ({
  requireBrowserResult: () => ({ card: { versionKind: "paper" }, variants: [] }),
}));

const island = { oracleId: "e9e56c58-51e9-4f96-8197-c6e044de995c", canonicalName: "Island" };
const ponder = { oracleId: "de6ba25f-2635-433d-8c20-57c2110c0c91", canonicalName: "Ponder" };
const printing = {
  printingId: "1c66d154-a5c7-4d3d-b2be-2a385bfbafa8",
  defaultFinish: "nonfoil",
} as const;
const row = (
  quantity: number,
  board: Parameters<typeof buildConstructionEntry>[1] = "mainboard",
  card: ConstructionCard = island,
) => buildConstructionEntry({ ...card, quantity }, board, crypto.randomUUID());
const change = (op: "add" | "remove" | "set", count: number | null, card = island) => ({
  op,
  count,
  card,
  entryId: crypto.randomUUID(),
});

describe("planDeckChange", () => {
  it("adds one mainboard copy by default and raises the chosen printing", () => {
    const locked = row(2, "mainboard", { ...island, ...printing });
    const unlocked = row(2);
    expect(planDeckChange([], [change("add", null, { ...island, ...printing })])).toMatchObject({
      entries: [{ board: "mainboard", quantity: 1, printing: locked.printing }],
    });
    expect(planDeckChange([unlocked, locked], [change("add", 2, { ...island, ...printing })])).toMatchObject({
      entries: [unlocked, { ...locked, quantity: 4 }],
    });
  });

  it("carries the paper refusal and refuses invalid quantities", () => {
    expect(planDeckChange([], [{ ...change("add", 1), paperRefusal: "Paper only." }])).toEqual({
      error: "Paper only.",
    });
    for (const count of [-1, 1.5, 10_001]) {
      expect(planDeckChange([], [change("add", count)])).toHaveProperty("error");
    }
    expect(planDeckChange([row(10_000)], [change("add", 1)])).toHaveProperty("error");
  });

  it("removes unlocked copies first, then the last printing, before considering other boards", () => {
    const first = row(3, "mainboard", { ...island, ...printing });
    const unlocked = row(1);
    const last = row(3, "mainboard", { ...island, ...printing });
    const side = row(2, "sideboard");
    const maybe = row(4, "maybeboard");
    expect(planDeckChange([first, unlocked, last, side, maybe], [change("remove", 2)])).toMatchObject({
      entries: [first, { ...last, quantity: 2 }, side, maybe],
    });
    expect(planDeckChange([first, side, maybe], [change("remove", null)])).toMatchObject({ entries: [side, maybe] });
    expect(planDeckChange([side, maybe], [change("remove", null)])).toMatchObject({ entries: [maybe] });
    expect(planDeckChange([maybe], [change("remove", null)])).toMatchObject({ entries: [] });
    expect(planDeckChange([side, maybe], [change("remove", 3)])).toEqual({
      error: "There are only 2 Island in this deck.",
    });
  });

  it("sets the first occupied board, raises its first row, and lowers it using removal order", () => {
    const first = row(2, "sideboard", { ...island, ...printing });
    const unlocked = row(1, "sideboard");
    expect(planDeckChange([first, unlocked], [change("set", 4)])).toMatchObject({
      entries: [{ ...first, quantity: 3 }, unlocked],
    });
    expect(planDeckChange([first, unlocked], [change("set", 2)])).toMatchObject({ entries: [first] });
    expect(planDeckChange([first, unlocked], [change("set", 0)])).toMatchObject({ entries: [] });
    expect(planDeckChange([row(24)], [change("set", 24)])).toEqual({ error: "There are already 24 Island." });
    expect(planDeckChange([], [change("set", 2)])).toMatchObject({ entries: [{ board: "mainboard", quantity: 2 }] });
  });

  it("refuses to change a commander", () => {
    for (const op of ["add", "remove", "set"] as const) {
      expect(planDeckChange([row(1, "commander")], [change(op, 1)])).toEqual({
        error: "Change the commander in the deck itself.",
      });
    }
  });

  it("plans both halves of a swap or returns only the error and leaves the input untouched", () => {
    const original = [row(1)];
    expect(planDeckChange(original, [change("remove", 1), change("add", 1, ponder)])).toMatchObject({
      entries: [{ name: "Ponder" }],
      deltas: [{ quantity: -1 }, { quantity: 1 }],
    });
    expect(planDeckChange(original, [change("add", 1), change("remove", 1, ponder)])).toEqual({
      error: "Ponder isn't in this deck.",
    });
    expect(original).toMatchObject([{ name: "Island", quantity: 1 }]);
  });
});

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";
const target = { deckId, title: "Beginner Dragons" };
const swap: ChatChange[] = [
  { op: "remove", card: { by: "name", name: "Island" }, count: 1 },
  { op: "add", card: { by: "name", name: "Ponder" }, count: 1 },
];
const context = (deckEditor: ChatContext["deckEditor"] = null): ChatContext => ({
  place: { kind: "binder", collectionId: null },
  cards: [],
  compared: null,
  signal: new AbortController().signal,
  writeToken: "write",
  deckEditor,
});

function editorContext(editFrom: DeckEditorActions["editFrom"]) {
  return context({
    deckId,
    actions: {
      editFrom,
      changeQuantity: vi.fn(),
      remove: vi.fn(),
      moveCopy: vi.fn(),
      moveBoard: vi.fn(),
      saveTokenPrinting: vi.fn(),
      retrySave: vi.fn(),
    },
  });
}

function savedDeck() {
  const unknown = { state: "unknown", reason: "not-provided" };
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-12-10T00:00:00Z",
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-12-10T00:00:00Z",
      title: target.title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries: [row(1)],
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

describe("changeDeck", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reviews the unsaved contents of a hidden deck named in chat and applies through its editor", async () => {
    const reviewed = [row(2, "sideboard")];
    const apply = vi.fn<DeckEditorActions["editFrom"]["apply"]>(async (_before, _next, success) => success);
    const editFrom = { deckId, buildMode: true, entries: () => reviewed, apply };
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => Response.json({}));
    vi.stubGlobal("fetch", fetch);
    const result = await changeDeck(target, swap, editorContext(editFrom));
    const review = result.blocks[0];
    expect(review).toMatchObject({
      kind: "review",
      title: "Change Beginner Dragons?",
      rows: [
        { delta: "−1", label: "Island (Sideboard)", card: { price: "$0.25" } },
        { delta: "+1", label: "Ponder", card: { price: "$4.08" } },
      ],
      notes: ["Costs $3.83 more."],
    });
    expect(apply).not.toHaveBeenCalled();
    if (review?.kind !== "review") throw new Error("Expected review");
    expect(await review.run()).toMatchObject({
      blocks: [{ text: "Done: −1 Island, +1 Ponder. It's in your draft. Press Save in the deck to keep it." }],
    });
    expect(apply).toHaveBeenCalledExactlyOnceWith(
      reviewed,
      [expect.objectContaining({ ...reviewed[0], quantity: 1 }), expect.objectContaining({ name: "Ponder" })],
      "Done: −1 Island, +1 Ponder.",
    );
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([expect.stringContaining("/api/cards/printings")]);
    apply.mockResolvedValueOnce("The deck changed since. Ask again.");
    expect(await review.run()).toMatchObject({ blocks: [{ text: "The deck changed since. Ask again." }] });
  });

  it("offers the matching cards as buttons that keep the deck and the rest of the change", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const editFrom = { deckId, buildMode: false, entries: () => [row(2)], apply: vi.fn() };
    const unclear: ChatChange[] = [swap[0]!, { op: "add", card: { by: "name", name: "Pon" }, count: 1 }];
    const [, choices] = (await changeDeck(target, unclear, editorContext(editFrom))).blocks;
    if (choices?.kind !== "choices") throw new Error("Expected choices");
    expect(choices.choices.map(({ label }) => label)).toEqual(["Ponder", "Pondering Mage"]);
    expect(choices.choices[0]!.intent).toEqual({
      kind: "change",
      target: { kind: "deck", name: target.title },
      changes: [swap[0], { ...unclear[1], card: { by: "id", oracleId: ponder.oracleId, name: "Ponder" } }],
    });
  });

  it("says where to change the commander instead of looking for a card with that name", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const editFrom = { deckId, buildMode: false, entries: () => [row(2)], apply: vi.fn() };
    const cut: ChatChange[] = [{ op: "remove", card: { by: "name", name: "the commander" }, count: null }];
    expect(await changeDeck(target, cut, editorContext(editFrom))).toEqual({
      blocks: [{ kind: "text", text: "Change the commander in the deck itself." }],
    });
  });

  it("marks a missing card answer so the local AI can read it", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const editFrom = { deckId, buildMode: false, entries: () => [row(2)], apply: vi.fn() };
    expect(
      await changeDeck(
        target,
        [{ op: "remove", card: { by: "name", name: "Zzz" }, count: null }],
        editorContext(editFrom),
      ),
    ).toEqual({
      blocks: [{ kind: "text", text: "No card matches “Zzz”." }],
      foundNothing: true,
    });
  });

  it("uses one copy when the full quantity phrase resolves as a card name", async () => {
    const editFrom = { deckId, buildMode: false, entries: () => [], apply: vi.fn() };
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => Response.json({})),
    );
    const result = await changeDeck(
      target,
      [{ op: "add", card: { by: "name", name: "Ponder" }, count: 2, phrase: "2 Ponder" }],
      editorContext(editFrom),
    );
    expect(result.blocks).toMatchObject([{ kind: "review", rows: [{ delta: "+1" }] }]);
  });

  it.each([
    [
      "moved head",
      () =>
        Response.json(
          { error: "Deck changed after it was read; refresh before applying a new version" },
          { status: 409 },
        ),
      "The deck changed since. Ask again.",
    ],
    [
      "unknown result",
      () => {
        throw new Error("Connection lost");
      },
      "I can't tell if that was saved. Open the deck to check.",
    ],
  ])("sends one guarded save to a closed deck and reports %s", async (_case, response, message) => {
    const document = savedDeck();
    const catalogReview = {
      version: 1,
      storeId: crypto.randomUUID(),
      generationId: crypto.randomUUID(),
      dependencySetId: "a".repeat(64),
      activationSequence: "1",
      referenceEpoch: "1",
      gateRevision: "1",
      sourceSnapshotId: crypto.randomUUID(),
    };
    const fetch = vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === "POST") return response();
      return Response.json(url === `/api/decks/${deckId}` ? { document, catalogReview } : {});
    });
    vi.stubGlobal("fetch", fetch);
    const review = (await changeDeck(target, swap, context())).blocks[0];
    expect(fetch.mock.calls.some(([, init]) => init?.method === "POST")).toBe(false);
    if (review?.kind !== "review") throw new Error("Expected review");
    expect(await review.run()).toMatchObject({ blocks: [{ text: message }] });
    const writes = fetch.mock.calls.filter(([, init]) => init?.method === "POST");
    expect(writes).toHaveLength(1);
    expect(writes[0]?.[0]).toBe(`/api/decks/${deckId}/versions`);
    expect(JSON.parse(String(writes[0]?.[1]?.body))).toMatchObject({
      expectedActiveVersionId: versionId,
      expectedCatalogReview: catalogReview,
      document: { version: { entries: [{ name: "Ponder", quantity: 1 }] } },
    });
  });
});
