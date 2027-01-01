import { z } from "zod";
import { decimalStringSchema } from "./money.js";

export const localAiActionSchema = z.strictObject({
  action: z.enum([
    "find",
    "open_card",
    "owned",
    "facts",
    "price",
    "card_price",
    "compare",
    "add",
    "remove",
    "set_count",
    "make_wishlist",
    "rename_wishlist",
    "build",
    "help",
    "ask",
    "refuse",
  ]),
  card: z.string().max(300).nullable(),
  card2: z.string().max(300).nullable(),
  topic: z
    .enum([
      "list",
      "lands",
      "size",
      "ramp",
      "draw",
      "removal",
      "wipes",
      "legality",
      "bracket",
      "mana",
      "needs",
      "upgrades",
    ])
    .nullable(),
  where: z.enum(["open", "deck", "wishlist", "binder"]).nullable(),
  name: z.string().max(300).nullable(),
  count: z.int().min(0).max(10_000).nullable(),
  view: z.enum(["total", "cards", "missing"]).nullable(),
  colors: z
    .array(z.enum(["white", "blue", "black", "red", "green", "colorless"]))
    .max(6)
    .nullish(),
  types: z
    .array(z.enum(["creature", "instant", "sorcery", "artifact", "enchantment", "planeswalker", "land", "legendary"]))
    .max(8)
    .nullish(),
  maxPrice: decimalStringSchema.nullish(),
  minPrice: decimalStringSchema.nullish(),
  does: z.enum(["draw", "wipes", "removal", "ramp", "artifact-enchantment-removal"]).nullish(),
});

const name = z.string().max(120);
const names = z.array(name).max(50);
export const localAiReadRequestSchema = z.strictObject({
  text: z.string().min(1).max(300),
  open: z.strictObject({ kind: z.enum(["deck", "wishlist", "binder"]), name }).nullable(),
  decks: names,
  wishlists: names,
  binders: names,
});

export const localAiSettingsSchema = z.strictObject({
  enabled: z.boolean(),
  folder: z.string().max(500),
  model: z.string().nullable(),
});

export const localAiStatusSchema = localAiSettingsSchema.extend({
  models: z.array(z.string()),
  problem: z.enum(["no-folder", "no-engine", "no-model"]).nullable(),
  state: z.enum(["stopped", "starting", "ready"]),
});

export type LocalAiAction = z.infer<typeof localAiActionSchema>;
export type LocalAiReadRequest = z.infer<typeof localAiReadRequestSchema>;
export type LocalAiSettings = z.infer<typeof localAiSettingsSchema>;
export type LocalAiStatus = z.infer<typeof localAiStatusSchema>;
