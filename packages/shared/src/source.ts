import { z } from "zod";
import {
  knowledgeSchema,
  nonEmptyTextSchema,
  sha256Schema,
  snapshotIdSchema,
  timestampSchema,
} from "./values.js";

export const sourceSnapshotRefSchema = z
  .object({
    schemaVersion: z.literal(1),
    snapshotId: snapshotIdSchema,
    provider: nonEmptyTextSchema.max(100),
    feed: nonEmptyTextSchema.max(100),
    providerUpdatedAt: knowledgeSchema(timestampSchema),
    retrievedAt: timestampSchema,
    contentSha256: sha256Schema,
    sourceSchema: nonEmptyTextSchema.max(100),
  })
  .strict();

export type SourceSnapshotRef = z.infer<typeof sourceSnapshotRefSchema>;
