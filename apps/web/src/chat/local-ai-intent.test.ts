import type { LocalAiAction } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { readCardDescription } from "./card-description.js";
import type { KnownNames } from "./intent.js";
import { intentFromAction } from "./local-ai-intent.js";

const known: KnownNames = {
  decks: ["Dragons", "Budget"],
  wishlists: ["Trade", "Vintage"],
  binders: ["Box A", "Shelf"],
};

function action(overrides: Partial<LocalAiAction> & Pick<LocalAiAction, "action">): LocalAiAction {
  return {
    card: null,
    card2: null,
    topic: null,
    where: null,
    name: null,
    count: null,
    view: null,
    ...overrides,
  };
}

const open = { kind: "open" } as const;
const card = (name: string) => ({ by: "name" as const, name });

describe("read-only actions", () => {
  it("rejects invented result positions, changes by guessed reference and negated edits", () => {
    expect(
      intentFromAction(action({ action: "owned", card: "the first one" }), "is the second one mine?", known, false),
    ).toBeNull();
    expect(intentFromAction(action({ action: "add", card: "that one" }), "toss that one in", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "add", card: "Opt" }), "don't add Opt", known, false)).toBeNull();
  });
  it("find", () => {
    expect(intentFromAction(action({ action: "find", card: "Sol Ring" }), "gimme Sol Ring", known, false)).toEqual({
      intent: { kind: "find", query: "Sol Ring", owned: false },
      label: "Search cards for “Sol Ring”",
      ask: false,
    });
  });

  it("open_card", () => {
    expect(
      intentFromAction(action({ action: "open_card", card: "Sol Ring" }), "show me Sol Ring", known, false),
    ).toEqual({
      intent: { kind: "open", card: card("Sol Ring") },
      label: "Show Sol Ring",
      ask: false,
    });
  });

  it("owned", () => {
    expect(intentFromAction(action({ action: "owned", card: "Sol Ring" }), "how many Sol Ring", known, false)).toEqual({
      intent: { kind: "owned", card: card("Sol Ring") },
      label: "How many Sol Ring you own",
      ask: false,
    });
  });

  it("card_price", () => {
    expect(
      intentFromAction(action({ action: "card_price", card: "Sol Ring" }), "what does Sol Ring go for", known, false),
    ).toEqual({
      intent: { kind: "cardPrice", card: card("Sol Ring") },
      label: "Price of Sol Ring",
      ask: false,
    });
  });

  it("compare", () => {
    expect(
      intentFromAction(
        action({ action: "compare", card: "Sol Ring", card2: "Opt" }),
        "which is more, Sol Ring or Opt",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "compare", cards: [card("Sol Ring"), card("Opt")], pick: "both" },
      label: "Prices of Sol Ring and Opt",
      ask: false,
    });
  });

  it.each([
    ["list", "Cards in this list"],
    ["lands", "Lands in this list"],
    ["size", "Card count of this list"],
    ["ramp", "Mana ramp in this list"],
    ["draw", "Card draw in this list"],
    ["removal", "Removal in this list"],
    ["wipes", "Board wipes in this list"],
    ["legality", "Whether this list is legal"],
    ["bracket", "Bracket of this list"],
    ["mana", "Mana colors in this list"],
    ["needs", "What this list still needs"],
    ["upgrades", "Upgrades for this list"],
  ] as const)("facts %s", (topic, label) => {
    expect(intentFromAction(action({ action: "facts", topic, where: "open" }), "tell me", known, false)).toEqual({
      intent: { kind: "facts", about: topic, of: open },
      label,
      ask: false,
    });
  });

  it.each([
    ["total", "Price of this list"],
    ["cards", "Most expensive cards in this list"],
    ["missing", "Cards without a price in this list"],
  ] as const)("price %s", (view, label) => {
    expect(intentFromAction(action({ action: "price", view }), "tell me", known, false)).toEqual({
      intent: { kind: "price", of: open, view },
      label,
      ask: false,
    });
  });

  it("help", () => {
    expect(intentFromAction(action({ action: "help" }), "help", known, false)).toEqual({
      intent: { kind: "help" },
      label: "What I can do",
      ask: false,
    });
  });
});

describe("targets and labels", () => {
  it("uses the open-list wording for null or open and the known spelling for a named list", () => {
    expect(
      intentFromAction(action({ action: "facts", topic: "lands", where: null }), "lands", known, false)?.label,
    ).toBe("Lands in this list");
    expect(
      intentFromAction(action({ action: "facts", topic: "lands", where: "deck", name: null }), "lands", known, false),
    ).toMatchObject({
      intent: { kind: "facts", about: "lands", of: { kind: "deck", name: null } },
      label: "Lands in the open deck",
    });
    expect(
      intentFromAction(
        action({ action: "facts", topic: "lands", where: "wishlist", name: null }),
        "lands",
        known,
        false,
      ),
    ).toMatchObject({
      intent: { kind: "facts", about: "lands", of: { kind: "wishlist", name: null } },
      label: "Lands in the open wishlist",
    });
    expect(
      intentFromAction(action({ action: "facts", topic: "lands", where: "binder", name: null }), "lands", known, false),
    ).toMatchObject({
      intent: { kind: "facts", about: "lands", of: { kind: "binder", name: null } },
      label: "Lands in the open binder",
    });
    expect(
      intentFromAction(
        action({ action: "facts", topic: "legality", where: "deck", name: "dragons" }),
        "legal?",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "facts", about: "legality", of: { kind: "deck", name: "Dragons" } },
      label: "Whether Dragons is legal",
      ask: false,
    });
    expect(
      intentFromAction(
        action({ action: "price", view: "missing", where: "wishlist", name: "trade" }),
        "prices",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "price", of: { kind: "wishlist", name: "Trade" }, view: "missing" },
      label: "Cards without a price in Trade",
      ask: false,
    });
  });

  it("returns null for an unknown name of a known kind", () => {
    expect(
      intentFromAction(action({ action: "facts", topic: "lands", where: "deck", name: "Nope" }), "lands", known, false),
    ).toBeNull();
    expect(
      intentFromAction(
        action({ action: "price", view: "total", where: "wishlist", name: "Nope" }),
        "price",
        known,
        false,
      ),
    ).toBeNull();
    expect(
      intentFromAction(
        action({ action: "add", card: "Opt", where: "binder", name: "Nope", count: 1 }),
        "add",
        known,
        false,
      ),
    ).toBeNull();
    // A name of the wrong kind is unknown too.
    expect(
      intentFromAction(
        action({ action: "facts", topic: "lands", where: "deck", name: "Trade" }),
        "lands",
        known,
        false,
      ),
    ).toBeNull();
  });
});

describe("changes", () => {
  it("add with no count adds one", () => {
    expect(
      intentFromAction(action({ action: "add", card: "Sol Ring", where: "open" }), "add Sol Ring", known, false),
    ).toEqual({
      intent: { kind: "change", target: open, changes: [{ op: "add", card: card("Sol Ring"), count: 1 }] },
      label: "Add 1 Sol Ring to this list",
      ask: true,
    });
  });

  it("add with a count and named target", () => {
    expect(
      intentFromAction(
        action({ action: "add", card: "Sol Ring", where: "deck", name: "dragons", count: 3 }),
        "add three",
        known,
        false,
      ),
    ).toEqual({
      intent: {
        kind: "change",
        target: { kind: "deck", name: "Dragons" },
        changes: [{ op: "add", card: card("Sol Ring"), count: 3 }],
      },
      label: "Add 3 Sol Ring to Dragons",
      ask: true,
    });
  });

  it("remove keeps a null count and shows a count when given", () => {
    expect(
      intentFromAction(action({ action: "remove", card: "Opt", where: "open" }), "remove Opt", known, false),
    ).toEqual({
      intent: { kind: "change", target: open, changes: [{ op: "remove", card: card("Opt"), count: null }] },
      label: "Remove Opt from this list",
      ask: true,
    });
    expect(
      intentFromAction(
        action({ action: "remove", card: "Opt", where: "wishlist", name: "Trade", count: 2 }),
        "remove two",
        known,
        false,
      ),
    ).toEqual({
      intent: {
        kind: "change",
        target: { kind: "wishlist", name: "Trade" },
        changes: [{ op: "remove", card: card("Opt"), count: 2 }],
      },
      label: "Remove 2 Opt from Trade",
      ask: true,
    });
  });

  it("set_count sets a count and turns zero into remove with a null count", () => {
    expect(
      intentFromAction(
        action({ action: "set_count", card: "Opt", where: "open", count: 4 }),
        "set to four",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "change", target: open, changes: [{ op: "set", card: card("Opt"), count: 4 }] },
      label: "Set Opt to 4 in this list",
      ask: true,
    });
    expect(
      intentFromAction(
        action({ action: "set_count", card: "Opt", where: "open", count: 0 }),
        "set to zero",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "change", target: open, changes: [{ op: "remove", card: card("Opt"), count: null }] },
      label: "Set Opt to 0 in this list",
      ask: true,
    });
  });

  it("turns a binder change into the existing refusal", () => {
    expect(
      intentFromAction(
        action({ action: "add", card: "Opt", where: "binder", name: null, count: 1 }),
        "add Opt to this binder",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "refuse", reason: "binder-change" },
      label: "Add 1 Opt to the open binder",
      ask: false,
    });
    expect(
      intentFromAction(
        action({ action: "remove", card: "Opt", where: "binder", name: "box a", count: 2 }),
        "remove",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "refuse", reason: "binder-change" },
      label: "Remove 2 Opt from Box A",
      ask: false,
    });
  });

  it("rejects zero or out-of-range counts and missing counts on set_count", () => {
    for (const bad of [
      action({ action: "add", card: "Opt", count: 0 }),
      action({ action: "add", card: "Opt", count: 10_001 }),
      action({ action: "remove", card: "Opt", count: 0 }),
      action({ action: "remove", card: "Opt", count: 10_001 }),
      action({ action: "set_count", card: "Opt", count: null }),
      action({ action: "set_count", card: "Opt", count: 10_001 }),
    ]) {
      expect(intentFromAction(bad, "x", known, false)).toBeNull();
    }
  });

  it("make_wishlist", () => {
    expect(
      intentFromAction(action({ action: "make_wishlist", name: "New List" }), "make a list", known, false),
    ).toEqual({
      intent: { kind: "makeWishlist", name: "New List" },
      label: "Make the wishlist “New List”",
      ask: true,
    });
  });

  it("rename_wishlist uses a known wishlist mentioned in the text", () => {
    expect(
      intentFromAction(action({ action: "rename_wishlist", name: "Modern" }), "rename Vintage to Modern", known, false),
    ).toEqual({
      intent: { kind: "renameWishlist", from: "Vintage", to: "Modern" },
      label: "Rename “Vintage” to “Modern”",
      ask: true,
    });
    // The new name itself never counts as the old one.
    expect(
      intentFromAction(action({ action: "rename_wishlist", name: "Trade" }), "rename Vintage to Trade", known, false),
    ).toEqual({
      intent: { kind: "renameWishlist", from: "Vintage", to: "Trade" },
      label: "Rename “Vintage” to “Trade”",
      ask: true,
    });
  });

  it("rename_wishlist with no known name uses the open wishlist only when one is open", () => {
    expect(
      intentFromAction(action({ action: "rename_wishlist", name: "Modern" }), "rename it to Modern", known, true),
    ).toEqual({
      intent: { kind: "renameWishlist", from: null, to: "Modern" },
      label: "Rename the open wishlist to “Modern”",
      ask: true,
    });
    expect(
      intentFromAction(action({ action: "rename_wishlist", name: "Modern" }), "rename it to Modern", known, false),
    ).toBeNull();
    // Whole words only, and more than one match is ambiguous.
    expect(
      intentFromAction(
        action({ action: "rename_wishlist", name: "Modern" }),
        "rename Trademark to Modern",
        known,
        false,
      ),
    ).toBeNull();
    expect(
      intentFromAction(
        action({ action: "rename_wishlist", name: "Modern" }),
        "rename Trade and Vintage to Modern",
        known,
        false,
      ),
    ).toBeNull();
  });

  it("build keeps the user's own sentence", () => {
    const sentence = "finish my dragon deck with the cards I own";
    expect(intentFromAction(action({ action: "build" }), sentence, known, false)).toEqual({
      intent: { kind: "build", request: sentence },
      label: "Build a deck from what I wrote",
      ask: true,
    });
  });
});

describe("null results and blank fields", () => {
  it("returns null for ask and refuse", () => {
    expect(intentFromAction(action({ action: "ask" }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "refuse" }), "blah", known, false)).toBeNull();
  });

  it("returns null for missing or blank required fields", () => {
    expect(intentFromAction(action({ action: "find", card: "   " }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "find" }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "open_card", card: "" }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "owned", card: " " }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "card_price" }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "compare", card: "Opt" }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "compare", card: "Opt", card2: "  " }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "facts", topic: null }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "price", view: null }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "add", card: " " }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "remove" }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "set_count", card: "", count: 1 }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "make_wishlist", name: "  " }), "blah", known, false)).toBeNull();
    expect(intentFromAction(action({ action: "rename_wishlist", name: "" }), "blah", known, true)).toBeNull();
  });
});

it("uses the same filters for a model description as for the rules reader", () => {
  const model = action({ action: "find", colors: ["white"], types: ["sorcery"], maxPrice: "1", does: "wipes" });
  const result = intentFromAction(model, "Find cheap white board wipe sorceries", known, false);
  expect(result?.intent).toEqual({
    kind: "find",
    query: "",
    owned: false,
    description: readCardDescription("cheap white board wipe sorceries"),
  });
});

describe("find keeps the user's limits", () => {
  it("keeps ownership and a strict under bound that the model dropped or widened", () => {
    const text = "I'm looking for blue creatures I own under $3";
    for (const maxPrice of ["3", "5", null]) {
      const model = action({ action: "find", colors: ["blue"], types: ["creature"], maxPrice });
      expect(intentFromAction(model, text, known, false)).toEqual({
        intent: {
          kind: "find",
          query: "",
          owned: true,
          description: {
            filters: [
              { kind: "card-color", mode: "including", colors: ["U"] },
              { kind: "type-line", value: "creature" },
              { kind: "price", operator: "lt", value: "3" },
            ],
            label: "Blue · Creature · under $3.00",
            name: "",
            unread: "",
          },
        },
        label: "Blue · Creature · under $3.00",
        ask: false,
      });
    }
  });

  it.each([
    ["I own blue creatures under $3", true],
    ["blue creatures that I own under $3", true],
    ["blue creatures in my collection under $3", true],
    ["blue creatures from my collection under $3", true],
    ["show my blue creatures under $3", true],
    ["blue creatures I have under $3", true],
    ["blue creatures under $3", false],
  ])("reads explicit ownership in %s", (text, owned) => {
    const model = action({ action: "find", colors: ["blue"], types: ["creature"], maxPrice: "3" });
    expect(intentFromAction(model, text, known, false)?.intent).toMatchObject({ kind: "find", owned });
  });

  it.each([
    ["I own blue creatures under $3", "lt", "3", "under $3.00"],
    ["I own blue creatures below 3 dollars", "lt", "3", "under $3.00"],
    ["I own blue creatures under a dollar", "lt", "1", "under $1.00"],
    ["I own blue creatures for $3 or less", "lte", "3", "at most $3.00"],
    ["I own blue creatures costing $3 or less", "lte", "3", "at most $3.00"],
    ["I own blue creatures at most $3", "lte", "3", "at most $3.00"],
    ["I own blue creatures over $3", "gt", "3", "over $3.00"],
  ])("keeps strict and inclusive bounds in %s", (text, operator, value, label) => {
    const model = action({ action: "find", colors: ["blue"], types: ["creature"], maxPrice: "3" });
    expect(intentFromAction(model, text, known, false)).toMatchObject({
      intent: {
        kind: "find",
        owned: true,
        description: {
          filters: expect.arrayContaining([{ kind: "price", operator, value }]),
          label: `Blue · Creature · ${label}`,
        },
      },
      label: `Blue · Creature · ${label}`,
    });
  });

  it.each([
    "blue creatures I don't own under $3",
    "blue creatures I don’t own under $3",
    "blue creatures I do not own under $3",
    "blue creatures I never owned under $3",
    "blue creatures not in my collection under $3",
    "blue creatures outside my collection under $3",
  ])("refuses unsupported negated ownership in %s", (text) => {
    const model = action({ action: "find", colors: ["blue"], types: ["creature"], maxPrice: "3" });
    expect(intentFromAction(model, text, known, false)).toBeNull();
  });

  it("preserves name-only searches and card names that contain a color word", () => {
    expect(
      intentFromAction(action({ action: "find", card: "Opt" }), "Find Opt in my collection", known, false),
    ).toEqual({
      intent: { kind: "find", query: "Opt", owned: true },
      label: "Search cards for “Opt”",
      ask: false,
    });
    expect(
      intentFromAction(
        action({ action: "find", card: "White Knight" }),
        "Find White Knight in my collection",
        known,
        false,
      ),
    ).toEqual({
      intent: { kind: "find", query: "White Knight", owned: true, description: null },
      label: "Search cards for “White Knight”",
      ask: false,
    });
  });

  it("adds the user's bound to a name-only search the model left unbounded", () => {
    const result = intentFromAction(
      action({ action: "find", card: "Sol Ring" }),
      "Find Sol Ring I own under $3",
      known,
      false,
    );
    expect(result).toMatchObject({
      intent: {
        kind: "find",
        query: "Sol Ring",
        owned: true,
        description: {
          filters: [{ kind: "price", operator: "lt", value: "3" }],
          label: 'under $3.00 · name matches "Sol Ring"',
        },
      },
    });
  });

  it("keeps text limits when the model puts the description in card", () => {
    const result = intentFromAction(
      action({ action: "find", card: "blue creatures" }),
      "I'm looking for blue creatures I own under $3",
      known,
      false,
    );
    expect(result).toEqual({
      intent: {
        kind: "find",
        query: "blue creatures",
        owned: true,
        description: {
          filters: [
            { kind: "card-color", mode: "including", colors: ["U"] },
            { kind: "type-line", value: "creature" },
            { kind: "price", operator: "lt", value: "3" },
          ],
          label: "Blue · Creature · under $3.00",
          name: "",
          unread: "",
        },
      },
      label: "Blue · Creature · under $3.00",
      ask: false,
    });
  });

  it("ignores invalid model bounds and empty finds", () => {
    const invalid = action({ action: "find", colors: ["blue"], types: ["creature"], maxPrice: "not-a-price" });
    expect(intentFromAction(invalid, "blue creatures", known, false)?.intent).toMatchObject({
      kind: "find",
      owned: false,
      description: { filters: [{ kind: "card-color" }, { kind: "type-line" }], label: "Blue · Creature" },
    });
    expect(
      intentFromAction(action({ action: "find", maxPrice: "not-a-price" }), "blue creatures", known, false),
    ).toBeNull();
    expect(
      intentFromAction(action({ action: "find", card: "blue creatures" }), "blue creatures", known, false),
    ).toEqual({
      intent: { kind: "find", query: "blue creatures", owned: false, description: null },
      label: "Search cards for “blue creatures”",
      ask: false,
    });
  });
});
