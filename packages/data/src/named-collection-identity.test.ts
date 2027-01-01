import { describe, expect, it } from "vitest";
import {
  canonicalNamedCollectionNameKey,
  collectionDestinationSchema,
  namedCollectionDisplayNameSchema,
  namedCollectionIdSchema,
  namedCollectionSourceNamespaceSchema,
} from "@mtg-tool/shared";
import {
  destinationReviewFingerprint,
  destinationReviewFingerprintSchema,
  destinationReviewInputSchema,
  generateNewNamedCollectionDestination,
  type DestinationReviewInput,
} from "./named-collection-identity.js";

const PROPOSED_COLLECTION_ID = "9e8d7c6b-5a49-4382-9f10-1a2b3c4d5e6f";
const OTHER_COLLECTION_ID = "1c2d3e4f-5a6b-4c8d-9e0f-1a2b3c4d5e6f";
const SNAPSHOT_ID = "0a1b2c3d-4e5f-4071-8293-a4b5c6d7e8f9";
const SOURCE_NAMESPACE = "paper-cube-2019";
const OTHER_NAMESPACE = "paper-cube-2020";
const EFFECTIVE_SHA256 = "1f".repeat(32);
const RAW_SHA256 = "2a".repeat(32);
const OTHER_SHA256 = "3b".repeat(32);

function newDestinationReview(
  name = "Urb\u00f6s Cube",
  proposedSourceNamespace = SOURCE_NAMESPACE,
): DestinationReviewInput {
  return {
    destination: {
      kind: "new",
      proposedCollectionId: PROPOSED_COLLECTION_ID,
      proposedSourceNamespace,
      name,
    },
    sourceNamespace: SOURCE_NAMESPACE,
    expectedActiveSnapshotId: null,
    mode: "import-replace",
    effectiveContentSha256: EFFECTIVE_SHA256,
    sourceContentSha256: RAW_SHA256,
  };
}

function existingDestinationReview(collectionId: string, sourceNamespace = SOURCE_NAMESPACE): DestinationReviewInput {
  return {
    destination: { kind: "existing", collectionId },
    sourceNamespace,
    expectedActiveSnapshotId: null,
    mode: "import-replace",
    effectiveContentSha256: EFFECTIVE_SHA256,
    sourceContentSha256: RAW_SHA256,
  };
}

describe("named collection identity", () => {
  it("generates a canonical destination with independent public and source identities", () => {
    const destination = generateNewNamedCollectionDestination("  Cafe\u0301  ");
    expect(destination.kind).toBe("new");
    if (destination.kind !== "new") throw new Error("Expected a proposed destination");
    expect(destination.name).toBe("Caf\u00e9");
    expect(namedCollectionIdSchema.parse(destination.proposedCollectionId)).toBe(destination.proposedCollectionId);
    const sourceId = destination.proposedSourceNamespace.replace(/^collection-/, "");
    expect(namedCollectionIdSchema.parse(sourceId)).toBe(sourceId);
    expect(sourceId).not.toBe(destination.proposedCollectionId);
    expect(() => generateNewNamedCollectionDestination("\u0000")).toThrow();
  });

  it("trims and NFC-normalizes display names and counts Unicode code points", () => {
    expect(namedCollectionDisplayNameSchema.parse("  Cafe\u0301  ")).toBe("Caf\u00e9");
    expect(namedCollectionDisplayNameSchema.parse("  Cube // Ada  ")).toBe("Cube // Ada");

    const hundred = "\u{1F0A1}".repeat(100);
    expect(namedCollectionDisplayNameSchema.parse(hundred)).toBe(hundred);
    expect(() => namedCollectionDisplayNameSchema.parse("\u{1F0A1}".repeat(101))).toThrow();

    expect(canonicalNamedCollectionNameKey("Cafe\u0301 ")).toBe(canonicalNamedCollectionNameKey("CAF\u00c9"));
  });

  it("rejects blank, control-bearing and over-long display names", () => {
    for (const name of ["", "   ", "\u0000", "Ada\u0007Lovelace", "Ada\u0085Lovelace"]) {
      expect(() => namedCollectionDisplayNameSchema.parse(name)).toThrow();
    }
    expect(() => namedCollectionDisplayNameSchema.parse("a".repeat(101))).toThrow();
    expect(namedCollectionDisplayNameSchema.parse("a".repeat(100))).toHaveLength(100);
  });

  it("keeps 200-character source namespaces and rejects blank or unknown destination fields", () => {
    const namespace = "n".repeat(200);
    expect(namedCollectionSourceNamespaceSchema.parse(`  ${namespace}  `)).toBe(namespace);
    expect(() => namedCollectionSourceNamespaceSchema.parse("n".repeat(201))).toThrow();
    expect(namedCollectionSourceNamespaceSchema.parse("\u{1F0A1}".repeat(100))).toBe("\u{1F0A1}".repeat(100));
    expect(() => namedCollectionSourceNamespaceSchema.parse("\u{1F0A1}".repeat(101))).toThrow();
    expect(() => namedCollectionSourceNamespaceSchema.parse("   ")).toThrow();

    const destination = {
      kind: "new" as const,
      proposedCollectionId: PROPOSED_COLLECTION_ID,
      proposedSourceNamespace: SOURCE_NAMESPACE,
      name: "Urb\u00f6s Cube",
    };
    expect(collectionDestinationSchema.parse(destination)).toEqual(destination);
    expect(() => collectionDestinationSchema.parse({ ...destination, surprise: true })).toThrow();
    expect(() =>
      collectionDestinationSchema.parse({
        kind: "existing",
        collectionId: PROPOSED_COLLECTION_ID,
        name: "Renamed label",
      }),
    ).toThrow();
  });

  it("canonicalizes UUID routing to lowercase and rejects malformed options", () => {
    const upper = "3F2A1B4C-5D6E-4F70-8A9B-0C1D2E3F4A5B";
    expect(namedCollectionIdSchema.parse(upper)).toBe(upper.toLowerCase());
    for (const bad of [
      "",
      "not-a-uuid",
      "3f2a1b4c5d6e4f708a9b0c1d2e3f4a5b",
      "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5",
      "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5g",
      "3f2a1b4c-5d6e-ff70-8a9b-0c1d2e3f4a5b",
      "3f2a1b4c-5d6e-4f70-0a9b-0c1d2e3f4a5b",
    ]) {
      expect(() => namedCollectionIdSchema.parse(bad)).toThrow();
    }

    const base = newDestinationReview();
    expect(() => destinationReviewInputSchema.parse({ ...base, expectedActiveSnapshotId: undefined })).toThrow();
    const headless: Record<string, unknown> = { ...base };
    delete headless.expectedActiveSnapshotId;
    expect(() => destinationReviewInputSchema.parse(headless)).toThrow();
    expect(() => destinationReviewInputSchema.parse({ ...base, mode: "import-append" })).toThrow();
    expect(() =>
      destinationReviewInputSchema.parse({
        ...base,
        effectiveContentSha256: EFFECTIVE_SHA256.toUpperCase(),
      }),
    ).toThrow();
    expect(() => destinationReviewInputSchema.parse({ ...base, sourceContentSha256: null })).toThrow();
    expect(() =>
      destinationReviewFingerprint({
        ...base,
        expectedActiveSnapshotId: undefined,
      } as unknown as DestinationReviewInput),
    ).toThrow();
    expect(() =>
      destinationReviewFingerprint({ ...base, unexpected: true } as unknown as DestinationReviewInput),
    ).toThrow();
  });

  it("produces a deterministic fingerprint without mutating the reviewed input", () => {
    const input = newDestinationReview();
    const untouched = structuredClone(input);
    Object.freeze(input.destination);
    Object.freeze(input);

    const fingerprint = destinationReviewFingerprint(input);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(destinationReviewFingerprint(structuredClone(untouched))).toBe(fingerprint);
    expect(input).toEqual(untouched);
    expect(destinationReviewFingerprintSchema.parse(fingerprint)).toBe(fingerprint);
  });

  it("shares one fingerprint for new destinations whose names share a canonical key", () => {
    const baseline = destinationReviewFingerprint(newDestinationReview("Urb\u00f6s Cube"));
    for (const name of ["urb\u00f6s cube", "  Urb\u00f6s Cube  ", "Urbo\u0308s Cube"]) {
      expect(destinationReviewFingerprint(newDestinationReview(name))).toBe(baseline);
    }
    expect(destinationReviewFingerprint(newDestinationReview("Urb\u00f6s  Cube"))).not.toBe(baseline);
    expect(destinationReviewFingerprint(newDestinationReview("Urb\u00f6s Cube 2"))).not.toBe(baseline);
  });

  it("binds the fingerprint to resolved namespace, head and both content hashes", () => {
    const base = newDestinationReview();
    const baseline = destinationReviewFingerprint(base);

    expect(() => destinationReviewFingerprint(newDestinationReview(undefined, OTHER_NAMESPACE))).toThrow();

    const variants: DestinationReviewInput[] = [
      { ...base, expectedActiveSnapshotId: SNAPSHOT_ID },
      { ...base, expectedActiveSnapshotId: "3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b" },
      { ...base, effectiveContentSha256: OTHER_SHA256 },
      { ...base, sourceContentSha256: OTHER_SHA256 },
    ];
    const fingerprints = new Set([baseline, ...variants.map(destinationReviewFingerprint)]);
    expect(fingerprints.size).toBe(5);
  });

  it("keeps distinct identities apart when both reviewed snapshot heads are null", () => {
    const left = existingDestinationReview(PROPOSED_COLLECTION_ID);
    const otherCollection = existingDestinationReview(OTHER_COLLECTION_ID);
    const otherNamespace = existingDestinationReview(PROPOSED_COLLECTION_ID, OTHER_NAMESPACE);

    expect(left.expectedActiveSnapshotId).toBeNull();
    expect(otherCollection.expectedActiveSnapshotId).toBeNull();
    const fingerprints = new Set([
      destinationReviewFingerprint(left),
      destinationReviewFingerprint(otherCollection),
      destinationReviewFingerprint(otherNamespace),
    ]);
    expect(fingerprints.size).toBe(3);

    expect(() => destinationReviewInputSchema.parse({ ...left, sourceNamespace: ` ${SOURCE_NAMESPACE} ` })).toThrow();
  });

  it("binds case-distinct persisted snapshot heads exactly", () => {
    const base = existingDestinationReview(PROPOSED_COLLECTION_ID);
    const lower = { ...base, expectedActiveSnapshotId: SNAPSHOT_ID };
    const upper = { ...base, expectedActiveSnapshotId: SNAPSHOT_ID.toUpperCase() };
    expect(destinationReviewInputSchema.parse(upper).expectedActiveSnapshotId).toBe(SNAPSHOT_ID.toUpperCase());
    expect(destinationReviewFingerprint(upper)).not.toBe(destinationReviewFingerprint(lower));
  });
});
