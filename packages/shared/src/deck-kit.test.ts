import { expect, it } from "vitest";
import { deckKitBuildRequestSchema, deckKitBuildWishesSchema } from "./deck-kit.js";

const request = {
  deck: "open",
  commanders: [],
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
};

it("accepts per-type amounts in both build contracts", () => {
  const typeAmounts = [
    { type: "creatures", min: 30 },
    { type: "spells", max: 28 },
    { type: "instants", min: 10, max: 10 },
  ];
  expect(deckKitBuildRequestSchema.parse({ ...request, typeAmounts }).typeAmounts).toEqual(typeAmounts);
  expect(deckKitBuildWishesSchema.parse({ typeAmounts }).typeAmounts).toEqual(typeAmounts);
});

it.each([
  [{ type: "creatures" }],
  [{ type: "creatures", min: -1 }],
  [{ type: "creatures", min: 1.5 }],
  [{ type: "creatures", min: 80 }],
  [{ type: "instants", min: 15, max: 10 }],
  [
    { type: "instants", min: 10 },
    { type: "instants", max: 15 },
  ],
])("rejects malformed type amounts %#", (...typeAmounts) => {
  expect(deckKitBuildWishesSchema.safeParse({ typeAmounts }).success).toBe(false);
  expect(deckKitBuildRequestSchema.safeParse({ ...request, typeAmounts }).success).toBe(false);
});

it("accepts lower-case creature type amount names and rejects malformed names", () => {
  const typeAmounts = [
    { type: "goblins", min: 3 },
    { type: "goblin", min: 30 },
    { type: "time lord", max: 4 },
    { type: "va-n'akat", min: 1 },
  ];
  expect(deckKitBuildWishesSchema.parse({ typeAmounts }).typeAmounts).toEqual(typeAmounts);
  expect(deckKitBuildRequestSchema.parse({ ...request, typeAmounts }).typeAmounts).toEqual(typeAmounts);
  for (const type of ["Goblins", "goblin!", " goblin", "goblin ", "a".repeat(31), ""]) {
    expect(deckKitBuildWishesSchema.safeParse({ typeAmounts: [{ type, min: 1 }] }).success, type).toBe(false);
    expect(deckKitBuildRequestSchema.safeParse({ ...request, typeAmounts: [{ type, min: 1 }] }).success, type).toBe(
      false,
    );
  }
  expect(deckKitBuildWishesSchema.safeParse({ typeAmounts: [{ type: "goblin", min: 46 }] }).success).toBe(false);
});

it("accepts the three card kind amounts up to their own limits", () => {
  const typeAmounts = [
    { type: "counterspells", min: 25 },
    { type: "mana-rocks", max: 25 },
    { type: "sac-outlets", min: 20 },
  ];
  expect(deckKitBuildWishesSchema.parse({ typeAmounts }).typeAmounts).toEqual(typeAmounts);
  expect(deckKitBuildRequestSchema.parse({ ...request, typeAmounts }).typeAmounts).toEqual(typeAmounts);
  for (const [type, max] of [
    ["counterspells", 25],
    ["mana-rocks", 25],
    ["sac-outlets", 20],
  ] as const) {
    expect(deckKitBuildWishesSchema.safeParse({ typeAmounts: [{ type, min: max }] }).success, type).toBe(true);
    expect(deckKitBuildWishesSchema.safeParse({ typeAmounts: [{ type, min: max + 1 }] }).success, type).toBe(false);
    expect(
      deckKitBuildRequestSchema.safeParse({ ...request, typeAmounts: [{ type, min: max + 1 }] }).success,
      type,
    ).toBe(false);
  }
});

it("accepts omitted build wishes and nullable reader limits", () => {
  expect(deckKitBuildWishesSchema.parse({})).toEqual({});
  expect(deckKitBuildRequestSchema.parse(request)).toEqual(request);
  const limits = {
    minLands: 20,
    maxLands: 50,
    maxAverageManaValue: 1.5,
    onlyTypes: ["creature", "kindred"],
    leaveOutTypes: ["planeswalker"],
    rarities: ["common", "bonus"],
  };
  expect(deckKitBuildWishesSchema.parse(limits)).toEqual(limits);
  expect(deckKitBuildRequestSchema.parse({ ...request, ...limits })).toEqual({ ...request, ...limits });
});

it.each([
  { minLands: 19 },
  { maxLands: 51 },
  { minLands: 30.5 },
  { minLands: 38, maxLands: 37 },
  { maxAverageManaValue: 1.4 },
  { maxAverageManaValue: 5.1 },
  { onlyTypes: ["creature", "creature"] },
  { leaveOutTypes: ["land"] },
  { leaveOutTypes: ["battle", "battle"] },
  { rarities: ["common", "common"] },
  { rarities: ["basic"] },
])("rejects invalid wishes %j at both boundaries", (limits) => {
  expect(deckKitBuildWishesSchema.safeParse(limits).success).toBe(false);
  expect(deckKitBuildRequestSchema.safeParse({ ...request, ...limits }).success).toBe(false);
});

it("accepts per-job amounts in wishes and requests and requires them in a request", () => {
  const amounts = [
    { job: "ramp", min: 4, max: 6 },
    { job: "draw", max: 32 },
    { job: "removal", min: 26 },
    { job: "wipes", min: 12 },
    { job: "tutors", max: 20 },
  ];
  expect(deckKitBuildWishesSchema.parse({ amounts })).toEqual({ amounts });
  expect(deckKitBuildRequestSchema.parse({ ...request, amounts })).toEqual({ ...request, amounts });
  const { amounts: _amounts, ...withoutAmounts } = request;
  expect(deckKitBuildRequestSchema.safeParse(withoutAmounts).success).toBe(false);
});

it.each<unknown[]>([
  [
    { job: "removal", min: 12 },
    { job: "removal", max: 20 },
  ],
  [{ job: "tutors", min: 1 }],
  [{ job: "ramp", min: 10, max: 4 }],
  [{ job: "ramp" }],
  [{ job: "ramp", min: 1.5 }],
  [{ job: "ramp", max: -1 }],
  [{ job: "ramp", min: 37 }],
  [{ job: "draw", min: 33 }],
  [{ job: "removal", max: 27 }],
  [{ job: "wipes", min: 13 }],
  [{ job: "tutors", max: 21 }],
  [{ job: "land", min: 1 }],
  [{ job: "ramp", min: 1, extra: true }],
])("rejects invalid amounts %j at both boundaries", (amounts) => {
  expect(deckKitBuildWishesSchema.safeParse({ amounts }).success).toBe(false);
  expect(deckKitBuildRequestSchema.safeParse({ ...request, amounts }).success).toBe(false);
});
