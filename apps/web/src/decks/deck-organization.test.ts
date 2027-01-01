import { deckEntrySchema, printingIdSchema, type DeckEntry } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import type { DeckEntryFacts } from "./deck-facts.js";
import { compareDeckEntries, compareDeckGroups, deckGroupFor, type DeckOrganizationKey } from "./deck-organization.js";

const unknown = { state: "unknown", reason: "not-provided" } as const;
const printingId = printingIdSchema.parse("50000000-0000-4000-8000-000000000001");
let nextEntry = 0;

function entry(name: string): DeckEntry {
  nextEntry += 1;
  return deckEntrySchema.parse({
    entryId: `60000000-0000-4000-8000-${String(nextEntry).padStart(12, "0")}`,
    name,
    board: "mainboard",
    quantity: 1,
    identity: { state: "known", oracleId: `70000000-0000-4000-8000-${String(nextEntry).padStart(12, "0")}` },
    printing: { state: "printing", printingId, finish: { state: "exact", value: "nonfoil" } },
  });
}

function factsFor(
  card: DeckEntry,
  values: {
    type?: string;
    colors?: ("W" | "U" | "B" | "R" | "G")[];
    manaValue?: number;
    rarity?: string;
    set?: string;
  },
): DeckEntryFacts {
  const known = <T>(value: T) => ({ state: "known" as const, value });
  return {
    entryId: card.entryId,
    manaValue: values.manaValue === undefined ? unknown : known(values.manaValue),
    type: values.type === undefined ? unknown : known(values.type),
    colors: values.colors === undefined ? unknown : known(values.colors),
    rarity: values.rarity === undefined ? unknown : known(values.rarity),
    set: values.set === undefined ? unknown : known(values.set),
    manaCost: unknown,
    art: { state: "unknown", reason: "not-in-source" },
  };
}

function order(
  cards: DeckEntry[],
  facts: DeckEntryFacts[],
  sort: DeckOrganizationKey,
  direction: "asc" | "desc" = "asc",
) {
  const byEntry = new Map(facts.map((fact) => [fact.entryId, fact]));
  return [...cards].sort((left, right) => compareDeckEntries(left, right, sort, direction, byEntry)).map((c) => c.name);
}

it("orders roles before type groups and lands, with commanders on their own", () => {
  const card = entry("Grouping fixture");
  const roles = [
    "wipe",
    "counter",
    "removal",
    "ramp",
    "tutor",
    "draw",
    "protection",
    "recursion",
    "graveyard-hate",
  ] as const;
  const facts: (DeckEntryFacts | undefined)[] = [
    ...roles.map((role) => ({ ...factsFor(card, { type: "Instant" }), role })),
    factsFor(card, { type: "Legendary Creature — Elf" }),
    factsFor(card, { type: "Artifact" }),
    undefined,
    { ...factsFor(card, { type: "Land" }), role: "ramp" },
    factsFor(card, { type: "Basic Land — Island" }),
  ];
  const groups = facts.reverse().map((fact) => ({ ...deckGroupFor(card, "role", fact), entries: [card] }));
  groups.sort((left, right) => compareDeckGroups(left, right, "role", "desc"));
  expect(groups.map((group) => group.label)).toEqual([
    "Board wipes",
    "Counterspells",
    "Removal",
    "Ramp",
    "Tutors",
    "Card draw",
    "Protection",
    "Recursion",
    "Graveyard hate",
    "Creature",
    "Artifact",
    "Card details unavailable",
    "Nonbasic Lands",
    "Basic Lands",
  ]);
  expect(
    deckGroupFor({ ...card, board: "commander" }, "role", { ...factsFor(card, { type: "Creature" }), role: "draw" })
      .label,
  ).toBe("");
});

describe("compareDeckEntries", () => {
  it("sorts colors colourless, W/U/B/R/G, then multicolour by the wheel, both directions", () => {
    const colorless = entry("Zeta");
    const white = entry("Yankee");
    const blue = entry("Xray");
    const black = entry("Whiskey");
    const red = entry("Victor");
    const green = entry("Uniform");
    const wu = entry("Tango");
    const ub = entry("Sierra");
    const cards = [colorless, white, blue, black, red, green, wu, ub];
    const facts = [
      factsFor(colorless, { colors: [] }),
      factsFor(white, { colors: ["W"] }),
      factsFor(blue, { colors: ["U"] }),
      factsFor(black, { colors: ["B"] }),
      factsFor(red, { colors: ["R"] }),
      factsFor(green, { colors: ["G"] }),
      factsFor(wu, { colors: ["W", "U"] }),
      factsFor(ub, { colors: ["U", "B"] }),
    ];
    expect(order(cards, facts, "colors")).toEqual(cards.map((card) => card.name));
    expect(order(cards, facts, "colors", "desc")).toEqual(cards.map((card) => card.name).reverse());
  });

  it("sorts type by the card-type rank, both directions", () => {
    const cards = [
      entry("Zulu"),
      entry("Yankee"),
      entry("Xray"),
      entry("Whiskey"),
      entry("Victor"),
      entry("Uniform"),
      entry("Tango"),
      entry("Sierra"),
      entry("Romeo"),
    ];
    const types = [
      "Creature",
      "Planeswalker",
      "Instant",
      "Sorcery",
      "Artifact",
      "Enchantment",
      "Battle",
      "Kindred",
      "Conspiracy",
    ];
    const facts = cards.map((card, index) => factsFor(card, { type: types[index] }));
    expect(order(cards, facts, "type")).toEqual(cards.map((card) => card.name));
    expect(order(cards, facts, "type", "desc")).toEqual(cards.map((card) => card.name).reverse());
  });

  it("breaks equal colors and types by name ascending in either direction", () => {
    const bravo = entry("Bravo");
    const alpha = entry("Alpha");
    for (const sort of ["colors", "type"] as const) {
      const facts = [
        factsFor(bravo, sort === "colors" ? { colors: ["U"] } : { type: "Creature" }),
        factsFor(alpha, sort === "colors" ? { colors: ["U"] } : { type: "Creature" }),
      ];
      expect(order([bravo, alpha], facts, sort)).toEqual(["Alpha", "Bravo"]);
      expect(order([bravo, alpha], facts, sort, "desc")).toEqual(["Alpha", "Bravo"]);
    }
  });

  it("keeps an unknown color or type last in either direction", () => {
    const known = entry("Alpha");
    const unknownCard = entry("Zulu");
    const facts = [factsFor(known, { colors: ["G"], type: "Creature" })];
    for (const sort of ["colors", "type"] as const) {
      expect(order([unknownCard, known], facts, sort)).toEqual(["Alpha", "Zulu"]);
      expect(order([unknownCard, known], facts, sort, "desc")).toEqual(["Alpha", "Zulu"]);
    }
  });

  it("keeps name, mana value, rarity and set sorts as they were", () => {
    const bravo = entry("Bravo");
    const alpha = entry("Alpha");
    const cheap = entry("Cheap");
    const costly = entry("Costly");
    const common = entry("Common");
    const rare = entry("Rare");
    const early = entry("Early");
    const late = entry("Late");
    const facts = [
      factsFor(cheap, { manaValue: 2 }),
      factsFor(costly, { manaValue: 5 }),
      factsFor(common, { rarity: "common" }),
      factsFor(rare, { rarity: "rare" }),
      factsFor(early, { set: "AAA" }),
      factsFor(late, { set: "ZZZ" }),
    ];
    expect(order([bravo, alpha], facts, "name")).toEqual(["Alpha", "Bravo"]);
    expect(order([bravo, alpha], facts, "name", "desc")).toEqual(["Bravo", "Alpha"]);
    expect(order([cheap, costly], facts, "manaValue")).toEqual(["Cheap", "Costly"]);
    expect(order([cheap, costly], facts, "manaValue", "desc")).toEqual(["Costly", "Cheap"]);
    expect(order([common, rare], facts, "rarity")).toEqual(["Common", "Rare"]);
    expect(order([common, rare], facts, "rarity", "desc")).toEqual(["Rare", "Common"]);
    expect(order([early, late], facts, "set")).toEqual(["Early", "Late"]);
    expect(order([early, late], facts, "set", "desc")).toEqual(["Late", "Early"]);
  });
});
