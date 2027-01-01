import { z } from "zod";
import { decimalStringSchema } from "./money.js";
import { deckIdSchema, oracleIdSchema, timestampSchema } from "./values.js";

const quantitySchema = z.number().int().min(1).max(1_000_000_000);
const countSchema = z.number().int().nonnegative();

export const deckPlanRequestSchema = z
  .strictObject({
    deckIds: z.array(deckIdSchema).min(2).max(100),
    share: z.boolean().default(false),
  })
  .superRefine((request, context) => {
    if (new Set(request.deckIds).size !== request.deckIds.length)
      context.addIssue({ code: "custom", path: ["deckIds"], message: "Choose each deck once" });
  });
export type DeckPlanRequest = z.infer<typeof deckPlanRequestSchema>;

const deckPlanDeckSchema = z.strictObject({
  deckId: deckIdSchema,
  title: z.string().trim().min(1).max(500),
});

export const deckPlanCardSchema = z.strictObject({
  oracleId: oracleIdSchema,
  name: z.string().trim().min(1).max(500),
  have: countSchema,
  need: quantitySchema,
  missing: quantitySchema,
  unitPrice: decimalStringSchema.nullable(),
  cost: decimalStringSchema.nullable(),
  decks: z
    .array(
      z.strictObject({
        deckId: deckIdSchema,
        title: z.string().trim().min(1).max(500),
        quantity: quantitySchema,
        gets: countSchema,
      }),
    )
    .min(1)
    .max(100),
});
export type DeckPlanCard = z.infer<typeof deckPlanCardSchema>;

export const deckPlanGroupSchema = z.strictObject({
  cards: z.array(deckPlanCardSchema).max(20_000),
  missingCopies: countSchema,
  cost: decimalStringSchema.nullable(),
  unpricedCards: countSchema,
});
export type DeckPlanGroup = z.infer<typeof deckPlanGroupSchema>;

export const deckPlanResponseSchema = z.strictObject({
  decks: z.array(deckPlanDeckSchema).min(2).max(100),
  shared: deckPlanGroupSchema,
  other: deckPlanGroupSchema,
  unmatchedDeckEntries: countSchema,
  unmatchedLotCopies: countSchema,
  basicLandsSkipped: countSchema,
  pricesFrom: timestampSchema.nullable(),
});
export type DeckPlanResponse = z.infer<typeof deckPlanResponseSchema>;
