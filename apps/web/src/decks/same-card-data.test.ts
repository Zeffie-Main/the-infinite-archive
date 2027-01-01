import type { CatalogReviewBinding } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { sameCardData } from "./same-card-data.js";

const binding: CatalogReviewBinding = {
  version: 1,
  storeId: "store",
  generationId: "generation",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: "source",
};

describe("sameCardData", () => {
  it("requires both bindings", () => {
    expect(sameCardData()).toBe(false);
    expect(sameCardData(undefined, binding)).toBe(false);
    expect(sameCardData(binding, undefined)).toBe(false);
  });

  it("ignores only the reference epoch", () => {
    expect(sameCardData(binding, { ...binding })).toBe(true);
    expect(sameCardData(binding, { ...binding, referenceEpoch: "2" })).toBe(true);
  });

  it.each([
    ["version", { version: 2 }],
    ["storeId", { storeId: "other-store" }],
    ["generationId", { generationId: "other-generation" }],
    ["dependencySetId", { dependencySetId: "b".repeat(64) }],
    ["activationSequence", { activationSequence: "2" }],
    ["gateRevision", { gateRevision: "2" }],
    ["sourceSnapshotId", { sourceSnapshotId: "other-source" }],
  ] as const)("rejects a different %s", (_field, change) => {
    expect(sameCardData(binding, { ...binding, ...change } as CatalogReviewBinding)).toBe(false);
  });
});
