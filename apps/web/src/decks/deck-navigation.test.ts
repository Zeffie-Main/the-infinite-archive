import { describe, expect, it } from "vitest";
import {
  type DeckCardNavigation,
  deckTokenNavigationEntries,
  keepShownOrder,
  keepShownOrderForDeck,
} from "./deck-navigation.js";

const row = (entryId: string, oracleId: string, extra: Partial<DeckCardNavigation> = {}): DeckCardNavigation => ({
  entryId,
  name: `Card ${entryId}`,
  oracleId,
  quantity: 1,
  printingLocked: true,
  editable: true,
  board: "mainboard",
  printingId: `printing-${entryId}`,
  ...extra,
});

const ids = (items: readonly DeckCardNavigation[]) => items.map((item) => item.entryId);

describe("keepShownOrder (#2080)", () => {
  it("keeps the shown rows in their order with fresh data and splits a new row after its oracle", () => {
    const current = [row("a", "o1", { quantity: 2 }), row("c", "o2")];
    const loaded = [row("c", "o2", { quantity: 4 }), row("b", "o1", { printingId: "p2" }), row("a", "o1")];
    const result = keepShownOrder(current, loaded);
    expect(ids(result)).toEqual(["a", "b", "c"]);
    expect(result[0]).toEqual(loaded[2]);
    expect(result[1]).toEqual(loaded[1]);
    expect(result[2]).toEqual(loaded[0]);
    // The new row follows the last kept row of the same oracle.
    const twoKept = keepShownOrder(
      [row("a", "o1"), row("c", "o1"), row("d", "o2")],
      [row("d", "o2"), row("a", "o1"), row("c", "o1"), row("n", "o1")],
    );
    expect(ids(twoKept)).toEqual(["a", "c", "n", "d"]);
  });

  it("keeps a replacement row in the gone row's place", () => {
    const current = [row("a", "o1"), row("c", "o2")];
    const loaded = [row("c", "o2"), row("b", "o1")];
    expect(ids(keepShownOrder(current, loaded))).toEqual(["b", "c"]);
  });

  it("keeps a joined row's surviving row in its shown place when the old id is gone", () => {
    const current = [row("x", "o1"), row("a", "o2"), row("b", "o1"), row("y", "o3")];
    const loaded = [row("x", "o1"), row("b", "o1", { quantity: 5 }), row("y", "o3")];
    const result = keepShownOrder(current, loaded);
    expect(ids(result)).toEqual(["x", "b", "y"]);
    expect(result[1]?.quantity).toBe(5);
  });

  it("drops a removed row and leaves new rows of hidden oracles out", () => {
    const current = [row("a", "o1"), row("b", "o2"), row("c", "o3")];
    const loaded = [row("a", "o1"), row("hidden", "o4"), row("c", "o3")];
    expect(ids(keepShownOrder(current, loaded))).toEqual(["a", "c"]);
  });

  it("uses loaded rows when the current list is empty", () => {
    const loaded = [row("a", "o1"), row("b", "o2")];
    expect(keepShownOrder([], loaded)).toEqual(loaded);
  });

  it("uses loaded rows for another deck or when no card view is open", () => {
    const loaded = [row("a", "o1")];
    const current = { owner: { kind: "deck", id: "deck-1" }, items: [row("b", "o2")] };
    expect(keepShownOrderForDeck(current, "deck-1", loaded, false)).toEqual(loaded);
    expect(
      keepShownOrderForDeck({ ...current, owner: { kind: "deck", id: "deck-2" } }, "deck-1", loaded, true),
    ).toEqual(loaded);
    expect(
      keepShownOrderForDeck({ ...current, owner: { kind: "wishlist", id: "deck-1" } }, "deck-1", loaded, true),
    ).toEqual(loaded);
    expect(keepShownOrderForDeck(null, "deck-1", loaded, true)).toEqual(loaded);
    expect(
      keepShownOrderForDeck({ owner: { kind: "deck", id: "deck-1" }, items: [row("a", "o1")] }, "deck-1", loaded, true),
    ).toEqual(loaded);
  });
});

describe("deckTokenNavigationEntries", () => {
  it("carries the replaced derived token id into the token row", () => {
    const [entry] = deckTokenNavigationEntries([
      {
        relatedScryfallId: "chosen",
        replaces: "japanese",
        name: "Fixture Mite",
        typeLine: "Token Artifact Creature — Fixture Mite",
        image: { printingId: "chosen", faceIndex: -1 },
      },
    ]);
    expect(entry).toMatchObject({
      entryId: "chosen",
      printingId: "chosen",
      replaces: "japanese",
      token: true,
      typeLine: "Token Artifact Creature — Fixture Mite",
    });
  });
});
