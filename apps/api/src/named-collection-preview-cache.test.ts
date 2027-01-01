import { describe, expect, it } from "vitest";
import type { CatalogReviewBinding, CollectionImportCorrection, CollectionImportPreview } from "@mtg-tool/data";
import type { CollectionDestination } from "@mtg-tool/shared";
import {
  NamedCollectionPreviewCache,
  type NamedCollectionPreviewCacheEntry,
  type PublicNamedCollectionDestination,
} from "./named-collection-preview-cache.js";

const newDestination: CollectionDestination = {
  kind: "new",
  proposedCollectionId: "10000000-0000-4000-8000-000000000001",
  proposedSourceNamespace: "collection-20000000-0000-4000-8000-000000000002",
  name: "Trade Binder",
};

const publicDestination: PublicNamedCollectionDestination = {
  kind: "new",
  proposedCollectionId: "10000000-0000-4000-8000-000000000001",
  name: "Trade Binder",
};

const catalogReview: CatalogReviewBinding = {
  version: 1,
  storeId: "store-1",
  generationId: "generation-1",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "2",
  gateRevision: "3",
  sourceSnapshotId: "snap-1",
};

const corrections: CollectionImportCorrection[] = [
  { rowNumber: 2, printingId: "30000000-0000-4000-8000-000000000003" },
];

function entry(overrides: Partial<NamedCollectionPreviewCacheEntry> = {}): NamedCollectionPreviewCacheEntry {
  return {
    destination: newDestination,
    publicDestination,
    fingerprint: "b".repeat(64),
    contentSha256: "c".repeat(64),
    sourceContentSha256: "d".repeat(64),
    expectedActiveSnapshotId: null,
    format: "auto",
    corrections,
    catalogReview,
    resolutions: new Map(),
    preview: { sourceContentSha256: "d".repeat(64), rows: [] } as unknown as CollectionImportPreview,
    ...overrides,
  };
}

describe("NamedCollectionPreviewCache", () => {
  it("clones and deeply freezes entries on insertion", () => {
    const cache = new NamedCollectionPreviewCache({ now: () => 0 });
    const mutableDestination = { ...newDestination } as CollectionDestination;
    const mutablePublicDestination = { ...publicDestination };
    const mutableCorrections = structuredClone(corrections);
    const mutableCatalogReview = { ...catalogReview };
    const mutableResolutions = new Map([
      [
        "row-1",
        {
          state: "matched" as const,
          oracleId: { state: "known" as const, value: "50000000-0000-4000-8000-000000000005" },
          canonicalName: "Fixture Card",
        },
      ],
    ]);
    const input = entry({
      destination: mutableDestination,
      publicDestination: mutablePublicDestination,
      corrections: mutableCorrections,
      catalogReview: mutableCatalogReview,
      resolutions: mutableResolutions,
    });
    cache.set(input.fingerprint, input);

    const stored = cache.get(input.fingerprint);
    expect(stored).toBeDefined();
    expect(Object.isFrozen(stored)).toBe(true);
    expect(Object.isFrozen(stored!.destination)).toBe(true);
    expect(Object.isFrozen(stored!.publicDestination)).toBe(true);
    expect(Object.isFrozen(stored!.corrections)).toBe(true);
    expect(Object.isFrozen(stored!.catalogReview)).toBe(true);
    expect(stored!.resolutions).not.toBe(mutableResolutions);

    (mutableDestination as { name: string }).name = "Changed after insertion";
    (mutablePublicDestination as { name: string }).name = "Changed after insertion";
    mutableCorrections[0]!.printingId = "40000000-0000-4000-8000-000000000004";
    mutableCatalogReview.referenceEpoch = "999";
    expect(stored!.publicDestination).toEqual(publicDestination);
    expect(stored!.corrections).toEqual(corrections);
    expect(Object.isFrozen(stored!.corrections[0])).toBe(true);
    expect(stored!.catalogReview).toEqual(catalogReview);
    expect(stored!.resolutions).not.toBe(mutableResolutions);
    expect(stored!.resolutions.get("row-1")).toMatchObject({ state: "matched", canonicalName: "Fixture Card" });
    mutableResolutions.clear();
    expect(stored!.resolutions.size).toBe(1);
    expect(stored!.destination.kind === "new" && stored!.destination.name).toBe("Trade Binder");
  });

  it("refreshing a duplicate key does not evict an unrelated entry", () => {
    const cache = new NamedCollectionPreviewCache({ maxEntries: 2, now: () => 0 });
    const a = entry({ fingerprint: "a".repeat(64) });
    const b = entry({ fingerprint: "b".repeat(64) });
    cache.set(a.fingerprint, a);
    cache.set(b.fingerprint, b);
    cache.set(a.fingerprint, entry({ fingerprint: a.fingerprint, contentSha256: "e".repeat(64) }));

    expect(cache.size).toBe(2);
    expect(cache.get(b.fingerprint)).toBeDefined();
    expect(cache.get(a.fingerprint)?.contentSha256).toBe("e".repeat(64));
  });

  it("evicts the oldest entry when capacity is exceeded", () => {
    const cache = new NamedCollectionPreviewCache({ maxEntries: 2, now: () => 0 });
    const a = entry({ fingerprint: "a".repeat(64) });
    const b = entry({ fingerprint: "b".repeat(64) });
    const c = entry({ fingerprint: "c".repeat(64) });
    cache.set(a.fingerprint, a);
    cache.set(b.fingerprint, b);
    cache.set(c.fingerprint, c);

    expect(cache.get(a.fingerprint)).toBeUndefined();
    expect(cache.get(b.fingerprint)).toBeDefined();
    expect(cache.get(c.fingerprint)).toBeDefined();
  });

  it("expires entries deterministically past the TTL", () => {
    let now = 0;
    const cache = new NamedCollectionPreviewCache({ ttlMilliseconds: 10_000, now: () => now });
    const a = entry({ fingerprint: "a".repeat(64) });
    cache.set(a.fingerprint, a);

    now = 9_999;
    expect(cache.get(a.fingerprint)).toBeDefined();
    now = 10_000;
    expect(cache.get(a.fingerprint)).toBeUndefined();
  });

  it("clear removes all entries", () => {
    const cache = new NamedCollectionPreviewCache({ now: () => 0 });
    cache.set("a".repeat(64), entry({ fingerprint: "a".repeat(64) }));
    cache.clear();
    expect(cache.size).toBe(0);
  });

  it("delete removes one entry", () => {
    const cache = new NamedCollectionPreviewCache({ now: () => 0 });
    const a = entry({ fingerprint: "a".repeat(64) });
    cache.set(a.fingerprint, a);
    cache.delete(a.fingerprint);
    expect(cache.get(a.fingerprint)).toBeUndefined();
  });

  it("drops a caller-supplied CSV but keeps the reviewed preview and resolutions", () => {
    const cache = new NamedCollectionPreviewCache({ now: () => 0 });
    const input = Object.assign(entry(), { csv: "authored private-shaped CSV" });
    cache.set(input.fingerprint, input);
    const stored = cache.get(input.fingerprint);
    expect(stored).not.toHaveProperty("csv");
    expect(stored?.preview).toEqual(input.preview);
  });
});
