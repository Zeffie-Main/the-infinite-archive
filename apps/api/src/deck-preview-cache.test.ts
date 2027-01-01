import { describe, expect, it } from "vitest";
import type { CatalogReviewBinding, DeckFileImportPreview } from "@mtg-tool/data";
import { DeckImportPreviewCache } from "./deck-preview-cache.js";

function preview(): DeckFileImportPreview {
  return {
    format: "deck-csv-v1",
    sourceContentSha256: "a".repeat(64),
    sourceBytes: 128,
    state: "ready",
    rows: [],
    summary: {
      sourceRows: 0, parsedQuantity: 0, matchedRows: 0, matchedQuantity: 0,
      ambiguousRows: 0, unresolvedRows: 0, invalidRows: 0, reviewQuantity: 0,
    },
  };
}

const key = (format: string, snapshot: string, hash: string) =>
  DeckImportPreviewCache.key(format, snapshot, hash);

describe("DeckImportPreviewCache", () => {
  const binding: CatalogReviewBinding = {
    version: 1, storeId: "store-1", generationId: "generation-1", dependencySetId: "set-1",
    activationSequence: "1", referenceEpoch: "2", gateRevision: "3", sourceSnapshotId: "snap-1",
  };
  it.each(["storeId", "generationId", "dependencySetId", "activationSequence", "referenceEpoch", "gateRevision", "sourceSnapshotId"] as const)("rejects split cache reuse after %s changes even when the source snapshot and content match", field => {
    const cache = new DeckImportPreviewCache();
    const value = preview();
    const original = DeckImportPreviewCache.key(value.format, "snap-1", value.sourceContentSha256, binding);
    cache.set(original, value, value.sourceBytes);
    expect(cache.get(original)).toBe(value);
    expect(cache.get(DeckImportPreviewCache.key(value.format, "snap-1", value.sourceContentSha256, { ...binding, [field]: "different" }))).toBeUndefined();
    expect(cache.get(DeckImportPreviewCache.key(value.format, "snap-1", value.sourceContentSha256))).toBeUndefined();
    expect(cache.get(DeckImportPreviewCache.key(value.format, "snap-1", value.sourceContentSha256, { ...binding }))).toBe(value);
  });
  it("returns a preview only for the identical format/snapshot/hash key", () => {
    const cache = new DeckImportPreviewCache();
    const value = preview();
    const hit = key("deck-csv-v1", "snap-1", value.sourceContentSha256);
    cache.set(hit, value, value.sourceBytes);
    expect(cache.get(hit)).toBe(value);
    expect(cache.get(key("manabox-deck-text-v1", "snap-1", value.sourceContentSha256))).toBeUndefined();
    expect(cache.get(key("deck-csv-v1", "snap-2", value.sourceContentSha256))).toBeUndefined();
    expect(cache.get(key("deck-csv-v1", "snap-1", "b".repeat(64)))).toBeUndefined();
  });

  it("expires entries deterministically past the TTL", () => {
    let now = 0;
    const cache = new DeckImportPreviewCache(32, 16 * 1024 * 1024, 10_000, () => now);
    const value = preview();
    const hit = key("deck-csv-v1", "snap-1", value.sourceContentSha256);
    cache.set(hit, value, value.sourceBytes);
    now = 9_999;
    expect(cache.get(hit)).toBe(value);
    now = 10_001;
    expect(cache.get(hit)).toBeUndefined();
  });

  it("evicts the least-recently-used entry past the entry bound", () => {
    const cache = new DeckImportPreviewCache(2, 16 * 1024 * 1024, 60_000);
    const values = [preview(), preview(), preview()];
    for (const [index, value] of values.entries()) {
      cache.set(key("deck-csv-v1", "snap-1", String(index).repeat(64)), value, value.sourceBytes);
    }
    expect(cache.size).toBe(2);
    expect(cache.get(key("deck-csv-v1", "snap-1", "0".repeat(64)))).toBeUndefined();
  });

  it("refreshes recency on get so the most recent access survives eviction", () => {
    const cache = new DeckImportPreviewCache(2, 16 * 1024 * 1024, 60_000);
    const first = preview();
    const second = preview();
    const third = preview();
    const firstKey = key("deck-csv-v1", "snap-1", "0".repeat(64));
    cache.set(firstKey, first, first.sourceBytes);
    cache.set(key("deck-csv-v1", "snap-1", "1".repeat(64)), second, second.sourceBytes);
    cache.get(firstKey);
    cache.set(key("deck-csv-v1", "snap-1", "2".repeat(64)), third, third.sourceBytes);
    expect(cache.get(firstKey)).toBe(first);
    expect(cache.get(key("deck-csv-v1", "snap-1", "1".repeat(64)))).toBeUndefined();
  });
});
