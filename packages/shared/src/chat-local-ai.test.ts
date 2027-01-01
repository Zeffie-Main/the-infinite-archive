import { expect, it } from "vitest";
import { localAiActionSchema, localAiReadRequestSchema, localAiSettingsSchema } from "./chat-local-ai.js";

const action = {
  action: "add",
  card: "Opt",
  card2: null,
  topic: null,
  where: "open",
  name: null,
  count: 0,
  view: null,
};

it("requires every action field and enforces the action bounds", () => {
  expect(localAiActionSchema.parse(action)).toEqual(action);
  for (const invalid of [
    { ...action, count: 10_001 },
    { ...action, count: 1.5 },
    { ...action, card: "a".repeat(301) },
    { ...action, view: undefined },
    { ...action, other: true },
  ]) {
    expect(localAiActionSchema.safeParse(invalid).success).toBe(false);
  }
});

it("bounds the context and rejects unknown settings fields", () => {
  const request = {
    text: "a".repeat(300),
    open: { kind: "deck", name: "a".repeat(120) },
    decks: Array(50).fill("A"),
    wishlists: [],
    binders: [],
  };
  expect(localAiReadRequestSchema.safeParse(request).success).toBe(true);
  expect(localAiReadRequestSchema.safeParse({ ...request, decks: [...request.decks, "B"] }).success).toBe(false);
  expect(
    localAiReadRequestSchema.safeParse({ ...request, open: { ...request.open, name: "a".repeat(121) } }).success,
  ).toBe(false);
  expect(localAiSettingsSchema.safeParse({ enabled: false, folder: "", model: null, other: true }).success).toBe(false);
});

it("accepts optional find filters and rejects values outside the agreed vocabulary", () => {
  const find = { ...action, action: "find", card: null };
  const valid = {
    ...find,
    colors: ["white", "colorless"],
    types: ["legendary", "creature"],
    maxPrice: "2.50",
    minPrice: "0",
    does: "draw",
  };
  expect(localAiActionSchema.parse(valid)).toEqual(valid);
  expect(localAiActionSchema.parse(find)).toEqual(find);
  expect(localAiActionSchema.parse({ ...find, does: "artifact-enchantment-removal" }).does).toBe(
    "artifact-enchantment-removal",
  );
  const nulls = { ...find, colors: null, types: null, maxPrice: null, minPrice: null, does: null };
  expect(localAiActionSchema.parse(nulls)).toEqual(nulls);
  for (const invalid of [
    { colors: ["purple"] },
    { colors: "blue" },
    { types: ["dragon"] },
    { maxPrice: 2 },
    { maxPrice: "$2" },
    { minPrice: "-1" },
    { does: "destroy all" },
    { filters: [{ kind: "price" }] },
  ]) {
    expect(localAiActionSchema.safeParse({ ...find, ...invalid }).success).toBe(false);
  }
});
