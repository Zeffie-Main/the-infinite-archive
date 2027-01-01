import { z } from "zod";
import { finishSchema } from "./money.js";
import { namedCollectionDisplayNameSchema } from "./named-collections.js";
import { timestampSchema, uuidSchema } from "./values.js";

const centsSchema = z.number().int().min(0).max(100_000_000).nullable();
const revisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const tradeRowSchema = z.strictObject({
  printingId: uuidSchema,
  finish: finishSchema,
  quantity: z.number().int().min(1).max(999),
  customPriceCents: centsSchema,
  cardName: z.string().min(1).max(500),
  setCode: z.string().min(1).max(10),
  collectorNumber: z.string().min(1).max(20),
});

export const tradeSideSchema = z.strictObject({
  rows: z
    .array(tradeRowSchema)
    .max(100)
    .refine(
      (rows) =>
        new Set(rows.map(({ printingId, finish }) => `${printingId.toLowerCase()}:${finish}`)).size === rows.length,
      { message: "A printing and finish can only appear once per side." },
    ),
  cashCents: centsSchema,
});

export const tradeSidesSchema = z.strictObject({ give: tradeSideSchema, get: tradeSideSchema });
const tradeIdentity = {
  id: uuidSchema,
  name: namedCollectionDisplayNameSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
  revision: revisionSchema,
};

export const tradeSchema = tradeSidesSchema.extend(tradeIdentity);
export const tradeSummarySchema = z.strictObject({
  ...tradeIdentity,
  giveCount: z.number().int().min(0),
  getCount: z.number().int().min(0),
});
export const tradeListResponseSchema = z.strictObject({ trades: z.array(tradeSummarySchema) });
export const tradeCreateRequestSchema = z.strictObject({});
export const tradeUpdateRequestSchema = tradeSidesSchema.extend({
  expectedRevision: revisionSchema,
  name: tradeIdentity.name,
});

export type TradeRow = z.infer<typeof tradeRowSchema>;
export type TradeSide = z.infer<typeof tradeSideSchema>;
export type Trade = z.infer<typeof tradeSchema>;
export type TradeSummary = z.infer<typeof tradeSummarySchema>;
