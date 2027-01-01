import { z } from "zod";
import { namedCollectionIdSchema } from "./named-collections.js";

export const pictureSelectionSchema = z.union([
  z.strictObject({ collectionId: namedCollectionIdSchema.optional() }),
  z.strictObject({ kind: z.enum(["decks", "precons"]) }),
  z.strictObject({
    kind: z.literal("set"),
    setCode: z
      .string()
      .regex(/^[a-z0-9]{1,32}$/i)
      .toLowerCase(),
  }),
]);
export type PictureSelection = z.infer<typeof pictureSelectionSchema>;
export const pictureEstimateSchema = z.strictObject({
  missing: z.int().nonnegative(),
  estimatedBytes: z.int().nonnegative().optional(),
});
export const pictureRemovalSchema = z.strictObject({
  removed: z.int().nonnegative(),
  bytes: z.int().nonnegative(),
  kept: z.int().nonnegative(),
});
