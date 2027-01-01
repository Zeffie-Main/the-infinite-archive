import { z } from "zod";
import { uuidSchema, oracleIdSchema, printingIdSchema } from "./values.js";
import { finishSchema } from "./money.js";
import { deckBoardSchema } from "./decks.js";

export const collectionLocationKindSchema = z.enum(["binder", "registered-deck"]);
export const collectionLocationCardsQuerySchema = z.strictObject({
  offset: z.number().int().min(0).max(100000),
  limit: z.union([z.literal(60), z.literal(150), z.literal(300)]),
  query: z.string().trim().max(200),
  expectedSourceHeadsSha256: z
    .string()
    .regex(/^[a-f0-9]{64}$/u)
    .optional(),
});
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const card = z.strictObject({
  lotId: uuidSchema,
  originCollectionId: uuidSchema,
  originCollectionName: z.string().min(1).max(500),
  originSnapshotId: z.string().min(1),
  ownedQuantity: z.number().int().min(1).max(1000000000),
  locationQuantity: z.number().int().min(1).max(1000000000),
  name: z.string().min(1).max(500).nullable(),
  oracleId: oracleIdSchema.nullable(),
  printingId: printingIdSchema.nullable(),
  finish: finishSchema.nullable(),
  language: z.string().min(1).max(20).nullable(),
  setCode: z.string().min(1).max(50).nullable(),
  collectorNumber: z.string().min(1).max(100).nullable(),
  assignments: z
    .array(
      z.strictObject({ entryId: uuidSchema, board: deckBoardSchema, quantity: z.number().int().min(1).max(10000) }),
    )
    .max(20000),
  /** Own copies that no current planned entry claims after an Update. */
  surplusQuantity: z.number().int().min(1).max(1000000000).optional(),
});
export const collectionLocationCardsSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.enum(["catalog-reader-required", "inventory-too-large"]),
  }),
  z.strictObject({ state: z.literal("not-found") }),
  z.strictObject({ state: z.literal("stale") }),
  z
    .strictObject({
      state: z.literal("available"),
      kind: collectionLocationKindSchema,
      locationId: uuidSchema,
      displayName: z.string().min(1).max(500),
      sourceHeadsSha256: z.string().regex(/^[a-f0-9]{64}$/u),
      sourceHeads: z
        .array(z.strictObject({ collectionId: uuidSchema, activeSnapshotId: z.string().min(1).nullable() }))
        .max(10000),
      registration: z
        .strictObject({
          builtVersionId: uuidSchema,
          currentVersionId: uuidSchema,
        })
        .nullable(),
      offset: count,
      limit: z.union([z.literal(60), z.literal(150), z.literal(300)]),
      query: z.string().max(200),
      totalLots: count,
      matchedLots: count,
      locationQuantity: count,
      matchedQuantity: count,
      items: z.array(card).max(300),
    })
    .superRefine((value, ctx) => {
      const heads = new Map(value.sourceHeads.map((row) => [row.collectionId, row.activeSnapshotId]));
      if (
        heads.size !== value.sourceHeads.length ||
        new Set(value.items.map((row) => row.lotId)).size !== value.items.length ||
        value.items.length > value.limit ||
        value.matchedLots > value.totalLots ||
        value.matchedQuantity > value.locationQuantity ||
        value.items.length !== Math.min(value.limit, Math.max(0, value.matchedLots - value.offset)) ||
        (value.kind === "binder") !== (value.registration === null) ||
        value.items.some(
          (row) =>
            row.locationQuantity > row.ownedQuantity ||
            heads.get(row.originCollectionId) !== row.originSnapshotId ||
            (value.kind === "binder"
              ? row.assignments.length !== 0 || row.surplusQuantity !== undefined
              : row.assignments.reduce((sum, part) => sum + part.quantity, 0) + (row.surplusQuantity ?? 0) !==
                row.locationQuantity) ||
            new Set(row.assignments.map((part) => part.entryId)).size !== row.assignments.length,
        )
      )
        ctx.addIssue({ code: "custom", message: "Current-location cards or provenance bindings disagree" });
    }),
]);
export type CollectionLocationCards = z.infer<typeof collectionLocationCardsSchema>;
export type CollectionLocationCardsQuery = z.infer<typeof collectionLocationCardsQuerySchema>;
