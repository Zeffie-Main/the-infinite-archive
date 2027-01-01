import { z } from "zod";
import { colorSchema, raritySchema } from "./cards.js";
import { decimalStringSchema, finishSchema } from "./money.js";
import { dateSchema, nonEmptyTextSchema, oracleIdSchema, snapshotIdSchema } from "./values.js";

export const numericFilterOperatorSchema = z.enum(["eq", "lt", "gt"]);
export const catalogPriceOperatorSchema = z.enum(["eq", "lt", "lte", "gt", "gte"]);
export const collectionLanguageSchema = z.enum(["en", "es", "fr", "de", "it", "pt", "ja", "ko", "ru"]);
export const collectionConditionSchema = z.enum([
  "mint",
  "near_mint",
  "excellent",
  "good",
  "lightly_played",
  "played",
  "poor",
]);

export const commanderCatalogSelectionSchema = z
  .object({
    commanderOracleIds: z
      .array(oracleIdSchema)
      .min(1)
      .max(2)
      .refine((values) => new Set(values).size === values.length, "Commander identities must be unique"),
  })
  .strict();

const commanderCatalogContextBaseSchema = z
  .object({
    selection: commanderCatalogSelectionSchema,
    profileId: nonEmptyTextSchema.max(100).optional(),
    effectiveDate: dateSchema.optional(),
    catalogSnapshotId: snapshotIdSchema.optional(),
    factsSnapshotId: snapshotIdSchema.optional(),
  })
  .strict();

export const commanderCatalogContextResponseSchema = z.discriminatedUnion("state", [
  commanderCatalogContextBaseSchema
    .extend({
      state: z.literal("available"),
      profileId: nonEmptyTextSchema.max(100),
      effectiveDate: dateSchema,
      catalogSnapshotId: snapshotIdSchema,
      commanders: z
        .array(z.object({ oracleId: oracleIdSchema, englishName: nonEmptyTextSchema.max(500) }).strict())
        .min(1)
        .max(2),
      colorIdentity: z.array(colorSchema).max(5),
      pairing: z.enum([
        "single",
        "partner",
        "partner-keyed",
        "friends-forever",
        "partner-with",
        "choose-a-background",
        "doctors-companion",
      ]),
    })
    .strict(),
  commanderCatalogContextBaseSchema
    .extend({
      state: z.literal("unavailable"),
      reason: z.enum([
        "no-active-profile",
        "profile-catalog-unavailable",
        "catalog-snapshot-mismatch",
        "missing-commander-facts",
        "invalid-commander",
        "invalid-pair",
        "unknown-commander-facts",
        "unsupported-commander-facts",
      ]),
      detail: nonEmptyTextSchema.max(1_000),
    })
    .strict(),
]);

export const commanderColorFilterOutcomeSchema = z.enum(["within", "outside", "unknown", "unsupported"]);
export const commanderLegalityFilterOutcomeSchema = z.enum(["legal", "illegal", "unknown", "unsupported"]);

const commanderColorExplorerFilterSchema = z
  .object({
    kind: z.literal("commander-color"),
    context: commanderCatalogSelectionSchema,
    // Outcomes are mutually exclusive for one Oracle identity, so multiple
    // selected values have explicit Any semantics rather than an ambiguous
    // implicit AND.
    match: z.literal("any"),
    outcomes: z
      .array(commanderColorFilterOutcomeSchema)
      .min(1)
      .max(4)
      .refine((values) => new Set(values).size === values.length, "Commander-color outcomes must be unique"),
  })
  .strict();

const commanderLegalityExplorerFilterSchema = z
  .object({
    kind: z.literal("commander-legality"),
    context: commanderCatalogSelectionSchema,
    match: z.literal("any"),
    outcomes: z
      .array(commanderLegalityFilterOutcomeSchema)
      .min(1)
      .max(4)
      .refine((values) => new Set(values).size === values.length, "Commander-legality outcomes must be unique"),
  })
  .strict();

export const commanderExplorerFilterSchema = z.discriminatedUnion("kind", [
  commanderColorExplorerFilterSchema,
  commanderLegalityExplorerFilterSchema,
]);

// Set only by the Scryfall-style search bar ("-t:land"). Absent means the
// positive filter, so every saved preset and URL written before negation
// existed keeps parsing unchanged.
const negatedFlagSchema = z.literal(true).optional();
const searchTextValueSchema = z.string().trim().min(1).max(200);
const searchColorsSchema = z
  .array(colorSchema)
  .max(5)
  .transform((colors) => [...new Set(colors)]);
export const manaValueOperatorSchema = z.enum(["eq", "ne", "lt", "lte", "gt", "gte"]);

const searchLeafOptions = [
  z.object({ kind: z.literal("finish"), value: finishSchema, negated: negatedFlagSchema }).strict(),
  z
    .object({
      kind: z.literal("booster"),
      value: z.enum(["regular", "collector", "not-in-boosters", "unknown"]),
      negated: negatedFlagSchema,
    })
    .strict(),
  z.object({ kind: z.literal("language"), value: collectionLanguageSchema, negated: negatedFlagSchema }).strict(),
  z.object({ kind: z.literal("type-line"), value: searchTextValueSchema, negated: negatedFlagSchema }).strict(),
  z.object({ kind: z.literal("oracle-text"), value: searchTextValueSchema, negated: negatedFlagSchema }).strict(),
  z.object({ kind: z.literal("rarity"), value: raritySchema, negated: negatedFlagSchema }).strict(),
  z
    .object({
      kind: z.literal("set"),
      value: z
        .string()
        .trim()
        .regex(/^[a-z0-9]{1,20}$/i),
      negated: negatedFlagSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("color-identity"),
      mode: z.enum(["exact", "at-most", "including"]),
      colors: searchColorsSchema,
      negated: negatedFlagSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("mana-value"),
      operator: manaValueOperatorSchema,
      value: z.number().min(0).max(1_000_000),
      negated: negatedFlagSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("card-color"),
      mode: z.enum(["exact", "at-most", "including"]),
      colors: searchColorsSchema,
      negated: negatedFlagSchema,
    })
    .strict(),
] as const;
export const searchFilterSchema = z.discriminatedUnion("kind", searchLeafOptions);
// OR from the search bar: a card matches when every filter of any one branch matches.
export const anyOfFilterSchema = z
  .object({
    kind: z.literal("any-of"),
    branches: z.array(z.array(searchFilterSchema).min(1).max(6)).min(2).max(7),
  })
  .strict();

export const collectionExplorerFilterSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("quantity"),
      operator: numericFilterOperatorSchema,
      value: z.number().int().min(0).max(1_000_000),
    })
    .strict(),
  ...searchLeafOptions,
  anyOfFilterSchema,
  z.object({ kind: z.literal("condition"), value: collectionConditionSchema }).strict(),
  z
    .object({
      kind: z.literal("purchase-price"),
      operator: numericFilterOperatorSchema,
      value: decimalStringSchema,
    })
    .strict(),
  commanderColorExplorerFilterSchema,
  commanderLegalityExplorerFilterSchema,
]);

export const collectionExplorerFiltersSchema = z.array(collectionExplorerFilterSchema).max(24);

const catalogColorSchema = z.enum(["W", "U", "B", "R", "G"]);
const catalogTextFilterSchema = z.string().trim().min(1).max(200);
export const catalogExplorerFilterSchema = z.discriminatedUnion("kind", [
  ...searchLeafOptions,
  anyOfFilterSchema,
  z.object({ kind: z.literal("color-count"), value: z.number().int().min(0).max(5) }).strict(),
  z.object({ kind: z.literal("price"), operator: catalogPriceOperatorSchema, value: decimalStringSchema }).strict(),
  // One combined color filter created by the drawer's single Add (CAT-02-FU9):
  // identity mode + colors + the slider's maximum color count together.
  z
    .object({
      kind: z.literal("color"),
      mode: z.enum(["exact", "at-most", "including"]),
      colors: z
        .array(catalogColorSchema)
        .max(5)
        .transform((colors) => [...new Set(colors)]),
      maxColors: z.number().int().min(0).max(5),
    })
    .strict(),
  z.object({ kind: z.literal("mana-cost"), value: catalogTextFilterSchema }).strict(),
  // Absent means paper cards only, so saved filters and links keep their meaning.
  z.object({ kind: z.literal("card-version"), value: z.enum(["all", "arena", "mtgo"]) }).strict(),
  commanderColorExplorerFilterSchema,
  commanderLegalityExplorerFilterSchema,
]);

export const catalogExplorerFiltersSchema = z.array(catalogExplorerFilterSchema).max(24);

export type ManaValueOperator = z.infer<typeof manaValueOperatorSchema>;
export type SearchFilter = z.infer<typeof searchFilterSchema>;
export type AnyOfFilter = z.infer<typeof anyOfFilterSchema>;
export type NumericFilterOperator = z.infer<typeof numericFilterOperatorSchema>;
export type CollectionLanguage = z.infer<typeof collectionLanguageSchema>;
export type CollectionCondition = z.infer<typeof collectionConditionSchema>;
export type CommanderCatalogSelection = z.infer<typeof commanderCatalogSelectionSchema>;
export type CommanderCatalogContextResponse = z.infer<typeof commanderCatalogContextResponseSchema>;
export type CommanderColorFilterOutcome = z.infer<typeof commanderColorFilterOutcomeSchema>;
export type CommanderLegalityFilterOutcome = z.infer<typeof commanderLegalityFilterOutcomeSchema>;
export type CommanderExplorerFilter = z.infer<typeof commanderExplorerFilterSchema>;
export type CollectionExplorerFilter = z.infer<typeof collectionExplorerFilterSchema>;
export type CatalogExplorerFilter = z.infer<typeof catalogExplorerFilterSchema>;
