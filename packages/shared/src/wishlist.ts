import { z } from "zod";
import { binderAccentColorSchema, binderCoverImageSchema } from "./binder-presentation.js";
import type { DeckEntry } from "./decks.js";
import { currencyCodeSchema, decimalStringSchema, finishSchema } from "./money.js";
import { namedCollectionDisplayNameSchema, namedCollectionIdSchema } from "./named-collections.js";
import { oracleIdSchema, snapshotIdSchema, timestampSchema, uuidSchema } from "./values.js";
import { catalogReviewBindingSchema, deckEntryCatalogFactSchema } from "./wire.js";

// A wishlist holds the cards the user wants more copies of. One entry is one card in one printing (or any) and one
// finish (or any); nothing here is an inventory lot or a deck allocation.

export const wishlistItemsMaximum = 20_000;
export const wishlistQuantityMaximum = 10_000;

const wishlistNoteSchema = z.string().max(500);
const wantedQuantitySchema = z.number().int().min(1).max(wishlistQuantityMaximum);
const revisionSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);

export const wishlistItemSchema = z.strictObject({
  itemId: uuidSchema,
  oracleId: oracleIdSchema,
  name: z.string().trim().min(1).max(500),
  quantity: wantedQuantitySchema,
  /** Null means any printing. */
  printingId: uuidSchema.nullable(),
  /** Null means any finish. */
  finish: finishSchema.nullable(),
  note: wishlistNoteSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema,
});

const wishlistIdentity = {
  wishlistId: uuidSchema,
  name: namedCollectionDisplayNameSchema,
  accentColor: binderAccentColorSchema.nullable(),
  coverImage: binderCoverImageSchema.nullable(),
  revision: revisionSchema,
  createdAt: timestampSchema,
  updatedAt: timestampSchema.nullable(),
};

export const wishlistDocumentSchema = z.strictObject({
  ...wishlistIdentity,
  items: z.array(wishlistItemSchema).max(wishlistItemsMaximum),
});

export const wishlistSummarySchema = z.strictObject({
  ...wishlistIdentity,
  entries: z.number().int().min(0),
  copies: z.number().int().min(0),
  /** The sum of the known prices; null when none is known. Entries without a price are counted, never priced at 0. */
  value: z.strictObject({
    currency: currencyCodeSchema,
    amount: decimalStringSchema.nullable(),
    unknownPrices: z.number().int().min(0),
  }),
});

// On the verified split store a response carries the catalog review the next write must echo back.
const catalogReview = catalogReviewBindingSchema.optional();

export const wishlistListResponseSchema = z.strictObject({
  wishlists: z.array(
    wishlistSummarySchema.extend({
      /** The art of the first card that has a picture, for a list without a cover; never saved. */
      fallbackImage: binderCoverImageSchema.nullable(),
    }),
  ),
  catalogReview,
});

export const wishlistResponseSchema = wishlistSummarySchema.extend({
  items: z.array(wishlistItemSchema).max(wishlistItemsMaximum),
  /** A set and number for each printing the entries name. */
  printingLabels: z.record(
    z.uuid(),
    z.strictObject({ setCode: z.string().min(1), collectorNumber: z.string().min(1) }),
  ),
  /** Card facts by item id, in the shape the deck list renders. */
  facts: z.array(deckEntryCatalogFactSchema),
  /** Copies in every binder by Oracle ID, any printing or finish. */
  owned: z.record(z.uuid(), z.number().int().min(0)),
  catalogReview,
});

// The split-store writer checks the review against the request's lease; the single-file store ignores it.
const expectedCatalogReview = z.unknown().optional();
const expectedRevision = revisionSchema;
const nothingToChange = { message: "Nothing to change" };

export const wishlistCreateRequestSchema = z.strictObject({
  expectedCatalogReview,
  name: wishlistIdentity.name,
  accentColor: wishlistIdentity.accentColor.default(null),
  coverImage: wishlistIdentity.coverImage.default(null),
});
export const wishlistUpdateRequestSchema = z
  .strictObject({
    expectedRevision,
    expectedCatalogReview,
    name: wishlistIdentity.name.optional(),
    accentColor: wishlistIdentity.accentColor.optional(),
    coverImage: wishlistIdentity.coverImage.optional(),
  })
  .refine(
    (body) => [body.name, body.accentColor, body.coverImage].some((value) => value !== undefined),
    nothingToChange,
  );
export const wishlistRemoveRequestSchema = z.strictObject({ expectedRevision, expectedCatalogReview });
export const wishlistAddItemRequestSchema = z.strictObject({
  expectedRevision,
  expectedCatalogReview,
  oracleId: oracleIdSchema,
  quantity: wantedQuantitySchema,
  printingId: uuidSchema.nullable().default(null),
  finish: finishSchema.nullable().default(null),
});
export const wishlistEditItemRequestSchema = z
  .strictObject({
    expectedRevision,
    expectedCatalogReview,
    quantity: wantedQuantitySchema.optional(),
    printingId: uuidSchema.nullable().optional(),
    finish: finishSchema.nullable().optional(),
    note: wishlistNoteSchema.optional(),
  })
  .refine(
    (body) => [body.quantity, body.printingId, body.finish, body.note].some((value) => value !== undefined),
    nothingToChange,
  );
export const wishlistGotItemRequestSchema = z.strictObject({
  expectedRevision,
  expectedCatalogReview,
  quantity: wantedQuantitySchema,
  printingId: uuidSchema,
  finish: finishSchema,
  binder: z.strictObject({
    collectionId: namedCollectionIdSchema,
    expectedActiveSnapshotId: snapshotIdSchema,
  }),
});

export type WishlistItem = z.infer<typeof wishlistItemSchema>;
export type WishlistDocument = z.infer<typeof wishlistDocumentSchema>;
export type WishlistSummary = z.infer<typeof wishlistSummarySchema>;
export type WishlistListResponse = z.infer<typeof wishlistListResponseSchema>;
export type WishlistResponse = z.infer<typeof wishlistResponseSchema>;

/** The entry as a deck row. A finish wanted in any printing has no deck equivalent and reads as unlocked. */
export function wishlistDeckEntry(item: WishlistItem): DeckEntry {
  return {
    entryId: item.itemId,
    board: "mainboard",
    quantity: item.quantity,
    name: item.name,
    identity: { state: "known", oracleId: item.oracleId },
    printing:
      item.printingId === null
        ? { state: "unlocked" }
        : {
            state: "printing",
            printingId: item.printingId,
            finish: item.finish === null ? { state: "any" } : { state: "exact", value: item.finish },
          },
  } as DeckEntry;
}
