import { z } from "zod";
import { deckIdSchema, deckVersionIdSchema, uuidSchema } from "./values.js";
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const head = z.strictObject({ collectionId: uuidSchema, activeSnapshotId: z.string().min(1).nullable() });
const binder = z.strictObject({
  kind: z.literal("binder"),
  id: uuidSchema,
  displayName: z.string().trim().min(1).max(500),
  quantity: count,
  activeSnapshotId: z.string().min(1).nullable(),
});
const deck = z.strictObject({
  kind: z.literal("registered-deck"),
  id: deckIdSchema,
  displayName: z.string().trim().min(1).max(500),
  quantity: count,
  builtVersionId: deckVersionIdSchema,
  currentVersionId: deckVersionIdSchema,
});
export const collectionLocationOverviewSchema = z.discriminatedUnion("state", [
  z.strictObject({
    state: z.literal("unavailable"),
    reason: z.enum(["catalog-reader-required", "inventory-too-large"]),
  }),
  z
    .strictObject({
      state: z.literal("available"),
      sourceHeads: z.array(head).max(10000),
      ownedQuantity: count,
      binderQuantity: count,
      registeredQuantity: count,
      locations: z.array(z.discriminatedUnion("kind", [binder, deck])).max(20000),
    })
    .superRefine((value, ctx) => {
      const binders = value.locations.filter((row) => row.kind === "binder"),
        decks = value.locations.filter((row) => row.kind === "registered-deck");
      const heads = new Map(value.sourceHeads.map((row) => [row.collectionId, row.activeSnapshotId]));
      if (
        value.binderQuantity + value.registeredQuantity !== value.ownedQuantity ||
        binders.reduce((sum, row) => sum + row.quantity, 0) !== value.binderQuantity ||
        decks.reduce((sum, row) => sum + row.quantity, 0) !== value.registeredQuantity ||
        heads.size !== value.sourceHeads.length ||
        heads.size !== binders.length ||
        binders.some((row) => heads.get(row.id) !== row.activeSnapshotId) ||
        new Set(value.locations.map((row) => row.id)).size !== value.locations.length
      )
        ctx.addIssue({ code: "custom", message: "Collection location totals or identities disagree" });
    }),
]);
export type CollectionLocationOverview = z.infer<typeof collectionLocationOverviewSchema>;
