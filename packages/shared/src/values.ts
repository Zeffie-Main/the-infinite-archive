import { z } from "zod";

export const nonEmptyTextSchema = z.string().trim().min(1).max(4_096);
export const uuidSchema = z.string().uuid();
export const sha256Schema = z.string().regex(/^[a-f0-9]{64}$/, "Expected a lowercase SHA-256 hash");
export const timestampSchema = z.iso.datetime({ offset: true });
export const dateSchema = z.iso.date();

export const oracleIdSchema = uuidSchema.brand<"OracleId">();
export const printingIdSchema = uuidSchema.brand<"PrintingId">();
export const snapshotIdSchema = uuidSchema.brand<"SnapshotId">();
export const deckIdSchema = uuidSchema.brand<"DeckId">();
export const deckVersionIdSchema = uuidSchema.brand<"DeckVersionId">();
export const deckEntryIdSchema = uuidSchema.brand<"DeckEntryId">();
export const unresolvedDeckIdentityIdSchema = uuidSchema.brand<"UnresolvedDeckIdentityId">();

export const unknownReasonSchema = z.enum([
  "not-provided",
  "not-in-source",
  "not-applicable",
  "unresolved",
]);

export const unknownValueSchema = z
  .object({
    state: z.literal("unknown"),
    reason: unknownReasonSchema,
    detail: z.string().trim().min(1).max(500).optional(),
  })
  .strict();

export function knowledgeSchema<T extends z.ZodType>(valueSchema: T) {
  return z.discriminatedUnion("state", [
    z.object({ state: z.literal("known"), value: valueSchema }).strict(),
    unknownValueSchema,
  ]);
}

export type UnknownReason = z.infer<typeof unknownReasonSchema>;
export type UnknownValue = z.infer<typeof unknownValueSchema>;
