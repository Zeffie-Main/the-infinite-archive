import { createHash, randomUUID } from "node:crypto";
import { z } from "zod";
import {
  canonicalNamedCollectionNameKey,
  collectionDestinationSchema,
  collectionImportModeSchema,
  uuidSchema,
  destinationReviewFingerprintSchema,
  type DestinationReviewFingerprint,
  type CollectionDestination,
} from "@mtg-tool/shared";

const sha256HexPattern = /^[0-9a-f]{64}$/;

export { destinationReviewFingerprintSchema, type DestinationReviewFingerprint } from "@mtg-tool/shared";

const contentSha256Schema = z.string().regex(sha256HexPattern, "Content hashes must be lowercase SHA-256 hex digests");

// Resolved bindings are authoritative routing inputs. They must already be
// trim-canonical so that normalizing here can never silently re-map an existing
// destination onto a different source namespace.
const resolvedSourceNamespaceSchema = z.string().superRefine((value, context) => {
  if (value !== value.trim()) {
    context.addIssue({
      code: "custom",
      message: "Resolved source namespaces must already be trim-canonical",
    });
  }
  const length = value.length;
  if (length < 1) {
    context.addIssue({
      code: "custom",
      message: "Resolved source namespaces must not be blank",
    });
  }
  if (length > 200) {
    context.addIssue({
      code: "custom",
      message: "Resolved source namespaces must be at most 200 characters",
    });
  }
});

export const destinationReviewInputSchema = z
  .object({
    destination: collectionDestinationSchema,
    sourceNamespace: resolvedSourceNamespaceSchema,
    // Historical SQLite snapshot IDs are case-sensitive routing keys. Preserve
    // their exact text; only public named collection IDs normalize casing.
    expectedActiveSnapshotId: uuidSchema.nullable(),
    mode: collectionImportModeSchema,
    effectiveContentSha256: contentSha256Schema,
    sourceContentSha256: contentSha256Schema,
  })
  .strict()
  .superRefine((value, context) => {
    if (value.destination.kind === "new" && value.destination.proposedSourceNamespace !== value.sourceNamespace) {
      context.addIssue({
        code: "custom",
        path: ["destination", "proposedSourceNamespace"],
        message: "A new destination must propose the resolved source namespace",
      });
    }
  });
export type DestinationReviewInput = z.infer<typeof destinationReviewInputSchema>;

const DESTINATION_REVIEW_FINGERPRINT_VERSION = "named-collection-destination-review-v1";

// Pure, deterministic fingerprint over the reviewed destination identity.
// Runtime validation is re-applied here: malformed UUIDs, absent heads,
// uppercase hashes, and unknown option fields are rejected even when the caller
// supplied a TypeScript-shaped value.
export function destinationReviewFingerprint(input: DestinationReviewInput): DestinationReviewFingerprint {
  const value = destinationReviewInputSchema.parse(input);
  const { destination } = value;

  const payload = {
    version: DESTINATION_REVIEW_FINGERPRINT_VERSION,
    kind: destination.kind,
    collectionId: destination.kind === "new" ? destination.proposedCollectionId : destination.collectionId,
    sourceNamespace: value.sourceNamespace,
    head: value.expectedActiveSnapshotId,
    effectiveContentSha256: value.effectiveContentSha256,
    sourceContentSha256: value.sourceContentSha256,
    mode: value.mode,
    newNameKey: destination.kind === "new" ? canonicalNamedCollectionNameKey(destination.name) : null,
  };

  const digest = createHash("sha256").update(JSON.stringify(payload)).digest("hex");
  return destinationReviewFingerprintSchema.parse(digest);
}

export function generateNewNamedCollectionDestination(name: string): CollectionDestination {
  return collectionDestinationSchema.parse({
    kind: "new",
    proposedCollectionId: randomUUID(),
    proposedSourceNamespace: `collection-${randomUUID()}`,
    name,
  });
}
