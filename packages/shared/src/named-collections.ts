import { z } from "zod";
import { binderAccentColorSchema, binderCoverImageSchema } from "./binder-presentation.js";
import { raritySchema } from "./cards.js";
import { DECK_TITLE_MAX_LENGTH } from "./decks.js";
import { collectionConditionSchema, collectionLanguageSchema } from "./explorer-filters.js";
import { currencyCodeSchema, decimalStringSchema, finishSchema } from "./money.js";
import { printingIdSchema, snapshotIdSchema, timestampSchema, uuidSchema } from "./values.js";

// Named collections are separate physical holdings. These primitives only
// describe naming/routing for an import destination; they never authorize a
// write and share no identity with the primary collection.

/** Reserved prefix for internal collections, including a registered deck's own copies. */
export const internalCollectionNamespacePrefix = "deck-owned";

/** Reserved namespace family, e.g. `deck-owned`, `deck-owned-<uuid>`; never a user `collection-<uuid>` source. */
export function isInternalCollectionNamespace(namespace: string): boolean {
  return (
    namespace === internalCollectionNamespacePrefix || namespace.startsWith(`${internalCollectionNamespacePrefix}-`)
  );
}

function codePointLength(value: string): number {
  return [...value].length;
}

// Routing identifier. Any accepted casing is normalized to canonical lowercase;
// malformed UUID shapes are rejected outright.
export const namedCollectionIdSchema = uuidSchema.transform((value) => value.toLowerCase());
export type NamedCollectionId = z.infer<typeof namedCollectionIdSchema>;

// Source namespaces are historical and may be long, so the bound stays 1..200
// canonical (trimmed) characters. Deliberately not narrowed to 64.
export const namedCollectionSourceNamespaceSchema = z
  .string()
  .trim()
  .refine((value) => codePointLength(value) >= 1, {
    message: "Source namespaces must not be blank",
  })
  .refine((value) => value.length <= 200, {
    message: "Source namespaces must be at most 200 characters",
  });

const controlCharacterPattern = /[\u0000-\u001f\u007f-\u009f]/u;

// Display names are human labels: trimmed, NFC-normalized, 1..100 Unicode code
// points, punctuation preserved, and free of C0/C1 control characters.
export const namedCollectionDisplayNameSchema = z
  .string()
  .transform((value) => value.trim().normalize("NFC"))
  .refine((value) => codePointLength(value) >= 1, {
    message: "Display names must not be blank",
  })
  .refine((value) => codePointLength(value) <= 100, {
    message: "Display names must be at most 100 Unicode code points",
  })
  .refine((value) => !controlCharacterPattern.test(value), {
    message: "Display names must not contain control characters",
  });

// Locale-independent canonical key: trim + NFC + lower case + NFC. Two names
// that differ only by case, surrounding whitespace, or Unicode composition
// share one key; every other difference stays significant.
export function canonicalNamedCollectionNameKey(name: string): string {
  return name.trim().normalize("NFC").toLowerCase().normalize("NFC");
}

export const collectionImportModeSchema = z.literal("import-replace");
export type CollectionImportMode = z.infer<typeof collectionImportModeSchema>;

export const collectionDestinationSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("new"),
      proposedCollectionId: namedCollectionIdSchema,
      proposedSourceNamespace: namedCollectionSourceNamespaceSchema,
      name: namedCollectionDisplayNameSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("existing"),
      collectionId: namedCollectionIdSchema,
    })
    .strict(),
]);
export type CollectionDestination = z.infer<typeof collectionDestinationSchema>;

export const destinationReviewFingerprintSchema = z.string().regex(/^[0-9a-f]{64}$/u);
export type DestinationReviewFingerprint = z.infer<typeof destinationReviewFingerprintSchema>;

// Guarded rename of one existing collection's human label. The public UUID and
// the caller's expected current label form the optimistic-concurrency guard;
// no source namespace or collection kind is ever accepted on the wire.
const binderPresentationFields = {
  accentColor: binderAccentColorSchema.nullable().optional(),
  coverImage: binderCoverImageSchema.nullable().optional(),
};
const binderPresentationResponseFields = {
  accentColor: binderAccentColorSchema.nullable(),
  coverImage: binderCoverImageSchema.nullable(),
};

export const namedCollectionRenameRequestSchema = z.strictObject({
  displayName: namedCollectionDisplayNameSchema,
  expectedDisplayName: namedCollectionDisplayNameSchema,
  ...binderPresentationFields,
  // Optional optimistic presentation preconditions; the one-time carry-over
  // sends the values it observed so a second tab cannot be overwritten.
  expectedAccentColor: binderAccentColorSchema.nullable().optional(),
  expectedCoverImage: binderCoverImageSchema.nullable().optional(),
});
export type NamedCollectionRenameRequest = z.infer<typeof namedCollectionRenameRequestSchema>;

export const namedCollectionRenameResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
  ...binderPresentationResponseFields,
});
export type NamedCollectionRenameResponse = z.infer<typeof namedCollectionRenameResponseSchema>;

// Lifecycle writes never accept a caller-chosen timestamp and never accept an
// identity in the body: the collection UUID stays in the path. The reviewed
// label, active head and moved-copy count are optimistic-concurrency guards; the
// server computes retiredAt/restoredAt exactly once.
const namedCollectionExpectedHeadSchema = z.union([z.string().min(1).max(200), z.null()]);

export const namedCollectionRetireRequestSchema = z.strictObject({
  expectedDisplayName: namedCollectionDisplayNameSchema,
  expectedActiveSnapshotId: namedCollectionExpectedHeadSchema,
  // The count the dialog showed. Apply refuses if the live release set differs.
  expectedRelocatedCopies: z.number().int().nonnegative(),
});
export type NamedCollectionRetireRequest = z.infer<typeof namedCollectionRetireRequestSchema>;

export const namedCollectionRetireResponseSchema = z.strictObject({
  state: z.literal("retired"),
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
  retiredAt: timestampSchema,
});
export type NamedCollectionRetireResponse = z.infer<typeof namedCollectionRetireResponseSchema>;

const mergeHeadIdSchema = z.string().min(1).max(200);
export const namedCollectionMergeReviewSchema = z.strictObject({
  sourceId: namedCollectionIdSchema,
  destinationId: namedCollectionIdSchema,
  sourceDisplayName: namedCollectionDisplayNameSchema,
  destinationDisplayName: namedCollectionDisplayNameSchema,
  sourceActiveSnapshotId: mergeHeadIdSchema,
  destinationActiveSnapshotId: mergeHeadIdSchema,
  sourceLotCount: z.number().int().positive(),
  sourceCopyCount: z.number().int().positive(),
  destinationCopyCount: z.number().int().nonnegative(),
});
export type NamedCollectionMergeReview = z.infer<typeof namedCollectionMergeReviewSchema>;

export const namedCollectionMergeResponseSchema = z.strictObject({
  sourceId: namedCollectionIdSchema,
  destinationId: namedCollectionIdSchema,
  destinationSnapshotId: mergeHeadIdSchema,
  movedLots: z.number().int().positive(),
  movedCopies: z.number().int().positive(),
  timestamp: timestampSchema,
});
export type NamedCollectionMergeResponse = z.infer<typeof namedCollectionMergeResponseSchema>;

export const namedCollectionRestoreRequestSchema = z.strictObject({
  expectedDisplayName: namedCollectionDisplayNameSchema,
  expectedActiveSnapshotId: namedCollectionExpectedHeadSchema,
  expectedRetiredAt: timestampSchema,
  displayName: namedCollectionDisplayNameSchema.optional(),
});
export type NamedCollectionRestoreRequest = z.infer<typeof namedCollectionRestoreRequestSchema>;

export const namedCollectionCreateRequestSchema = z.strictObject({
  displayName: namedCollectionDisplayNameSchema,
  ...binderPresentationFields,
});
export type NamedCollectionCreateRequest = z.infer<typeof namedCollectionCreateRequestSchema>;

export const namedCollectionCreateResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
  ...binderPresentationResponseFields,
});
export type NamedCollectionCreateResponse = z.infer<typeof namedCollectionCreateResponseSchema>;

export const namedCollectionRestoreResponseSchema = z.strictObject({
  state: z.literal("restored"),
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
});
export type NamedCollectionRestoreResponse = z.infer<typeof namedCollectionRestoreResponseSchema>;

// What Delete will release before it retires a binder. Only aggregate counts and
// deck titles are public; no lot, copy or source-namespace identity is exposed.
export const namedCollectionDeletionSchema = z.strictObject({
  registeredDecks: z
    .array(
      z.strictObject({
        deckId: uuidSchema,
        title: z.string().min(1).max(DECK_TITLE_MAX_LENGTH),
        copies: z.number().int().positive(),
      }),
    )
    .max(1000),
  registeredCopies: z.number().int().nonnegative(),
  relocatedCopies: z.number().int().nonnegative(),
});
export type NamedCollectionDeletion = z.infer<typeof namedCollectionDeletionSchema>;

// Bounded lifecycle decision for the UI. On the current store every active
// binder is deletable; a malformed retirement facet is an integrity failure.
export const namedCollectionLifecycleSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  canDelete: z.literal(true),
  reason: z.null(),
  displayName: namedCollectionDisplayNameSchema,
  activeSnapshotId: z.string().min(1).nullable(),
  deletion: namedCollectionDeletionSchema,
});
export type NamedCollectionLifecycle = z.infer<typeof namedCollectionLifecycleSchema>;

// ---------------------------------------------------------------------------
// Scoped public read contracts.
//
// A collection is addressed only by its stable public UUID. These schemas
// deliberately have no source-namespace field: strict parsing rejects any
// response that would leak an internal namespace as a public identity.
// ---------------------------------------------------------------------------

export const namedCollectionKindSchema = z.enum(["import", "manual"]);
export type NamedCollectionKind = z.infer<typeof namedCollectionKindSchema>;

export const namedCollectionCurrentValueSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("known"),
    amount: decimalStringSchema,
    currency: z.literal("USD"),
    pricedLots: z.number().int().nonnegative(),
    pricedQuantity: z.number().int().nonnegative(),
  }),
  z.strictObject({
    state: z.literal("unknown"),
    reason: z.string().min(1),
    pricedLots: z.number().int().nonnegative(),
    pricedQuantity: z.number().int().nonnegative(),
  }),
]);
export type NamedCollectionCurrentValue = z.infer<typeof namedCollectionCurrentValueSchema>;

export const namedCollectionComparisonPriceSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("known"),
    amount: decimalStringSchema,
    currency: currencyCodeSchema,
    observedAt: z.string().min(1),
  }),
  z.strictObject({ state: z.literal("unknown"), reason: z.string().min(1), observedAt: z.string().min(1) }),
  z.strictObject({ state: z.literal("missing") }),
]);
export type NamedCollectionComparisonPrice = z.infer<typeof namedCollectionComparisonPriceSchema>;

export const namedCollectionSummarySchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
  ...binderPresentationResponseFields,
  coverTypeLine: z.string().nullable().optional(),
  kind: namedCollectionKindSchema,
  activeSnapshotId: z.string().min(1).nullable(),
  totalLots: z.number().int().nonnegative(),
  totalQuantity: z.number().int().nonnegative(),
  currentValue: namedCollectionCurrentValueSchema,
});
export type NamedCollectionSummary = z.infer<typeof namedCollectionSummarySchema>;

export const namedCollectionOverviewSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.literal("named-collection-metadata-absent"),
  }),
  z.strictObject({
    state: z.literal("available"),
    collections: z.array(namedCollectionSummarySchema),
  }),
]);

/** Exact USD cents text such as "12.30"; a week change can be negative. */
const centsStringSchema = z.string().regex(/^\d+\.\d{2}$/);
const overviewBucketSchema = z.strictObject({ quantity: z.number().int().nonnegative(), value: centsStringSchema });

export const overviewColorKeys = [
  "white",
  "blue",
  "black",
  "red",
  "green",
  "multicolor",
  "colorless",
  "other",
] as const;
export const overviewTypeKeys = [
  "creature",
  "instant",
  "sorcery",
  "artifact",
  "enchantment",
  "planeswalker",
  "land",
  "other",
] as const;
export const overviewRarityKeys = ["mythic", "rare", "uncommon", "common", "other"] as const;

/** Optional binder scope for the breakdown query; the binder id matches the other binder routes. */
export const namedCollectionOverviewBreakdownQuerySchema = z.strictObject({
  collectionId: namedCollectionIdSchema.optional(),
});

/** Whole-collection breakdown: each of color, type and rarity counts every binder copy exactly once. */
export const namedCollectionOverviewBreakdownSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.literal("named-collection-metadata-absent"),
  }),
  z.strictObject({ state: z.literal("not-found") }),
  z.strictObject({
    state: z.literal("available"),
    color: z.record(z.enum(overviewColorKeys), overviewBucketSchema),
    type: z.record(z.enum(overviewTypeKeys), overviewBucketSchema),
    rarity: z.record(z.enum(overviewRarityKeys), overviewBucketSchema),
    /** Today's copies at a week-ago prices versus now; null when price history does not cover both days. */
    weekChange: z
      .string()
      .regex(/^-?\d+\.\d{2}$/)
      .nullable(),
    registeredDecks: z.array(
      z.strictObject({
        deckId: uuidSchema,
        title: z.string().min(1),
        /** Null when no copy in the deck has a known price. */
        value: centsStringSchema.nullable(),
        /** Copies per binder they were taken from; copies whose binder is gone are left out. */
        binders: z.array(
          z.strictObject({
            collectionId: namedCollectionIdSchema,
            displayName: namedCollectionDisplayNameSchema,
            quantity: z.number().int().positive(),
          }),
        ),
      }),
    ),
  }),
]);
export type NamedCollectionOverviewBreakdown = z.infer<typeof namedCollectionOverviewBreakdownSchema>;

export const namedCollectionItemSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  snapshotId: z.string().min(1),
  lotId: uuidSchema,
  oracleId: uuidSchema.optional(),
  printingId: uuidSchema.optional(),
  finish: finishSchema.optional(),
  condition: z.string().min(1).max(100),
  language: z.string().min(1).max(20).optional(),
  quantity: z.number().int().positive(),
  importBatchId: uuidSchema.optional(),
  importRowOrdinal: z.number().int().positive().optional(),
  /** Current mark; null when the store predates the editable lot columns. */
  signed: z.boolean().nullable(),
  proxy: z.boolean().nullable(),
  altered: z.boolean().nullable(),
  misprint: z.boolean().nullable(),
  purchasePriceAmount: decimalStringSchema.optional(),
  purchasePriceCurrency: currencyCodeSchema.optional(),
  acquiredAt: z.string().min(1).optional(),
  createdAt: z.string().min(1),
  cardName: z.string().min(1).max(500),
  /** Printed flavor name when this exact card renames its Oracle identity. */
  displayName: z.string().min(1).max(500).optional(),
  setCode: z.string().min(1).max(20).optional(),
  setName: z.string().min(1).max(300).optional(),
  collectorNumber: z.string().min(1).max(50).optional(),
  rarity: raritySchema.optional(),
  imageUri: z.string().min(1).optional(),
  imageFace: z.number().int().optional(),
  imageSize: z.enum(["small", "normal"]).optional(),
  comparisonPrice: namedCollectionComparisonPriceSchema,
  /** Present only with `group=card`: facts over every matching lot behind this card entry. */
  group: z
    .strictObject({
      lots: z.number().int().positive(),
      /** Different printing and finish pairs among those lots. */
      versions: z.number().int().positive(),
      quantity: z.number().int().positive(),
      pricedQuantity: z.number().int().nonnegative(),
      value: centsStringSchema.nullable(),
    })
    .optional(),
});
export type NamedCollectionItem = z.infer<typeof namedCollectionItemSchema>;

// One distinct card across every active binder. `key` falls back to the lot for
// a card without an identity so an unresolved lot still appears once.
export const collectionCandidateSchema = z.strictObject({
  key: z.string().min(1),
  oracleId: uuidSchema.optional(),
  cardName: z.string().min(1).max(500),
  printingId: uuidSchema.optional(),
  finish: finishSchema.optional(),
  imageFace: z.number().int().optional(),
  /** The sourced scan size for this card; absent when the catalog has no scan. */
  imageSize: z.enum(["small", "normal"]).optional(),
  quantity: z.number().int().positive(),
});
export type CollectionCandidate = z.infer<typeof collectionCandidateSchema>;

export const collectionCandidatesResponseSchema = z.strictObject({
  candidates: z.array(collectionCandidateSchema).max(100_000),
  truncated: z.boolean(),
});
export type CollectionCandidatesResponse = z.infer<typeof collectionCandidatesResponseSchema>;

export const namedCollectionReviewPageSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  displayName: namedCollectionDisplayNameSchema,
  ...binderPresentationResponseFields,
  coverTypeLine: z.string().nullable().optional(),
  kind: namedCollectionKindSchema,
  activeSnapshotId: z.string().min(1).nullable(),
  previousSnapshotId: z.string().min(1).nullable(),
  totalLots: z.number().int().nonnegative(),
  totalQuantity: z.number().int().nonnegative(),
  matchingLots: z.number().int().nonnegative(),
  matchingQuantity: z.number().int().nonnegative(),
  currentValue: namedCollectionCurrentValueSchema,
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  /** Present only with `group=card`: the number of grouped card entries matching. */
  matchingCards: z.number().int().nonnegative().optional(),
  items: z.array(namedCollectionItemSchema),
});
export type NamedCollectionReviewPage = z.infer<typeof namedCollectionReviewPageSchema>;

export const namedCollectionHistoryEntrySchema = z.strictObject({
  snapshotId: z.string().min(1),
  previousSnapshotId: z.string().min(1).nullable(),
  operation: z.enum(["import-replace", "manual-edit"]),
  createdAt: z.string().min(1),
  isActive: z.boolean(),
});
export type NamedCollectionHistoryEntry = z.infer<typeof namedCollectionHistoryEntrySchema>;

export const namedCollectionHistoryPageSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  entries: z.array(namedCollectionHistoryEntrySchema),
});
export type NamedCollectionHistoryPage = z.infer<typeof namedCollectionHistoryPageSchema>;

export const namedCollectionSetProgressSchema = z.strictObject({
  setCode: z.string().min(1).max(20),
  setName: z.string().min(1).max(300),
  releasedAt: z.discriminatedUnion("state", [
    z.strictObject({ state: z.literal("known"), value: z.string().min(1) }),
    z.strictObject({ state: z.literal("unknown"), reason: z.literal("not-in-source") }),
  ]),
  totalCards: z.number().int().nonnegative(),
  ownedCards: z.number().int().nonnegative(),
  completionPercent: z.number().finite(),
});
export type NamedCollectionSetProgress = z.infer<typeof namedCollectionSetProgressSchema>;

export const namedCollectionSetProgressPageSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  offset: z.number().int().nonnegative(),
  limit: z.number().int().positive(),
  totalSets: z.number().int().nonnegative(),
  sets: z.array(namedCollectionSetProgressSchema),
});
export type NamedCollectionSetProgressPage = z.infer<typeof namedCollectionSetProgressPageSchema>;

export const namedCollectionSnapshotGuardSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  expectedActiveSnapshotId: snapshotIdSchema,
});

// Omitted fields keep their existing value. A null price clears both amount and currency.
export const namedCollectionLotEditFieldsSchema = z.strictObject({
  printingId: printingIdSchema.optional(),
  finish: finishSchema.optional(),
  condition: collectionConditionSchema.optional(),
  language: collectionLanguageSchema.optional(),
  purchasePrice: z.strictObject({ amount: decimalStringSchema, currency: currencyCodeSchema }).nullable().optional(),
  proxy: z.boolean().optional(),
  signed: z.boolean().optional(),
  altered: z.boolean().optional(),
  misprint: z.boolean().optional(),
});

const bulkLotsSchema = z.strictObject({
  lots: z
    .array(
      z.strictObject({
        lotId: uuidSchema.transform((value) => value.toLowerCase()),
        quantity: z.number().int().min(1).max(1_000_000),
        expectedActiveSnapshotId: snapshotIdSchema,
      }),
    )
    .min(1)
    .max(20_000)
    .refine((lots) => new Set(lots.map(({ lotId }) => lotId)).size === lots.length, "A lot may only appear once"),
});

export const namedCollectionLotBulkRequestSchema = z.discriminatedUnion("action", [
  bulkLotsSchema.extend({ action: z.literal("move"), target: namedCollectionSnapshotGuardSchema }),
  bulkLotsSchema.extend({ action: z.literal("copy"), target: namedCollectionSnapshotGuardSchema }),
  bulkLotsSchema.extend({
    action: z.literal("edit"),
    changes: namedCollectionLotEditFieldsSchema.refine(
      (changes) => Object.values(changes).some((value) => value !== undefined),
      "Provide at least one field to change",
    ),
  }),
  bulkLotsSchema.extend({ action: z.literal("remove") }),
]);
export type NamedCollectionLotBulkRequest = z.infer<typeof namedCollectionLotBulkRequestSchema>;
export type NamedCollectionLotEditFields = z.infer<typeof namedCollectionLotEditFieldsSchema>;

export const namedCollectionLotBulkResponseSchema = z.strictObject({
  undo: z.array(namedCollectionSnapshotGuardSchema).min(1).max(2),
});
export type NamedCollectionLotBulkResponse = z.infer<typeof namedCollectionLotBulkResponseSchema>;

/** One physical lot in a selection read; optional facts are omitted as on detail items. */
export const namedCollectionSelectionLotSchema = z.strictObject({
  lotId: uuidSchema,
  oracleId: uuidSchema.optional(),
  quantity: z.number().int().positive(),
  finish: finishSchema.optional(),
  condition: z.string().min(1).max(100),
  language: z.string().min(1).max(20).optional(),
  purchasePriceAmount: decimalStringSchema.optional(),
  purchasePriceCurrency: currencyCodeSchema.optional(),
  proxy: z.boolean().nullable(),
  signed: z.boolean().nullable(),
  altered: z.boolean().nullable(),
  misprint: z.boolean().nullable(),
});
export type NamedCollectionSelectionLot = z.infer<typeof namedCollectionSelectionLotSchema>;

export const namedCollectionLotsResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  activeSnapshotId: z.string().min(1).nullable(),
  lots: z.array(namedCollectionSelectionLotSchema).max(20_000),
});
export type NamedCollectionLotsResponse = z.infer<typeof namedCollectionLotsResponseSchema>;
