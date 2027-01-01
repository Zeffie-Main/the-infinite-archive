import { z } from "zod";
import { buildabilityOptionsSchema } from "./deck-buildability.js";
import { DECK_TITLE_MAX_LENGTH } from "./decks.js";
import { finishSchema } from "./money.js";
import { internalCollectionNamespacePrefix, namedCollectionIdSchema } from "./named-collections.js";
import { deckEntryIdSchema, deckIdSchema, deckVersionIdSchema, timestampSchema, uuidSchema } from "./values.js";
import { catalogReviewBindingSchema } from "./wire.js";

/**
 * One stable internal collection holds a registered deck's own copies for the
 * deck's whole life. The namespace is derived only from the deck identity, so a
 * re-registration reuses the same collection and can never collide with a binder
 * source (`collection-<uuid>`).
 */
export function registeredDeckSourceNamespace(deckId: string): string {
  return `${internalCollectionNamespacePrefix}-${deckId}`;
}

/**
 * The stored label of that internal collection. It is deck-UUID-derived, is
 * never shown as a binder, and cannot collide with a user-owned deck title.
 */
export function registeredDeckDisplayName(deckId: string): string {
  return `Registered deck ${deckId}`;
}

/**
 * The new registered-deck store has the `registered_decks` facet. The old ledger
 * store does not, so every new route and dialog is gated on this capability:
 * `unavailable` means keep the existing ledger behaviour untouched.
 */
export const registeredDeckSummarySchema = z.strictObject({
  deckId: deckIdSchema,
  collectionId: uuidSchema,
  registeredAt: timestampSchema,
  builtVersionId: deckVersionIdSchema,
  copyCount: z.number().int().nonnegative(),
});
export type RegisteredDeckSummaryWire = z.infer<typeof registeredDeckSummarySchema>;

export const registeredDeckStateSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable"), reason: z.string().max(200).optional() }),
  z.strictObject({ state: z.literal("available"), registration: registeredDeckSummarySchema.nullable() }),
]);

export const registeredDeckListSchema = z.discriminatedUnion("state", [
  z.strictObject({ state: z.literal("unavailable"), reason: z.string().max(200).optional() }),
  z.strictObject({ state: z.literal("available"), decks: z.array(registeredDeckSummarySchema) }),
]);

/** The card count the dialog showed; a mismatch is refused rather than acting on a different set. */
const expectedCopyCount = z.number().int().nonnegative().optional();

/** The only ways out of a registration. Delete cards is explicit and permanent. */
export const registeredDeckDisassembleRequestSchema = z.discriminatedUnion("mode", [
  z.strictObject({ mode: z.literal("move"), collectionId: namedCollectionIdSchema, expectedCopyCount }),
  /** Our adaptation: create "Unfiled" in the same transaction when no binder exists. */
  z.strictObject({ mode: z.literal("move-new"), expectedCopyCount }),
  z.strictObject({
    mode: z.literal("new-deck"),
    title: z.string().trim().min(1).max(DECK_TITLE_MAX_LENGTH),
    expectedCopyCount,
  }),
  z.strictObject({ mode: z.literal("delete"), confirm: z.literal(true), expectedCopyCount }),
]);
export type RegisteredDeckDisassembleRequest = z.infer<typeof registeredDeckDisassembleRequestSchema>;

export const registeredDeckDisassembleResponseSchema = z.strictObject({
  state: z.literal("disassembled"),
  deckId: deckIdSchema,
  releasedQuantity: z.number().int().nonnegative(),
  mode: z.enum(["move", "move-new", "new-deck", "delete"]),
  destinationCollectionId: uuidSchema.optional(),
  newDeckId: deckIdSchema.optional(),
});

/**
 * Build (first registration) and Update (add copies, rebind the built version)
 * take a server-derived plan, not client-supplied lot ids. The plan is reviewed
 * once and re-derived at apply, so a changed binder head or deck version cannot
 * be applied. The fingerprint is review data, never write authority.
 */
export const registeredDeckRegistrationRequestSchema = z.strictObject({
  mode: z.enum(["build", "update"]),
  versionId: deckVersionIdSchema,
  /** Matching options are part of the reviewed action, never client-supplied lot authority. */
  options: buildabilityOptionsSchema,
});
export type RegisteredDeckRegistrationRequest = z.infer<typeof registeredDeckRegistrationRequestSchema>;

const quantity = z.number().int().nonnegative();
export const registeredDeckRegistrationPlanSchema = z.strictObject({
  state: z.literal("planned"),
  mode: z.enum(["build", "update"]),
  deckId: deckIdSchema,
  versionId: deckVersionIdSchema,
  registration: registeredDeckSummarySchema.nullable(),
  /** One group per binder or registered deck the reviewed copies come from. */
  sources: z
    .array(
      z.strictObject({
        collectionId: namedCollectionIdSchema,
        displayName: z.string().trim().min(1).max(500),
        /** A registered-deck source is taken from; its deck stays registered with the remainder. */
        kind: z.enum(["binder", "registered-deck"]),
        lines: z
          .array(
            z.strictObject({
              entryId: deckEntryIdSchema,
              name: z.string().trim().min(1).max(500),
              lotId: uuidSchema,
              quantity: z.number().int().min(1).max(1_000_000),
              setCode: z.string().min(1).max(20).nullable(),
              collectorNumber: z.string().min(1).max(50).nullable(),
              finish: finishSchema.nullable(),
              language: z.string().min(1).max(20).nullable(),
            }),
          )
          .max(20_000),
      }),
    )
    .max(100),
  /** Required cards the collection cannot cover. They stay on the deck list and create no copy. */
  missing: z
    .array(z.strictObject({ entryId: deckEntryIdSchema, name: z.string().min(1).max(500), quantity }))
    .max(20_000),
  requiredQuantity: quantity,
  plannedQuantity: quantity,
  /** Copies the deck already owns; Update keeps them and never moves them here. */
  ownedQuantity: quantity,
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  /** The verified catalog/user state the review was derived from; apply must still see it. */
  catalogReview: catalogReviewBindingSchema.optional(),
});
export type RegisteredDeckRegistrationPlan = z.infer<typeof registeredDeckRegistrationPlanSchema>;

export const registeredDeckRegistrationApplyRequestSchema = registeredDeckRegistrationRequestSchema.extend({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/u),
  /** Required on a split store; absent only on the single-database fallback. */
  expectedCatalogReview: catalogReviewBindingSchema.optional(),
});
export type RegisteredDeckRegistrationApplyRequest = z.infer<typeof registeredDeckRegistrationApplyRequestSchema>;

export const registeredDeckRegistrationResponseSchema = z.strictObject({
  state: z.literal("registered"),
  mode: z.enum(["build", "update"]),
  registration: registeredDeckSummarySchema,
});
