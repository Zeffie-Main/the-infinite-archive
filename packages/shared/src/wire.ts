// Provider- and persistence-independent loopback API wire contracts shared by
// the browser and the API. These mirror the response shapes produced by the
// API service (apps/api) and are the canonical replacements for the browser's
// former hand-copied response types. They carry no database-driver or storage
// implementation types.

import { z } from "zod";
import { cardVersionFactsSchema, colorSchema, imageStatusSchema, printingTextFaceSchema } from "./cards.js";
import {
  commanderDeckValidationResultSchema,
  commanderDeckValidationStateSchema,
  commanderPartnerHintSchema,
} from "./commander-deck-validation.js";
import { commanderLegalityResultSchema } from "./commander-legality.js";
import {
  DECK_TITLE_MAX_LENGTH,
  deckArtworkRefSchema,
  deckDocumentSchema,
  deckEntrySchema,
  deckFormatSchema,
} from "./decks.js";
import { collectionConditionSchema, collectionLanguageSchema } from "./explorer-filters.js";
import { currencyCodeSchema, decimalStringSchema, finishSchema } from "./money.js";
import {
  namedCollectionIdSchema,
  namedCollectionLotEditFieldsSchema,
  namedCollectionMergeReviewSchema,
  namedCollectionSnapshotGuardSchema,
} from "./named-collections.js";
import {
  dateSchema,
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  knowledgeSchema,
  nonEmptyTextSchema,
  oracleIdSchema,
  printingIdSchema,
  sha256Schema,
  snapshotIdSchema,
  timestampSchema,
  uuidSchema,
} from "./values.js";

// A review pins the visible catalog generation and mutable user-state epoch.
const catalogCounterSchema = z
  .string()
  .max(19)
  .refine((value) => /^(0|[1-9][0-9]*)$/u.test(value) && BigInt(value) <= 9223372036854775807n);
const catalogIdentifierSchema = z.string().min(1).max(256);
export const catalogReviewBindingSchema = z.strictObject({
  version: z.literal(1),
  storeId: catalogIdentifierSchema,
  generationId: catalogIdentifierSchema,
  dependencySetId: z.union([sha256Schema, z.uuid()]),
  activationSequence: catalogCounterSchema,
  referenceEpoch: catalogCounterSchema,
  gateRevision: catalogCounterSchema,
  sourceSnapshotId: catalogIdentifierSchema,
});
export type CatalogReviewBinding = z.infer<typeof catalogReviewBindingSchema>;

// The preview is echoed in full when the user confirms the merge.
export const namedCollectionMergeRequestSchema = namedCollectionMergeReviewSchema.extend({
  expectedCatalogReview: catalogReviewBindingSchema,
});
export type NamedCollectionMergeRequest = z.infer<typeof namedCollectionMergeRequestSchema>;

export const namedCollectionLotMergeRequestSchema = z.strictObject({
  expectedActiveSnapshotId: snapshotIdSchema,
  expectedGroupsHash: sha256Schema,
  expectedCatalogReview: catalogReviewBindingSchema,
});
export type NamedCollectionLotMergeRequest = z.infer<typeof namedCollectionLotMergeRequestSchema>;

export const namedCollectionLotMergePreviewSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  displayName: nonEmptyTextSchema,
  review: namedCollectionLotMergeRequestSchema,
  groups: z.array(
    z.strictObject({
      groupId: z.string().regex(/^[a-f0-9]{32}$/u),
      lotCount: z.number().int().min(2),
      quantity: z.number().int().min(2).max(1_000_000),
      displayName: nonEmptyTextSchema,
      printingId: printingIdSchema,
      finish: finishSchema.nullable(),
      condition: z.string(),
      language: z.string().nullable(),
      purchasePriceAmount: z.string().nullable(),
      purchasePriceCurrency: z.string().nullable(),
      acquiredAt: z.string().nullable(),
      mergedProxyState: z.enum(["true", "false", "unknown"]),
    }),
  ),
});
export type NamedCollectionLotMergePreview = z.infer<typeof namedCollectionLotMergePreviewSchema>;

export const namedCollectionLotMergeResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  snapshotId: snapshotIdSchema,
  mergedGroups: z.number().int().positive(),
  mergedCopies: z.number().int().positive(),
});
export type NamedCollectionLotMergeResponse = z.infer<typeof namedCollectionLotMergeResponseSchema>;

export const namedCollectionLotPriceResetModeSchema = z.enum(["today", "clear"]);
export type NamedCollectionLotPriceResetMode = z.infer<typeof namedCollectionLotPriceResetModeSchema>;

// A reviewed whole-binder paid-price reset: the preview's review fields are echoed
// unchanged, and the hash pins both the binder head and the computed prices.
export const namedCollectionLotPriceResetReviewSchema = z.strictObject({
  mode: namedCollectionLotPriceResetModeSchema,
  expectedActiveSnapshotId: snapshotIdSchema,
  expectedReviewHash: sha256Schema,
  expectedCatalogReview: catalogReviewBindingSchema,
});
export const namedCollectionLotPriceResetPreviewRequestSchema = z.strictObject({
  mode: namedCollectionLotPriceResetModeSchema,
});
export type NamedCollectionLotPriceResetPreviewRequest = z.infer<
  typeof namedCollectionLotPriceResetPreviewRequestSchema
>;

export const namedCollectionLotPriceResetPreviewSchema = z.strictObject({
  mode: namedCollectionLotPriceResetModeSchema,
  review: namedCollectionLotPriceResetReviewSchema,
  changedCopies: z.number().int().nonnegative(),
  changedLots: z.number().int().nonnegative(),
  alreadySameCopies: z.number().int().nonnegative(),
  withoutPriceCopies: z.number().int().nonnegative(),
  totalBefore: decimalStringSchema.nullable(),
  totalAfter: decimalStringSchema.nullable(),
});
export type NamedCollectionLotPriceResetPreview = z.infer<typeof namedCollectionLotPriceResetPreviewSchema>;

export const namedCollectionLotPriceResetResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  snapshotId: snapshotIdSchema,
  changedLots: z.number().int().positive(),
  changedCopies: z.number().int().positive(),
});
export type NamedCollectionLotPriceResetResponse = z.infer<typeof namedCollectionLotPriceResetResponseSchema>;

// Correct one lot against the binder head the client reviewed.
export const namedCollectionLotCorrectionRequestSchema = namedCollectionLotEditFieldsSchema.extend({
  printingId: printingIdSchema,
  finish: finishSchema,
  expectedActiveSnapshotId: snapshotIdSchema,
  quantity: z.number().int().min(1).max(1_000_000).optional(),
});
export type NamedCollectionLotCorrectionRequest = z.infer<typeof namedCollectionLotCorrectionRequestSchema>;

export const namedCollectionLotCorrectionResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  previousSnapshotId: snapshotIdSchema,
  snapshotId: snapshotIdSchema,
  replacedLotId: uuidSchema,
  lotId: uuidSchema,
  printingId: printingIdSchema,
  finish: finishSchema,
});
export type NamedCollectionLotCorrectionResponse = z.infer<typeof namedCollectionLotCorrectionResponseSchema>;

const lotTransferBinderSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  expectedActiveSnapshotId: snapshotIdSchema,
});
/** A binder's new head and the lot that holds the added copies. */
const addedBinderLotSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  snapshotId: snapshotIdSchema,
  lotId: uuidSchema,
});
const lotTransferCopiesSchema = z.strictObject({
  expectedActiveSnapshotId: snapshotIdSchema,
  quantity: z.number().int().min(1).max(1_000_000),
});
// Copies of one binder lot leave the binder, or go to another one. The client
// echoes the head of every binder it read.
export const namedCollectionLotTransferRequestSchema = z.discriminatedUnion("action", [
  lotTransferCopiesSchema.extend({ action: z.literal("remove") }),
  lotTransferCopiesSchema.extend({ action: z.literal("move"), target: lotTransferBinderSchema }),
  lotTransferCopiesSchema.extend({ action: z.literal("copy"), target: lotTransferBinderSchema }),
]);
export type NamedCollectionLotTransferRequest = z.infer<typeof namedCollectionLotTransferRequestSchema>;

export const namedCollectionLotTransferResponseSchema = z.strictObject({
  action: z.enum(["remove", "move", "copy"]),
  collectionId: namedCollectionIdSchema,
  lotId: uuidSchema,
  quantity: z.number().int().positive(),
  /** The source binder's head and the lot left in it; null when no copy is left. */
  snapshotId: snapshotIdSchema,
  remainingLotId: uuidSchema.nullable(),
  target: addedBinderLotSchema.nullable(),
});
export type NamedCollectionLotTransferResponse = z.infer<typeof namedCollectionLotTransferResponseSchema>;

// New copies of one exact printing and finish. An omitted condition or language
// takes the same default as a wished card moved into a binder.
export const namedCollectionCardAddRequestSchema = z.strictObject({
  expectedActiveSnapshotId: snapshotIdSchema,
  printingId: printingIdSchema,
  finish: finishSchema,
  quantity: z.number().int().min(1).max(1_000_000),
  condition: collectionConditionSchema.optional(),
  language: collectionLanguageSchema.optional(),
});
export type NamedCollectionCardAddRequest = z.infer<typeof namedCollectionCardAddRequestSchema>;

export const namedCollectionCardAddResponseSchema = addedBinderLotSchema;
export type NamedCollectionCardAddResponse = z.infer<typeof namedCollectionCardAddResponseSchema>;

export const namedCollectionUndoRequestSchema = z.strictObject({
  also: namedCollectionSnapshotGuardSchema.optional(),
  expectedActiveSnapshotId: snapshotIdSchema,
});
export type NamedCollectionUndoRequest = z.infer<typeof namedCollectionUndoRequestSchema>;

export const namedCollectionUndoResponseSchema = z.strictObject({
  collectionId: namedCollectionIdSchema,
  fromSnapshotId: snapshotIdSchema,
  toSnapshotId: snapshotIdSchema,
});
export type NamedCollectionUndoResponse = z.infer<typeof namedCollectionUndoResponseSchema>;

// ---- deck library and version summaries ----

export const deckCommanderColorStateSchema = z.enum(["known", "partial", "unknown", "none"]);

export const deckValidationSummarySchema = z.strictObject({
  versionId: deckVersionIdSchema,
  state: commanderDeckValidationStateSchema,
});

export const deckSummarySchema = z
  .object({
    deckId: deckIdSchema,
    createdAt: timestampSchema,
    updatedAt: timestampSchema,
    versionId: deckVersionIdSchema,
    revision: z.number().int().positive(),
    title: nonEmptyTextSchema.max(DECK_TITLE_MAX_LENGTH),
    entryCount: z.number().int().min(0),
    format: deckFormatSchema.optional(),
    playableQuantity: z.number().int().nonnegative().optional(),
    commanderColors: z.array(colorSchema).max(5),
    commanderColorState: deckCommanderColorStateSchema,
    // Persisted exact artwork, or null when no API-persisted explicit artwork
    // exists. The library uses this before consulting legacy local storage.
    artwork: deckArtworkRefSchema.nullable(),
    // Type line of the artwork's face; null when unknown (optional so existing stubs stay valid).
    artworkTypeLine: z.string().nullable().optional(),
    // Registered at the current physical allocation head; false when unreadable.
    registered: z.boolean(),
    validation: deckValidationSummarySchema.nullable().optional(),
  })
  .strict();

// ---- deck presentation (name + artwork) save ----

export const deckPresentationSaveRequestSchema = z
  .object({
    title: nonEmptyTextSchema.max(DECK_TITLE_MAX_LENGTH),
    expectedActiveVersionId: deckVersionIdSchema,
    // Null clears the persisted presentation artwork; a concrete ref persists it.
    artwork: deckArtworkRefSchema.nullable(),
  })
  .strict();

export const deckPresentationResponseSchema = z
  .object({
    document: deckDocumentSchema,
    artwork: deckArtworkRefSchema.nullable(),
    catalogReview: catalogReviewBindingSchema.optional(),
  })
  .strict();

export const deckVersionSummarySchema = z
  .object({
    versionId: deckVersionIdSchema,
    revision: z.number().int().positive(),
    previousVersionId: deckVersionIdSchema.nullable(),
    createdAt: timestampSchema,
    title: nonEmptyTextSchema.max(DECK_TITLE_MAX_LENGTH),
    active: z.boolean(),
  })
  .strict();

export const deckListResponseSchema = z
  .object({ decks: z.array(deckSummarySchema), catalogReview: catalogReviewBindingSchema.optional() })
  .strict();
export const deckDocumentResponseSchema = z
  .object({ document: deckDocumentSchema, catalogReview: catalogReviewBindingSchema.optional() })
  .strict();
export const deckVersionsResponseSchema = z.object({ versions: z.array(deckVersionSummarySchema) }).strict();

// ---- Commander deck legality ----

export const commanderDeckLegalityQuerySchema = z.object({ versionId: deckVersionIdSchema.optional() }).strict();

export const commanderDeckLegalityUnavailableReasonSchema = z.enum([
  "deck-not-found",
  "version-not-found",
  "no-active-profile",
  "profile-catalog-unavailable",
  "catalog-snapshot-mismatch",
  "missing-card-facts",
]);

const evaluatedCommanderDeckLegalityResponseSchema = z
  .object({
    state: z.literal("evaluated"),
    deckId: deckIdSchema,
    deckVersionId: deckVersionIdSchema,
    deckRevision: z.number().int().positive(),
    profileId: nonEmptyTextSchema.max(100),
    effectiveDate: dateSchema,
    catalogSnapshotId: snapshotIdSchema,
    factsSnapshotId: snapshotIdSchema.optional(),
    result: commanderLegalityResultSchema,
  })
  .strict()
  .superRefine((response, context) => {
    for (const [field, outer, inner] of [
      ["profileId", response.profileId, response.result.profileId],
      ["effectiveDate", response.effectiveDate, response.result.effectiveDate],
      ["catalogSnapshotId", response.catalogSnapshotId, response.result.catalogSnapshotId],
      ["factsSnapshotId", response.factsSnapshotId, response.result.factsSnapshotId],
    ] as const) {
      if (outer !== inner) {
        context.addIssue({
          code: "custom",
          path: [field],
          message: `Outer ${field} must match the evaluated result`,
        });
      }
    }
  });

const unavailableCommanderDeckLegalityResponseSchema = z
  .object({
    state: z.literal("unavailable"),
    reason: commanderDeckLegalityUnavailableReasonSchema,
    deckId: deckIdSchema,
    requestedVersionId: deckVersionIdSchema.optional(),
    deckVersionId: deckVersionIdSchema.optional(),
    deckRevision: z.number().int().positive().optional(),
    profileId: nonEmptyTextSchema.max(100).optional(),
    catalogSnapshotId: snapshotIdSchema.optional(),
    factsSnapshotId: snapshotIdSchema.optional(),
    unavailableOracleIds: z
      .array(oracleIdSchema)
      .min(1)
      .max(100_000)
      .refine((values) => new Set(values).size === values.length, "Oracle IDs must be unique")
      .optional(),
    detail: z.string().trim().min(1).max(500).optional(),
  })
  .strict()
  .superRefine((response, context) => {
    const hasEvaluatedVersion = response.deckVersionId !== undefined && response.deckRevision !== undefined;
    if ((response.deckVersionId === undefined) !== (response.deckRevision === undefined)) {
      context.addIssue({
        code: "custom",
        path: ["deckVersionId"],
        message: "Deck version ID and revision must appear together",
      });
    }
    if (response.reason === "deck-not-found" && (response.requestedVersionId !== undefined || hasEvaluatedVersion)) {
      context.addIssue({
        code: "custom",
        path: ["reason"],
        message: "A missing active deck cannot carry version provenance",
      });
    }
    if (response.reason === "version-not-found" && (response.requestedVersionId === undefined || hasEvaluatedVersion)) {
      context.addIssue({
        code: "custom",
        path: ["requestedVersionId"],
        message: "A missing historical version must name only the requested version",
      });
    }
    if (!["deck-not-found", "version-not-found"].includes(response.reason) && !hasEvaluatedVersion) {
      context.addIssue({
        code: "custom",
        path: ["deckVersionId"],
        message: "An unavailable evaluation input must retain the selected deck version",
      });
    }
    if (
      ["profile-catalog-unavailable", "catalog-snapshot-mismatch", "missing-card-facts"].includes(response.reason) &&
      (response.profileId === undefined || response.catalogSnapshotId === undefined)
    ) {
      context.addIssue({
        code: "custom",
        path: ["profileId"],
        message: "Catalog unavailability must retain profile and snapshot provenance",
      });
    }
    if (response.reason === "missing-card-facts" && response.unavailableOracleIds === undefined) {
      context.addIssue({
        code: "custom",
        path: ["unavailableOracleIds"],
        message: "Missing card facts must identify the unavailable Oracle identities",
      });
    }
  });

export const commanderDeckLegalityResponseSchema = z.discriminatedUnion("state", [
  evaluatedCommanderDeckLegalityResponseSchema,
  unavailableCommanderDeckLegalityResponseSchema,
  z
    .object({
      state: z.literal("unsupported-format"),
      format: z.literal("no-format"),
      deckId: deckIdSchema,
      deckVersionId: deckVersionIdSchema,
      deckRevision: z.number().int().positive(),
    })
    .strict(),
]);

// ---- passive Commander deck construction validation ----

export const commanderDeckValidationQuerySchema = z.object({ versionId: deckVersionIdSchema.optional() }).strict();

export const commanderDeckValidationResponseSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("evaluated"),
      deckId: deckIdSchema,
      deckVersionId: deckVersionIdSchema,
      deckRevision: z.number().int().positive(),
      catalogSnapshotId: snapshotIdSchema.optional(),
      factsSnapshotId: snapshotIdSchema.optional(),
      commanderPartnerHint: commanderPartnerHintSchema.optional(),
      result: commanderDeckValidationResultSchema,
      validatedAt: timestampSchema.optional(),
      identityStale: z.literal(true).optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: z.enum(["deck-not-found", "version-not-found"]),
      deckId: deckIdSchema,
      requestedVersionId: deckVersionIdSchema.optional(),
      detail: z.string().trim().min(1).max(500),
    })
    .strict(),
]);

export const storedDeckValidationResponseSchema = z.union([
  commanderDeckValidationResponseSchema,
  z.strictObject({ state: z.literal("not-validated") }),
]);

// ---- all saved decks' validation snapshot (post-update change notice) ----

// One status per card; a card can carry several. The snapshot repeats only
// facts the existing passive validation or the active banned list already name.
export const deckValidationSnapshotCardStatusSchema = z.enum([
  "banned",
  "off-color",
  "duplicate-name",
  "card-facts-missing",
]);

export const deckValidationSnapshotCardSchema = z
  .object({
    oracleId: oracleIdSchema,
    name: nonEmptyTextSchema.max(500),
    status: deckValidationSnapshotCardStatusSchema,
  })
  .strict();

export const deckValidationSnapshotEntrySchema = z
  .object({
    deckId: deckIdSchema,
    deckVersionId: deckVersionIdSchema,
    deckRevision: z.number().int().positive(),
    title: nonEmptyTextSchema.max(DECK_TITLE_MAX_LENGTH),
    check: z.discriminatedUnion("state", [
      z
        .object({
          state: z.literal("checked"),
          validation: commanderDeckValidationResultSchema,
          cards: z.array(deckValidationSnapshotCardSchema),
        })
        .strict(),
      z.object({ state: z.literal("unknown"), detail: nonEmptyTextSchema.max(500) }).strict(),
    ]),
  })
  .strict();

export const deckValidationSnapshotResponseSchema = z
  .object({ decks: z.array(deckValidationSnapshotEntrySchema) })
  .strict();

// ---- reviewed deck-file import wire contract ----

export const deckFileFormatSchema = z.enum(["manabox-deck-text-v1", "deck-csv-v1"]);

export const deckFileCandidateSchema = z
  .object({
    oracleId: oracleIdSchema,
    canonicalName: nonEmptyTextSchema.max(500),
    matchedName: nonEmptyTextSchema.max(500),
    matchKind: z.enum(["primary", "face", "printed"]),
    sourceSnapshotId: snapshotIdSchema,
    printingId: printingIdSchema.optional(),
    setCode: z.string().min(1).max(100).optional(),
    collectorNumber: z.string().min(1).max(100).optional(),
    language: z.string().min(2).max(3).optional(),
  })
  .strict();

export const deckFileResolutionSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("matched"),
      oracleId: z.discriminatedUnion("state", [
        z.object({ state: z.literal("known"), value: oracleIdSchema }).strict(),
        z.object({ state: z.literal("unknown"), reason: z.string().min(1).max(500) }).strict(),
      ]),
      canonicalName: nonEmptyTextSchema.max(500),
      adaptedFrom: nonEmptyTextSchema.max(500).optional(),
      printingId: printingIdSchema.optional(),
      finish: finishSchema.optional(),
      imagePrintingId: printingIdSchema.optional(),
    })
    .strict(),
  z
    .object({
      state: z.literal("ambiguous"),
      reason: z.string().min(1).max(500),
      candidates: z.array(deckFileCandidateSchema).min(1),
    })
    .strict(),
  z.object({ state: z.literal("unresolved"), reason: z.string().min(1).max(500) }).strict(),
  z
    .object({ state: z.literal("invalid"), reason: z.string().min(1).max(500), detail: z.string().min(1).max(500) })
    .strict(),
]);

export const deckFileRowSchema = z
  .object({
    lineNumber: z.number().int().positive(),
    raw: z.string().max(20_000),
    state: z.enum(["matched", "ambiguous", "unresolved", "invalid"]),
    digitalPrintingReplaced: z.boolean().optional(),
    value: z
      .object({
        board: z.enum(["commander", "mainboard", "sideboard", "companion", "considering", "maybeboard"]),
        quantity: z.number().int().positive(),
        name: nonEmptyTextSchema.max(500),
        setCode: z.string().min(1).max(100).optional(),
        collectorNumber: z.string().min(1).max(100).optional(),
        scryfallId: oracleIdSchema.optional(),
        finish: finishSchema.optional(),
      })
      .strict()
      .optional(),
    resolution: deckFileResolutionSchema.optional(),
  })
  .strict();

export const deckFilePreviewSchema = z
  .object({
    format: deckFileFormatSchema,
    sourceContentSha256: sha256Schema,
    sourceBytes: z.number().int().nonnegative(),
    state: z.enum(["ready", "needs-review", "invalid"]),
    rows: z.array(deckFileRowSchema),
    notes: z.array(z.string()).optional(),
    summary: z
      .object({
        sourceRows: z.number().int().nonnegative(),
        parsedQuantity: z.number().int().nonnegative(),
        matchedRows: z.number().int().nonnegative(),
        matchedQuantity: z.number().int().nonnegative(),
        ambiguousRows: z.number().int().nonnegative(),
        unresolvedRows: z.number().int().nonnegative(),
        invalidRows: z.number().int().nonnegative(),
        reviewQuantity: z.number().int().nonnegative(),
      })
      .strict(),
  })
  .strict();

export const deckFilePreviewResponseSchema = z
  .object({
    ...deckFilePreviewSchema.shape,
    expectedCatalogSnapshotId: snapshotIdSchema,
    expectedCatalogReview: catalogReviewBindingSchema.optional(),
  })
  .strict();

// Structural source failures cannot be repaired line by line; every other
// invalid row is a per-line failure that the import reports and skips.
const deckFileBlockingInvalidReasons = new Set([
  "source-too-large",
  "too-many-rows",
  "malformed-file",
  "missing-data",
  "duplicate-header",
  "unsupported-header",
  "missing-header",
]);

export function isDeckFileBlockingInvalidReason(reason: string): boolean {
  return deckFileBlockingInvalidReasons.has(reason);
}

export const deckFileReviewChoiceSchema = z.discriminatedUnion("state", [
  z.object({ lineNumber: z.number().int().positive(), state: z.literal("known"), oracleId: oracleIdSchema }).strict(),
  z
    .object({ lineNumber: z.number().int().positive(), state: z.literal("printing"), printingId: printingIdSchema })
    .strict(),
  z.object({ lineNumber: z.number().int().positive(), state: z.literal("unresolved") }).strict(),
]);

// ---- health and maintenance statuses ----

export const catalogSummarySchema = z
  .object({
    snapshotId: snapshotIdSchema,
    provider: nonEmptyTextSchema.max(100),
    feed: nonEmptyTextSchema.max(100),
    providerUpdatedAt: timestampSchema.nullable(),
    retrievedAt: timestampSchema,
    contentSha256: sha256Schema,
    distinctCardNames: z.number().int().nonnegative().optional(),
  })
  .strict();

const catalogAvailabilitySchema = z.enum(["healthy", "pending-smoke", "blocked", "unavailable"]);

export const apiHealthSchema = z
  .object({
    service: z.literal("mtg-tool"),
    status: z.literal("ok"),
    writeToken: z.string().min(1),
    catalog: catalogSummarySchema.nullable(),
    catalogAvailability: catalogAvailabilitySchema.optional(),
  })
  .strict();

// Presentation-only build state for the running app. No revisions, paths or
// environment values cross this boundary; "current" is the quiet state.
export const buildStatusSchema = z
  .object({
    state: z.enum(["current", "build-and-restart-pending", "restart-pending"]),
  })
  .strict();
export type BuildStatusResponse = z.infer<typeof buildStatusSchema>;

const operationStateSchema = z.enum(["idle", "running", "succeeded", "failed", "cancelled"]);
export type OperationState = z.infer<typeof operationStateSchema>;

// ---- catalog refresh progress ----
//
// Provider-neutral, process-local operational feedback for one catalog refresh.
// It reports a named phase plus a counter only when the pipeline actually
// measured one: download bytes against the discovered compressed size, bytes
// read while staging, or records processed while rebuilding. Phases without an
// authoritative total carry no counter and are presented as indeterminate. A
// phase may also name its step out of the fixed update steps. There is
// deliberately no overall percentage, phase weight, or completion estimate —
// none of those can be derived honestly from these measurements.
export const catalogRefreshPhaseSchema = z.enum([
  "discovering",
  "downloading",
  "archiving",
  "staging",
  "rebuilding",
  "packing",
  "inspecting",
  "linking",
  "validating",
  "activating",
]);
export type CatalogRefreshPhase = z.infer<typeof catalogRefreshPhaseSchema>;

export const catalogRefreshProgressUnitSchema = z.enum(["bytes", "records"]);
export type CatalogRefreshProgressUnit = z.infer<typeof catalogRefreshProgressUnitSchema>;

// Bounded so a malformed or hostile value cannot reach the UI as real progress.
const progressCountSchema = z.number().int().min(0).max(1_000_000_000_000);

export const catalogRefreshCounterSchema = z
  .object({
    completed: progressCountSchema,
    // Present only when the producer has a real, authoritative total.
    total: progressCountSchema.optional(),
    unit: catalogRefreshProgressUnitSchema,
  })
  .strict()
  .refine((counter) => counter.total === undefined || counter.total >= counter.completed, {
    message: "Progress total cannot be smaller than the completed count.",
  });
export type CatalogRefreshCounter = z.infer<typeof catalogRefreshCounterSchema>;

const progressStepSchema = z
  .object({
    current: z.number().int().min(1).max(20),
    total: z.number().int().min(1).max(20),
  })
  .strict()
  .refine((step) => step.current <= step.total, {
    message: "Progress step cannot be ahead of its total.",
  });

export const catalogRefreshProgressSchema = z
  .object({
    phase: catalogRefreshPhaseSchema,
    phaseStartedAt: timestampSchema,
    lastProgressAt: timestampSchema,
    counter: catalogRefreshCounterSchema.optional(),
    step: progressStepSchema.optional(),
  })
  .strict();
export type CatalogRefreshProgress = z.infer<typeof catalogRefreshProgressSchema>;

// A metadata-only update check: one source request compared with the active
// snapshot's pins. `unknown` covers offline, a source error and no usable pins.
export const catalogUpdateCheckResultSchema = z.enum(["current", "update-available", "unknown"]);
export type CatalogUpdateCheckResult = z.infer<typeof catalogUpdateCheckResultSchema>;

export const catalogUpdateCheckSchema = z
  .object({
    result: catalogUpdateCheckResultSchema,
    checkedAt: timestampSchema,
    message: z.string().trim().min(1).max(300),
  })
  .strict();
export type CatalogUpdateCheck = z.infer<typeof catalogUpdateCheckSchema>;

export const catalogStatusResponseSchema = z
  .object({
    active: catalogSummarySchema.nullable(),
    availability: catalogAvailabilitySchema.optional(),
    /** The last persisted check, or null when one has never run. */
    check: catalogUpdateCheckSchema.nullable().optional(),
    refresh: z
      .object({
        state: operationStateSchema,
        /** Present only when the job is the card data that came with the installer (#2286). */
        origin: z.literal("included").optional(),
        startedAt: timestampSchema.optional(),
        completedAt: timestampSchema.optional(),
        snapshotId: snapshotIdSchema.optional(),
        reusedActiveSnapshot: z.boolean().optional(),
        error: z.string().optional(),
        progress: catalogRefreshProgressSchema.optional(),
        deckData: z
          .union([
            z.strictObject({ state: z.enum(["running", "failed"]) }),
            z.strictObject({
              state: z.literal("done"),
              sources: z.array(
                z.strictObject({
                  source: z.enum(["cards", "tags", "refs", "forge-lists", "boosters", "rulings"]),
                  status: z.enum(["updated", "kept", "missing", "not-installed"]),
                }),
              ),
            }),
          ])
          .optional(),
      })
      .strict(),
  })
  .strict();

export const commanderFactsStatusResponseSchema = z.strictObject({
  supported: z.boolean(),
  active: z
    .strictObject({
      snapshotId: snapshotIdSchema,
      provider: z.string().min(1),
      feed: z.string().min(1),
      providerUpdatedAt: timestampSchema,
      retrievedAt: timestampSchema,
      contentSha256: sha256Schema,
      sourceSchema: z.string().min(1),
      schemaVersion: z.literal(1),
      factCount: z.number().int().positive(),
    })
    .nullable(),
  refresh: catalogStatusResponseSchema.shape.refresh,
});
export type CommanderFactsStatusResponse = z.infer<typeof commanderFactsStatusResponseSchema>;

const capacityByteText = /^(?:0|[1-9]\d{0,39})$/u;
export const backupCapacitySchema = z
  .strictObject({
    availableBytes: z.string().regex(capacityByteText),
    requiredAdditionalBytes: z.string().regex(capacityByteText),
    sourceBytes: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    estimate: z.literal("8x-input-plus-256MiB-not-a-reservation"),
    sufficient: z.boolean(),
  })
  .refine((value) => {
    if (
      !capacityByteText.test(value.availableBytes) ||
      !capacityByteText.test(value.requiredAdditionalBytes) ||
      !Number.isSafeInteger(value.sourceBytes) ||
      value.sourceBytes < 0
    )
      return false;
    const required = BigInt(value.sourceBytes) * 8n + 256n * 1024n * 1024n;
    return (
      BigInt(value.requiredAdditionalBytes) === required &&
      value.sufficient === BigInt(value.availableBytes) >= required
    );
  }, "Inconsistent backup capacity estimate");
export type BackupCapacity = z.infer<typeof backupCapacitySchema>;

export const backupDestinationReviewResponseSchema = z.strictObject({
  reviewId: z.string().uuid(),
  directory: z.string().min(1).max(4096),
  capacity: backupCapacitySchema,
  expiresAt: timestampSchema,
});
export type BackupDestinationReviewResponse = z.infer<typeof backupDestinationReviewResponseSchema>;

const managedBackupPathSchema = z.string().min(1).max(4096);
const managedBackupReasonSchema = z.string().trim().min(1).max(500);

// Whether the enrolled backup folder and the live store sit on one volume.
// `unknown` is a distinct outcome, never a stand-in for a safe second copy.
export const managedBackupLocationSchema = z.enum(["same-volume", "different-volume", "unknown"]);
export type ManagedBackupLocation = z.infer<typeof managedBackupLocationSchema>;

// Read-only volume comparison for a folder the user is about to choose, before
// any enrollment exists. `unknown` is a result, never a silent all-clear.
export const backupDestinationLocationResponseSchema = z.strictObject({
  backupLocation: managedBackupLocationSchema,
});

// Outcome of replacing the prior managed backup. A legacy move may carry a SAFE receipt.
export const managedBackupRetirementSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("none") }),
  z.strictObject({ status: z.literal("deleted") }),
  z.strictObject({ status: z.literal("absent") }),
  z.strictObject({
    status: z.literal("retired"),
    safeToDelete: z.literal(true),
    quarantinePath: managedBackupPathSchema,
    receiptPath: managedBackupPathSchema,
  }),
  z.strictObject({
    status: z.literal("pending"),
    safeToDelete: z.literal(false),
    reason: managedBackupReasonSchema,
    sourcePath: managedBackupPathSchema,
  }),
]);
export type ManagedBackupRetirement = z.infer<typeof managedBackupRetirementSchema>;

export const managedBackupEnrollmentStatusSchema = z.discriminatedUnion("supported", [
  z.strictObject({
    supported: z.literal(false),
    reason: managedBackupReasonSchema,
  }),
  z.strictObject({
    supported: z.literal(true),
    enrolled: z.boolean(),
    destinationDirectory: managedBackupPathSchema.optional(),
    quarantineRoot: managedBackupPathSchema.optional(),
    // Absent when no folder is known or the volume could not be read; callers
    // must render that absence as unknown rather than as a separate volume.
    backupLocation: managedBackupLocationSchema.optional(),
    /** Phase 1: the configured folder retires its predecessor without enrollment. */
    automaticRetirement: z.boolean().optional(),
    enrolledAt: timestampSchema.optional(),
    /** Current verified backup in this folder; absent means unknown or none. */
    lastVerifiedAt: timestampSchema.optional(),
    reason: managedBackupReasonSchema.optional(),
  }),
]);
export type ManagedBackupEnrollmentStatus = z.infer<typeof managedBackupEnrollmentStatusSchema>;

export const managedBackupEnrollRequestSchema = z.strictObject({ confirm: z.literal(true) });
export const managedBackupUnenrollRequestSchema = z.strictObject({ confirm: z.literal(true) });

export const backupStatusResponseSchema = z
  .object({
    destinationReviewSupported: z.boolean().optional(),
    /** The saved backup folder, whatever folder the last job used. */
    configuredDirectory: z.string().min(1).max(4096).optional(),
    backup: z
      .object({
        state: operationStateSchema,
        // Only meaningful while state is "running": copy first, then verify.
        phase: z.enum(["copying", "verifying"]).optional(),
        startedAt: timestampSchema.optional(),
        completedAt: timestampSchema.optional(),
        fileName: z.string().optional(),
        destinationDirectory: z.string().min(1).max(4096).optional(),
        databaseSha256: sha256Schema.optional(),
        schemaVersion: z.number().int().nonnegative().optional(),
        bundleFormat: nonEmptyTextSchema.max(100).optional(),
        bundleId: sha256Schema.optional(),
        managed: z.boolean().optional(),
        managedReplacement: managedBackupRetirementSchema.optional(),
        capacity: backupCapacitySchema.optional(),
        error: z.string().optional(),
      })
      .strict(),
  })
  .strict();

export const mediaStatusResponseSchema = z
  .object({
    cache: z.object({ configured: z.boolean() }).strict(),
    hydrate: z
      .object({
        state: operationStateSchema,
        startedAt: timestampSchema.optional(),
        completedAt: timestampSchema.optional(),
        error: z.string().optional(),
        summary: z.unknown().optional(),
        failures: z.unknown().optional(),
      })
      .strict(),
  })
  .strict();

// ---- collection head status ----
//
// A deliberately minimal read for app-wide surfaces that only need to know
// whether an active collection exists. It carries the source namespace and the
// active snapshot identity and nothing else: no lots, no quantities, no counts,
// no filesystem paths, and no database-driver types. A null snapshot means "no
// active collection", which callers must render as unavailable rather than
// guessing an empty-but-valid export.
export const collectionHeadStatusSchema = z
  .object({
    sourceNamespace: nonEmptyTextSchema.max(100),
    activeSnapshotId: snapshotIdSchema.nullable(),
  })
  .strict();

// Who holds the copies: a binder, or a registered deck, which owns its cards. A legacy source with no
// named binder has a null id and name.
export const collectionPrintingHolderSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("binder"),
      collectionId: namedCollectionIdSchema.nullable(),
      displayName: nonEmptyTextSchema.nullable(),
      quantity: z.number().int().positive(),
    })
    .strict(),
  z
    .object({
      kind: z.literal("deck"),
      deckId: z.string().uuid(),
      displayName: nonEmptyTextSchema,
      quantity: z.number().int().positive(),
    })
    .strict(),
]);
export type CollectionPrintingHolder = z.infer<typeof collectionPrintingHolderSchema>;

// Owned copies of one card's printings by exact printing and finish: the total, and who holds them.
export const collectionPrintingCountsSchema = z
  .object({
    counts: z.array(
      z
        .object({
          printingId: printingIdSchema,
          finish: finishSchema,
          quantity: z.number().int().positive(),
          holders: z.array(collectionPrintingHolderSchema).min(1),
        })
        .strict(),
    ),
  })
  .strict();

// ---- cards search and art-option variants ----

export const cardSearchMatchSchema = z
  .object({
    oracleId: oracleIdSchema,
    canonicalName: nonEmptyTextSchema.max(500),
    matchedName: nonEmptyTextSchema.max(500),
    matchKind: z.enum(["primary", "face", "printed"]),
    cardKind: z.string().min(1).max(40).optional(),
    faceIndex: z.number().int().min(-1).max(20).optional(),
    printingId: printingIdSchema.optional(),
    sourceSnapshotId: snapshotIdSchema,
    defaultFinish: finishSchema.optional(),
    flavorPrinting: z
      .object({
        setCode: z.string().min(1).max(100),
        collectorNumber: z.string().min(1).max(100),
        faceIndex: z.number().int().min(-1).max(20).optional(),
        smallImage: z.boolean().optional(),
      })
      .strict()
      .optional(),
    // The printing, finish and sourced art an Add-card action uses: newest plain
    // English paper printing. Absent when the catalog knows none, which falls
    // back to the deck's unlocked (app default) printing.
    addPrinting: z
      .object({
        printingId: printingIdSchema,
        finish: finishSchema,
        faceIndex: z.number().int().min(-1).max(20),
        imageSize: z.enum(["small", "normal"]),
        smallImage: z.boolean(),
      })
      .strict()
      .optional(),
    preview: z
      .object({
        printingId: printingIdSchema,
        faceIndex: z.number().int().min(-1).max(20),
        setCode: z.string().min(1).max(100),
        rarity: z.enum(["common", "uncommon", "rare", "mythic", "special", "bonus"]).optional(),
        // The preview is picked when either size is known; the picker requests
        // small only for a face that actually has one.
        smallImage: z.boolean().optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const cardSearchResponseSchema = z
  .object({ query: nonEmptyTextSchema.max(200), matches: z.array(cardSearchMatchSchema) })
  .strict();

export const cardRandomResponseSchema = z.object({ match: cardSearchMatchSchema }).strict();
export type CardRandomResponse = z.infer<typeof cardRandomResponseSchema>;

export const deckConstructionMatchSchema = cardSearchMatchSchema
  .extend({
    /** Copies in the chosen pool; null when the pool is "none" or the count is not known. */
    ownedInPool: z.number().int().nonnegative().nullable(),
    price: z.discriminatedUnion("state", [
      z.object({ state: z.literal("known"), amount: z.string().min(1).max(40), currency: z.literal("USD") }).strict(),
      z.object({ state: z.literal("unknown") }).strict(),
    ]),
    budgetStatus: z.enum(["within", "over", "unknown", "none"]),
    matchedBecause: z.array(nonEmptyTextSchema.max(1_000)).max(10),
  })
  .strict();

export const deckConstructionSearchResponseSchema = z
  .object({ query: nonEmptyTextSchema.max(200), matches: z.array(deckConstructionMatchSchema).max(20) })
  .strict();

export const printingArtVariantSchema = z.object({
  printingId: printingIdSchema,
  canonicalName: nonEmptyTextSchema.max(500),
  setCode: z.string().min(1).max(100),
  collectorNumber: z.string().min(1).max(100),
  language: z.string().min(2).max(3),
  // The printing browser sends full image records; Decks validates only the
  // face and normal URI it consumes, stripping the extra sourced fields.
  images: z
    .array(
      z.object({
        faceIndex: z.number().int().min(-1).max(20),
        normalUri: z.discriminatedUnion("state", [
          z.object({ state: z.literal("known"), value: z.string().min(1).max(2_000) }).strict(),
          z.object({ state: z.literal("unknown"), reason: z.string().min(1).max(500) }).strict(),
        ]),
      }),
    )
    .min(1),
});

export const printingArtVariantsResponseSchema = z
  // /api/cards/printings returns a richer browser envelope (state/card,
  // coverage, printing facts, image status/source, and small URIs). This
  // schema is a projection: Zod strips those irrelevant fields while still
  // validating the exact identity and normal image URI the deck art picker uses.
  .object({ variants: z.array(printingArtVariantSchema) });

// The deck editor consumes only the catalog facts needed to assign a resolved
// deck requirement to one exact paper printing/finish variant.
export const deckPrintingOptionSchema = z
  .object({
    printingId: printingIdSchema,
    releasedAt: knowledgeSchema(dateSchema).optional(),
    canonicalName: nonEmptyTextSchema.max(500),
    flavorName: nonEmptyTextSchema.max(500).nullable().optional(),
    setCode: z.string().min(1).max(100),
    setName: z.string().optional(),
    collectorNumber: z.string().min(1).max(100),
    language: z.string().min(2).max(3),
    /** The same set and number in each language; absent when there is only one. */
    languages: z.array(z.object({ language: z.string().min(2).max(3), printingId: printingIdSchema })).optional(),
    flavorTexts: z.array(z.object({ faceIndex: z.number().int().min(0).max(20), text: z.string() })).optional(),
    finish: finishSchema.nullable(),
    eligible: z.boolean(),
    ...cardVersionFactsSchema.partial().shape,
    images: z
      .array(
        z
          .object({
            faceIndex: z.number().int().min(-1).max(20),
            status: imageStatusSchema.optional(),
            normalUri: z.discriminatedUnion("state", [
              z.object({ state: z.literal("known"), value: z.string().min(1).max(2_000) }).strict(),
              z.object({ state: z.literal("unknown"), reason: z.string().min(1).max(500) }).strict(),
            ]),
            smallUri: z
              .discriminatedUnion("state", [
                z.object({ state: z.literal("known"), value: z.string().min(1).max(2_000) }).strict(),
                z.object({ state: z.literal("unknown"), reason: z.string().min(1).max(500) }).strict(),
              ])
              .optional(),
          })
          .passthrough(),
      )
      .optional(),
  })
  .passthrough();

/** One card face's printed characteristics. Null means the source value is unknown; "" is a known empty mana cost. */
export const cardFaceFactsSchema = z
  .object({
    faceIndex: z.number().int().min(0).max(20),
    name: z.string().max(500).nullable(),
    manaCost: z.string().max(500).nullable(),
    typeLine: z.string().max(500).nullable(),
    power: z.string().max(100).nullable(),
    toughness: z.string().max(100).nullable(),
    loyalty: z.string().max(100).nullable(),
    defense: z.string().max(100).nullable(),
    oracleText: z.string().max(20_000).nullable(),
  })
  .strict();
export type CardFaceFacts = z.infer<typeof cardFaceFactsSchema>;

export const deckPrintingOptionsResponseSchema = z
  .object({
    state: z.literal("resolved"),
    /** The API always sends this; optional so readers that only need variants accept older bodies. */
    faces: z.array(cardFaceFactsSchema).optional(),
    /** Whether the active rules profile's banned list names the card; absent while that list is unknown. */
    commanderBanned: z.boolean().optional(),
    /** Paper printings by set and number, whatever the language: the count a Cards tile shows. */
    printingCount: z.number().int().nonnegative().optional(),
    ...cardVersionFactsSchema.partial().shape,
    variants: z.array(deckPrintingOptionSchema),
  })
  .passthrough();

export const deckPrintingPickerQuerySchema = z
  .object({
    oracleId: oracleIdSchema,
    currentPrintingId: printingIdSchema.optional(),
    currentFinish: finishSchema.optional(),
    /** Adds the printings that have no English version. */
    otherLanguages: z.literal("1").optional(),
  })
  .strict()
  .refine(
    ({ currentPrintingId, currentFinish }) => (currentPrintingId === undefined) === (currentFinish === undefined),
  );

// A token has no Oracle identity, so its printing choices are found by name and
// type line. `imageUrl` is the guarded small loopback image; `faceIndex` is kept
// so a chosen option can store the exact image in the deck token.
export const tokenPrintingOptionSchema = z
  .object({
    printingId: printingIdSchema,
    name: nonEmptyTextSchema.max(500),
    typeLine: nonEmptyTextSchema.max(500).optional(),
    setCode: z.string().min(1).max(100),
    setName: z.string().min(1).max(500).optional(),
    collectorNumber: z.string().min(1).max(100),
    lang: z.string().min(1).max(20),
    faceIndex: z.number().int().min(-1).max(20).optional(),
    imageUrl: z.string().min(1).max(2_000).optional(),
  })
  .strict();

export const tokenPrintingOptionsResponseSchema = z
  .object({ options: z.array(tokenPrintingOptionSchema).max(500) })
  .strict();

const deckCatalogFactValueSchema = z.union([
  z.number().finite().nonnegative(),
  z.string().max(500),
  z.array(z.enum(["W", "U", "B", "R", "G"])).max(5),
]);
const deckCatalogFactSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), value: deckCatalogFactValueSchema }).strict(),
  z
    .object({
      state: z.literal("unknown"),
      reason: z.enum(["not-provided", "not-in-source", "not-applicable", "unresolved"]),
    })
    .strict(),
]);
const deckEntryArtSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("known"),
      printingId: printingIdSchema,
      faceIndex: z.number().int().min(-1).max(20),
      setCode: z.string().min(1).max(100),
      collectorNumber: z.string().min(1).max(100),
      rarity: deckCatalogFactSchema,
      previewKind: z.enum(["assigned", "illustrative"]),
      // True only when this exact face has a cached small scan; the deck views
      // otherwise request the normal scan.
      smallImage: z.boolean(),
    })
    .strict(),
  z
    .object({
      state: z.literal("unknown"),
      reason: z.enum(["not-provided", "not-in-source", "not-applicable", "unresolved"]),
    })
    .strict(),
]);
const deckUnpricedEntrySchema = z
  .object({
    entryId: deckEntryIdSchema,
    name: nonEmptyTextSchema.max(500),
    quantity: z.number().int().min(1).max(10_000),
    /** The locked printing's set code and collector number when the entry has one. */
    setCode: z.string().min(1).max(100).optional(),
    collectorNumber: z.string().min(1).max(100).optional(),
  })
  .strict();
const deckEntryPriceSchema = z
  .object({
    entryId: deckEntryIdSchema,
    /** USD per copy; null when this playable entry has no current price. */
    amount: decimalStringSchema.nullable(),
  })
  .strict();
const deckPriceSummarySchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("complete"),
      amount: decimalStringSchema,
      currency: currencyCodeSchema,
      pricedQuantity: z.number().int().nonnegative(),
      totalQuantity: z.number().int().nonnegative(),
    })
    .strict(),
  z
    .object({
      state: z.literal("partial"),
      amount: decimalStringSchema,
      currency: currencyCodeSchema,
      pricedQuantity: z.number().int().nonnegative(),
      totalQuantity: z.number().int().positive(),
      /** The playable entries without a current price; their quantities sum to totalQuantity - pricedQuantity. */
      unpriced: z.array(deckUnpricedEntrySchema),
    })
    .strict(),
  z
    .object({
      state: z.literal("unavailable"),
      currency: currencyCodeSchema,
      pricedQuantity: z.literal(0),
      totalQuantity: z.number().int().nonnegative(),
    })
    .strict(),
]);
const deckCommanderEligibilitySchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("known"), value: z.boolean() }).strict(),
  z
    .object({
      state: z.literal("unknown"),
      reason: z.enum(["not-provided", "not-in-source", "not-applicable", "unresolved"]),
    })
    .strict(),
]);
export const deckRoleSchema = z.enum([
  "wipe",
  "counter",
  "removal",
  "ramp",
  "tutor",
  "draw",
  "protection",
  "recursion",
  "graveyard-hate",
]);
export const deckEntryCatalogFactSchema = z
  .object({
    entryId: z.string().uuid(),
    /** Printed flavor name for this entry's exact printing; absent keeps `name`. */
    displayName: nonEmptyTextSchema.max(500).optional(),
    role: deckRoleSchema.optional(),
    manaValue: deckCatalogFactSchema,
    type: deckCatalogFactSchema,
    colors: deckCatalogFactSchema,
    rarity: deckCatalogFactSchema,
    set: deckCatalogFactSchema,
    manaCost: deckCatalogFactSchema,
    art: deckEntryArtSchema,
    /** Absent when an older response or a test double carries no source-backed rule facts. */
    commanderEligibility: deckCommanderEligibilitySchema.optional(),
  })
  .strict();
export const deckEntryCatalogFactsResponseSchema = z
  .object({
    versionId: deckVersionIdSchema,
    priceSummary: deckPriceSummarySchema,
    /** USD per-copy prices for every playable entry, from the same read as priceSummary; absent on older responses. */
    entryPrices: z.array(deckEntryPriceSchema).optional(),
    facts: z.array(deckEntryCatalogFactSchema),
  })
  .strict();
export type DeckEntryCatalogFactsResponse = z.infer<typeof deckEntryCatalogFactsResponseSchema>;

// Build mode keeps its edits as a draft, so an entry that is not saved yet has no
// version facts to read. This read-only POST resolves facts for those draft entries
// against the open version's catalog binding without writing anything.
export const deckDraftFactsRequestSchema = z.object({ entries: z.array(deckEntrySchema).min(1).max(500) }).strict();
export const deckDraftFactsResponseSchema = z
  .object({ versionId: deckVersionIdSchema, facts: z.array(deckEntryCatalogFactSchema) })
  .strict();
export type DeckDraftFactsResponse = z.infer<typeof deckDraftFactsResponseSchema>;

// Deck presentation offers only exact printings already locked in the deck
// version; this one batched read replaces one /api/cards/printings request per
// distinct deck printing.
export const deckArtOptionSchema = z
  .object({
    printingId: printingIdSchema,
    faceIndex: z.number().int().min(-1).max(20),
    canonicalName: nonEmptyTextSchema.max(500),
    setCode: z.string().min(1).max(100),
    collectorNumber: z.string().min(1).max(100),
    language: z.string().min(2).max(3),
    // The route always has a known normal scan; small is optional and the grid
    // must not request a size the face does not have.
    smallImage: z.boolean(),
  })
  .strict();
export const deckArtOptionsResponseSchema = z.object({ options: z.array(deckArtOptionSchema) }).strict();
export type DeckArtOption = z.infer<typeof deckArtOptionSchema>;
export type DeckArtOptionsResponse = z.infer<typeof deckArtOptionsResponseSchema>;

// Runtime-validating projection for the exact printing/face text facts carried
// by /api/cards/printings. The web validates this before rendering so malformed
// or unsupported text facts are rejected instead of cast into invented text.
export const printingTextFacesSchema = z.array(printingTextFaceSchema).min(1);

// This is deliberately a projection rather than a duplicate of the complete
// printing-browser response. It validates every text fact at the API/UI
// boundary while allowing the independently versioned browser envelope to
// retain its other factual fields.
export const printingBrowserTextFactsResponseSchema = z
  .object({
    state: z.literal("resolved"),
    card: z
      .object({ faces: z.array(cardFaceFactsSchema).optional() })
      .passthrough()
      .optional(),
    variants: z.array(z.object({ textFaces: printingTextFacesSchema }).passthrough()),
  })
  .passthrough();

export type DeckCommanderColorState = z.infer<typeof deckCommanderColorStateSchema>;
export type DeckSummary = z.infer<typeof deckSummarySchema>;
export type DeckPresentationSaveRequest = z.infer<typeof deckPresentationSaveRequestSchema>;
export type DeckPresentationResponse = z.infer<typeof deckPresentationResponseSchema>;
export type DeckVersionSummary = z.infer<typeof deckVersionSummarySchema>;
export type DeckListResponse = z.infer<typeof deckListResponseSchema>;
export type DeckDocumentResponse = z.infer<typeof deckDocumentResponseSchema>;
export type DeckVersionsResponse = z.infer<typeof deckVersionsResponseSchema>;
export type CommanderDeckLegalityQuery = z.infer<typeof commanderDeckLegalityQuerySchema>;
export type CommanderDeckLegalityUnavailableReason = z.infer<typeof commanderDeckLegalityUnavailableReasonSchema>;
export type CommanderDeckLegalityResponse = z.infer<typeof commanderDeckLegalityResponseSchema>;
export type CommanderDeckValidationQuery = z.infer<typeof commanderDeckValidationQuerySchema>;
export type CommanderDeckValidationResponse = z.infer<typeof commanderDeckValidationResponseSchema>;
export type DeckValidationSnapshotCardStatus = z.infer<typeof deckValidationSnapshotCardStatusSchema>;
export type DeckValidationSnapshotCard = z.infer<typeof deckValidationSnapshotCardSchema>;
export type DeckValidationSnapshotEntry = z.infer<typeof deckValidationSnapshotEntrySchema>;
export type DeckValidationSnapshotResponse = z.infer<typeof deckValidationSnapshotResponseSchema>;
export type DeckFileFormat = z.infer<typeof deckFileFormatSchema>;
export type DeckFileCandidate = z.infer<typeof deckFileCandidateSchema>;
export type DeckFileResolution = z.infer<typeof deckFileResolutionSchema>;
export type DeckFileRow = z.infer<typeof deckFileRowSchema>;
export type DeckFilePreview = z.infer<typeof deckFilePreviewSchema>;
export type DeckFilePreviewResponse = z.infer<typeof deckFilePreviewResponseSchema>;
export type DeckFileReviewChoice = z.infer<typeof deckFileReviewChoiceSchema>;
export type CatalogSummary = z.infer<typeof catalogSummarySchema>;
export type ApiHealth = z.infer<typeof apiHealthSchema>;
export type CatalogStatusResponse = z.infer<typeof catalogStatusResponseSchema>;
export type CatalogRefreshStatus = CatalogStatusResponse["refresh"];
export type BackupStatusResponse = z.infer<typeof backupStatusResponseSchema>;
export type MediaStatusResponse = z.infer<typeof mediaStatusResponseSchema>;
export type CollectionHeadStatus = z.infer<typeof collectionHeadStatusSchema>;
export type CardSearchMatch = z.infer<typeof cardSearchMatchSchema>;
export type CardSearchResponse = z.infer<typeof cardSearchResponseSchema>;
export type PrintingArtVariant = z.infer<typeof printingArtVariantSchema>;
export type PrintingArtVariantsResponse = z.infer<typeof printingArtVariantsResponseSchema>;
export type DeckPrintingOption = z.infer<typeof deckPrintingOptionSchema>;
export type DeckPrintingOptionsResponse = z.infer<typeof deckPrintingOptionsResponseSchema>;
export type TokenPrintingOption = z.infer<typeof tokenPrintingOptionSchema>;
export type TokenPrintingOptionsResponse = z.infer<typeof tokenPrintingOptionsResponseSchema>;

// Measured progress for the one-time catalog deep verification. Like refresh
// progress, a counter appears only for what the worker actually counted: file
// bytes while hashing, or records read while reconciling tables. The integrity
// check itself reports no count and is presented as unknown.
export const catalogVerificationProgressSchema = z.strictObject({
  phase: z.enum(["hashing", "checking"]),
  counter: catalogRefreshCounterSchema.optional(),
});
export type CatalogVerificationProgress = z.infer<typeof catalogVerificationProgressSchema>;

export const catalogVerificationStatusSchema = z.strictObject({
  state: z.enum(["verified", "running", "failed"]),
  completedAt: z.iso.datetime().nullable(),
  progress: catalogVerificationProgressSchema.optional(),
  error: z.string().trim().min(1).max(500).optional(),
});
export type CatalogVerificationStatus = z.infer<typeof catalogVerificationStatusSchema>;
/** Persisted "refresh card data in the background when the app starts"; on unless the user turns it off. */
export const catalogAutoRefreshSettingSchema = z.strictObject({
  supported: z.boolean(),
  enabled: z.boolean(),
});
export type CatalogAutoRefreshSetting = z.infer<typeof catalogAutoRefreshSettingSchema>;
export const automaticBackupSettingSchema = z.object({
  supported: z.boolean(),
  enabled: z.boolean(),
  reason: z.string().optional(),
});
export const automaticBackupStatusSchema = automaticBackupSettingSchema.extend({
  state: z.enum(["idle", "waiting", "started", "skipped", "failed"]),
});

export const cardRulingsResponseSchema = z.union([
  z.strictObject({ state: z.literal("not-downloaded") }),
  z.strictObject({
    state: z.literal("ready"),
    updatedAt: timestampSchema,
    rulings: z.array(
      z.strictObject({
        publishedAt: dateSchema,
        source: z.enum(["wotc", "scryfall"]),
        comment: z.string().min(1),
      }),
    ),
  }),
]);
export type CardRulingsResponse = z.infer<typeof cardRulingsResponseSchema>;

export const printingPriceHistoryResponseSchema = z.strictObject({
  currency: currencyCodeSchema,
  finish: finishSchema,
  points: z.array(
    z.strictObject({
      day: dateSchema,
      amount: decimalStringSchema.nullable(),
    }),
  ),
});
export type PrintingPriceHistoryResponse = z.infer<typeof printingPriceHistoryResponseSchema>;

export const collectionValueTrendResponseSchema = z.strictObject({
  currency: currencyCodeSchema,
  points: z.array(
    z.strictObject({
      day: dateSchema,
      knownValue: decimalStringSchema,
      pricedCopies: z.number().int().nonnegative(),
      unpricedCopies: z.number().int().nonnegative(),
    }),
  ),
});
export type CollectionValueTrendResponse = z.infer<typeof collectionValueTrendResponseSchema>;
