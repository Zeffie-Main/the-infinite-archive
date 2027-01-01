import { catalogExplorerFiltersSchema } from "@mtg-tool/shared";
import { expect, it } from "vitest";
import { readCardDescription, singularSubtype } from "./card-description.js";

it.each([
  ["white", "W"],
  ["blue", "U"],
  ["black", "B"],
  ["red", "R"],
  ["green", "G"],
  ["colorless", null],
])("reads %s as card colour", (word, code) => {
  expect(readCardDescription(word).filters).toEqual([
    { kind: "card-color", mode: code ? "including" : "exact", colors: code ? [code] : [] },
  ]);
});

it.each([
  ["creature", "creatures"],
  ["instant", "instants"],
  ["sorcery", "sorceries"],
  ["artifact", "artifacts"],
  ["enchantment", "enchantments"],
  ["planeswalker", "planeswalkers"],
  ["land", "lands"],
  ["legendary", "legendary"],
])("reads %s in either form", (singular, plural) => {
  for (const word of [singular, plural]) {
    expect(readCardDescription(word).filters).toEqual([{ kind: "type-line", value: singular }]);
  }
});

it.each([
  ["under $1", "lt", "1"],
  ["below $1", "lt", "1"],
  ["less than $1", "lt", "1"],
  ["under a dollar", "lt", "1"],
  ["under 5 dollars", "lt", "5"],
  ["over $10", "gt", "10"],
  ["more than $10", "gt", "10"],
  ["$2 or less", "lte", "2"],
  ["at most $3", "lte", "3"],
  ["at least $3", "gte", "3"],
  ["up to 3 dollars", "lte", "3"],
  ["3 dollars or less", "lte", "3"],
  ["a dollar or less", "lte", "1"],
  ["cheap", "lte", "1"],
  ["below $0.25", "lt", "0.25"],
])("reads %s as a Cards price bound", (phrase, operator, value) => {
  expect(readCardDescription(phrase).filters).toEqual([{ kind: "price", operator, value }]);
});

const draw = [
  "When this enters, draw a card.",
  "Draw two cards.",
  "Draw three cards.",
  "Draw cards equal to its power.",
  "Draw X cards.",
  "Draw four cards.",
  "Draw seven cards.",
];
const wipes = [
  "Destroy all creatures.",
  "Exile all artifacts.",
  "This deals 13 damage to each creature.",
  "All creatures get -X/-X until end of turn.",
  "Return all creatures to their owners' hands.",
];
const removal = [
  "Destroy target permanent.",
  "Exile target creature.",
  "This spell deals 3 damage to any target.",
  "This spell deals damage to target creature.",
  "Return target creature to its owner's hand.",
];
const ramp = [
  "{T}: Add {G}.",
  "{T}: Add one mana of any color.",
  "Search your library for a basic land card.",
  "Put a basic land card onto the battlefield.",
  "Put two basic land cards onto the battlefield.",
  "Create a Treasure token.",
];

it.each([
  ["draw cards", draw],
  ["card draw", draw],
  ["board wipe", wipes],
  ["board wipes", wipes],
  ["wrath", wipes],
  ["removal", removal],
  ["ramp", ramp],
] as const)("uses only oracle-text alternatives for %s", (phrase, fixtures) => {
  const [filter] = catalogExplorerFiltersSchema.parse(readCardDescription(phrase).filters);
  expect(filter?.kind).toBe("any-of");
  if (filter?.kind !== "any-of") throw new Error("Expected alternatives");
  for (const [index, branch] of filter.branches.entries()) {
    expect(branch[0]).toEqual({ kind: "oracle-text", value: expect.any(String) });
    expect(branch.slice(1)).toEqual(
      branch.slice(1).map(() => ({ kind: "oracle-text", value: expect.any(String), negated: true })),
    );
    const leaf = branch[0];
    expect(leaf?.kind === "oracle-text" && fixtures[index]?.toLowerCase().includes(leaf.value)).toBe(true);
  }
  expect(filter.branches).toHaveLength(fixtures.length);
});

it.each([
  ["Abu Ja'far", "Destroy all creatures blocking or blocked by it. They can't be regenerated.", false],
  ["All Suns' Dawn", "Exile All Suns' Dawn.", false],
  ["Wrath of God", "Destroy all creatures. They can't be regenerated.", true],
  ["Akroma's Vengeance", "Destroy all artifacts, creatures, and enchantments.", true],
  ["Austere Command", "Destroy all artifacts. Destroy all enchantments.", true],
  ["Bane of Progress", "Destroy all artifacts and enchantments.", true],
])("classifies %s in the board wipe search", (_, text, match) => {
  const [filter] = catalogExplorerFiltersSchema.parse(readCardDescription("board wipes").filters);
  expect(
    filter?.kind === "any-of" &&
      filter.branches.some((branch) =>
        branch.every(
          (leaf) => leaf.kind === "oracle-text" && text.toLowerCase().includes(leaf.value) !== Boolean(leaf.negated),
        ),
      ),
  ).toBe(match);
});

it.each(["destroys artifacts", "artifact removal", "blows up artifacts"])(
  "reads %s as single permanent removal",
  (phrase) => {
    const result = readCardDescription(`something that ${phrase}, green`);
    expect(result).toMatchObject({ label: "Green · artifact or enchantment removal (by rules text)", unread: "" });
    expect(result.filters[1]).toEqual({
      kind: "any-of",
      branches: [
        "destroy target artifact",
        "destroy target enchantment",
        "exile target artifact",
        "exile target enchantment",
      ].map((value) => [{ kind: "oracle-text", value }]),
    });
  },
);

it.each([
  ["green cards that cost less than $5", "lt", "5"],
  ["green cards that costs under $5", "lt", "5"],
  ["green cards costing $5 or less", "lte", "5"],
  ["green cards that cost more than $10", "gt", "10"],
])("reads cost as price syntax only before a price bound in %s", (phrase, operator, value) => {
  const result = readCardDescription(phrase);
  expect(result.filters).toEqual([
    { kind: "card-color", mode: "including", colors: ["G"] },
    { kind: "price", operator, value },
  ]);
  expect(result).toMatchObject({ unread: "" });
});

it("keeps cost as a word when it is not price syntax", () => {
  expect(readCardDescription("cost")).toMatchObject({ filters: [], refine: "cost" });
  expect(readCardDescription("green cards that mention cost")).toMatchObject({
    filters: [{ kind: "card-color", mode: "including", colors: ["G"] }],
    refine: "mention cost",
  });
  expect(readCardDescription("green cards that cost less")).toMatchObject({
    filters: [{ kind: "card-color", mode: "including", colors: ["G"] }],
    refine: "cost less",
  });
});

it("replaces the parsed price when exact bound filters are supplied", () => {
  expect(readCardDescription("blue creatures under $5", [{ kind: "price", operator: "lt", value: "3" }])).toMatchObject(
    {
      filters: [
        { kind: "card-color", mode: "including", colors: ["U"] },
        { kind: "type-line", value: "creature" },
        { kind: "price", operator: "lt", value: "3" },
      ],
      label: "Blue · Creature · under $3.00",
    },
  );
});

it("uses a residual name or calls out unread qualifiers", () => {
  expect(readCardDescription("blue dragons")).toMatchObject({ name: "", refine: "dragons", unread: "" });
  expect(readCardDescription("show me some blue creatures that fly with any cards for Commander")).toMatchObject({
    name: "",
    refine: "fly",
    unread: "Commander",
  });
  expect(readCardDescription("blue creatures which draw cards for under a dollar")).toMatchObject({
    name: "",
    unread: "",
    label: "Blue · Creature · under $1.00 · draws cards (by rules text)",
  });
});

it.each([
  ["Lightning Bolt", "removal", "Lightning Bolt deals 3 damage to any target."],
  ["Swords to Plowshares", "removal", "Exile target creature. Its controller gains life equal to its power."],
  [
    "Blasphemous Act",
    "board wipe",
    "This spell costs {1} less to cast for each creature on the battlefield.\nBlasphemous Act deals 13 damage to each creature.",
  ],
  [
    "Toxic Deluge",
    "board wipe",
    "As an additional cost to cast this spell, pay X life.\nAll creatures get -X/-X until end of turn.",
  ],
  [
    "Rampant Growth",
    "ramp",
    "Search your library for a basic land card, put that card onto the battlefield tapped, then shuffle.",
  ],
  [
    "Cultivate",
    "ramp",
    "Search your library for up to two basic land cards, reveal those cards, put one onto the battlefield tapped and the other into your hand, then shuffle.",
  ],
  ["Arcane Signet", "ramp", "{T}: Add one mana of any color in your commander's color identity."],
  ["Divination", "card draw", "Draw two cards."],
])("matches %s through its Oracle text", (_, role, oracleText) => {
  const [filter] = catalogExplorerFiltersSchema.parse(readCardDescription(role).filters);
  expect(
    filter?.kind === "any-of" &&
      filter.branches.some(([leaf]) => leaf?.kind === "oracle-text" && oracleText.toLowerCase().includes(leaf.value)),
  ).toBe(true);
});

it.each([
  ["dragons", "dragon"],
  ["elves", "elf"],
  ["dwarves", "dwarf"],
  ["wolves", "wolf"],
  ["zombies", "zombie"],
  ["faeries", "faerie"],
  ["elder dragons", "elder dragon"],
])("reads %s as the singular subtype %s", (words, type) => {
  expect(singularSubtype(words)).toBe(type);
});
