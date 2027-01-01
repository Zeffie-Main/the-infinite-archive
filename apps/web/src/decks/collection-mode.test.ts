import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BuildabilityCandidate,
  type DeckBuildabilityResult,
  oracleIdSchema,
  printingIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  deckEntryIdSchema,
} from "@mtg-tool/shared";
import {
  collectionMatchesFromBinders,
  collectionMatchesFromComparisons,
  loadCollectionMatches,
  defaultCollectionSettings,
} from "./collection-mode.js";

type Compared = Extract<DeckBuildabilityResult, { state: "compared" }>;
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
function candidate(pool: number, quantity: number, free = quantity): BuildabilityCandidate {
  return {
    collectionName: `Binder ${pool}`,
    locationKind: "binder",
    state: "eligible",
    reasons: [],
    matchedQuantity: quantity,
    lot: {
      lotId: id(pool + 10),
      collectionId: id(3),
      snapshotId: "authored",
      poolKey: `pool:${pool}`,
      origin: { collectionId: id(3), snapshotId: "authored" },
      oracleId: oracleIdSchema.parse(id(4)),
      printingId: printingIdSchema.parse(id(pool + 30)),
      finish: "nonfoil",
      language: "en",
      quantity: Math.max(free, 1),
      freeQuantity: { state: "known", value: free },
      proxy: { state: "known", value: false },
    },
  };
}
function comparison(
  rows: { entryId: string; required: number; candidates: BuildabilityCandidate[] }[],
  specified = true,
): Compared {
  const resultRows = rows.map((row) => ({
    entryId: deckEntryIdSchema.parse(row.entryId),
    state: "shortage" as const,
    requiredQuantity: row.required,
    matchedQuantity: row.candidates.reduce((sum, c) => sum + c.matchedQuantity, 0),
    missingQuantity: 0,
    reasons: [],
    candidates: row.candidates,
  }));
  return {
    state: "compared",
    deckId: deckIdSchema.parse(id(1)),
    versionId: deckVersionIdSchema.parse(id(2)),
    sourceHeads: [{ collectionId: id(3), activeSnapshotId: "authored" }],
    scopes: [],
    options: {
      collectionIds: [id(3)],
      boards: ["mainboard"],
      includeBasicLands: true,
      useSpecifiedVersions: specified,
      lookInOtherDecks: false,
      allowProxies: false,
      languages: null,
    },
    rows: resultRows,
    requiredQuantity: rows.reduce((sum, row) => sum + row.required, 0),
    matchedQuantity: resultRows.reduce((sum, row) => sum + row.matchedQuantity, 0),
    missingQuantity: 0,
    unknownQuantity: 0,
  };
}
afterEach(() => vi.unstubAllGlobals());
describe("Collection server-assignment selection", () => {
  it("projects only binder copies for a physical Build while Look in other decks is on", () => {
    const deckCopy = { ...candidate(2, 1), locationKind: "registered-deck" as const, collectionName: "Other deck" };
    const exact = comparison([{ entryId: id(5), required: 2, candidates: [candidate(1, 1), deckCopy] }]);
    const full = collectionMatchesFromComparisons(exact, exact);
    const binder = collectionMatchesFromBinders(exact, exact);
    expect(full.matched).toBe(2);
    expect(binder.matched).toBe(1);
    expect(binder.assignments.map((assignment) => assignment.sourceKind)).toEqual(["binder"]);
  });
  it("keeps one row, fills needed copies from other printings and prefers available exact copies", () => {
    const exact = comparison([{ entryId: id(5), required: 3, candidates: [candidate(1, 1)] }]);
    const loose = comparison([{ entryId: id(5), required: 3, candidates: [candidate(2, 3)] }], false);
    const result = collectionMatchesFromComparisons(exact, loose);
    expect(result.rows).toEqual([
      {
        entryId: id(5),
        requiredQuantity: 3,
        matchedQuantity: 3,
        otherPrinting: true,
        collections: ["Binder 1", "Binder 2"],
      },
    ]);
    expect(result.selections).toEqual([
      { entryId: id(5), poolKey: "pool:1", quantity: 1 },
      { entryId: id(5), poolKey: "pool:2", quantity: 2 },
    ]);
  });
  it("does not steal a shared pool from a competing entry or reduce server coverage", () => {
    const exact = comparison([
      { entryId: id(5), required: 1, candidates: [candidate(1, 1)] },
      { entryId: id(6), required: 1, candidates: [] },
    ]);
    const loose = comparison(
      [
        { entryId: id(5), required: 1, candidates: [candidate(2, 1)] },
        { entryId: id(6), required: 1, candidates: [candidate(1, 1)] },
      ],
      false,
    );
    const result = collectionMatchesFromComparisons(exact, loose);
    expect(result.matched).toBe(2);
    expect(result.selections).toEqual([
      { entryId: id(5), poolKey: "pool:2", quantity: 1 },
      { entryId: id(6), poolKey: "pool:1", quantity: 1 },
    ]);
  });
  it("prefers the exact server assignment when coverage is equal", () => {
    const exact = comparison([{ entryId: id(5), required: 1, candidates: [candidate(1, 1)] }]);
    const loose = comparison([{ entryId: id(5), required: 1, candidates: [candidate(2, 1)] }], false);
    const result = collectionMatchesFromComparisons(exact, loose);
    expect(result.options.useSpecifiedVersions).toBe(true);
    expect(result.rows[0]?.otherPrinting).toBe(false);
  });
  it("never counts unknown identity, finish, proxy or ineligible copies", () => {
    const unknownPrinting = candidate(1, 1);
    unknownPrinting.lot.printingId = null;
    const unknownFinish = candidate(2, 1);
    unknownFinish.lot.finish = null;
    const unknownProxy = candidate(3, 1);
    unknownProxy.lot.proxy = { state: "unknown", reason: "not-provided" };
    const ineligible = candidate(4, 1);
    ineligible.state = "excluded";
    const result = comparison([
      { entryId: id(5), required: 4, candidates: [unknownPrinting, unknownFinish, unknownProxy, ineligible] },
    ]);
    expect(collectionMatchesFromComparisons(result, result).matched).toBe(0);
  });
  it("does not let discarded unknown copies block a safe exact-printing replacement", () => {
    const unknown = candidate(1, 1);
    unknown.lot.proxy = { state: "unknown", reason: "not-provided" };
    const exact = comparison([
      { entryId: id(5), required: 1, candidates: [candidate(1, 1)] },
      { entryId: id(6), required: 1, candidates: [] },
    ]);
    const loose = comparison(
      [
        { entryId: id(5), required: 1, candidates: [candidate(2, 1)] },
        { entryId: id(6), required: 1, candidates: [unknown] },
      ],
      false,
    );
    const result = collectionMatchesFromComparisons(exact, loose);
    expect(result.selections).toEqual([{ entryId: id(5), poolKey: "pool:1", quantity: 1 }]);
    expect(result.rows[1]?.matchedQuantity).toBe(0);
  });
  it("only admits explicitly marked proxies when allowed", () => {
    const proxy = candidate(1, 2);
    proxy.lot.proxy = { state: "known", value: true };
    const result = comparison([{ entryId: id(5), required: 3, candidates: [proxy] }]);
    expect(collectionMatchesFromComparisons(result, result).matched).toBe(0);
    result.options.allowProxies = true;
    expect(collectionMatchesFromComparisons(result, result)).toMatchObject({ matched: 2, total: 3 });
  });
  it("rejects changed source heads between requests", () => {
    const exact = comparison([]);
    expect(() => collectionMatchesFromComparisons(exact, { ...exact, sourceHeads: [] })).toThrow("changed");
  });
  it("represents an empty deck without inventing ownership", () => {
    const empty = comparison([]);
    expect(collectionMatchesFromComparisons(empty, empty)).toMatchObject({
      rows: [],
      selections: [],
      total: 0,
      matched: 0,
    });
  });
  it("loads all binder IDs, excludes registered decks and requests exact then any printing with proxies disabled", async () => {
    const calls: { url: string; options: RequestInit | undefined }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string, options?: RequestInit) => {
        calls.push({ url, options });
        if (url.includes("/locations"))
          return Response.json({
            state: "available",
            sourceHeads: [{ collectionId: id(3), activeSnapshotId: "authored" }],
            ownedQuantity: 0,
            binderQuantity: 0,
            registeredQuantity: 0,
            locations: [
              {
                kind: "binder",
                id: id(3),
                displayName: "Binder",
                quantity: 0,
                activeSnapshotId: "authored",
              },
              {
                kind: "registered-deck",
                id: id(7),
                displayName: "Other deck",
                quantity: 0,
                builtVersionId: id(2),
                currentVersionId: id(2),
              },
            ],
          });
        const requested = JSON.parse(new URL(url, "http://fixture").searchParams.get("options")!);
        return Response.json([
          { ...comparison([], true), options: { ...requested, useSpecifiedVersions: true } },
          { ...comparison([], false), options: { ...requested, useSpecifiedVersions: false } },
        ]);
      }),
    );
    const signal = new AbortController().signal;
    await loadCollectionMatches(id(1), id(2), signal);
    expect(calls).toHaveLength(2);
    const requested = JSON.parse(new URL(calls[1]!.url, "http://fixture").searchParams.get("options")!);
    expect(requested.useSpecifiedVersions).toBe(false);
    expect(!requested.allowProxies && requested.collectionIds.join() === id(3)).toBe(true);
    expect(calls.every((call) => call.options?.signal === signal && call.options.cache === "no-store")).toBe(true);
    expect(requested.boards).toEqual(["commander", "companion", "mainboard"]);
    expect(requested.includeBasicLands).toBe(true);
    calls.length = 0;
    await loadCollectionMatches(id(1), id(2), signal, {
      ...defaultCollectionSettings,
      useSpecifiedVersions: true,
      allowProxies: true,
      lookInOtherDecks: true,
      includeBasicLands: false,
    });
    expect(calls).toHaveLength(2);
    const requestedWithOptions = JSON.parse(new URL(calls[1]!.url, "http://fixture").searchParams.get("options")!);
    expect(requestedWithOptions).toMatchObject({
      useSpecifiedVersions: true,
      allowProxies: true,
      lookInOtherDecks: true,
      includeBasicLands: false,
    });
    expect(requestedWithOptions.boards).toEqual(["commander", "companion", "mainboard"]);
    expect(requestedWithOptions.collectionIds).toEqual([id(3), id(7)]);
  });
  it("always includes the registered deck's own copies on the copy-owned facet", async () => {
    const calls: { url: string }[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (url: string) => {
        calls.push({ url });
        if (url.includes("/locations"))
          return Response.json({
            state: "available",
            sourceHeads: [{ collectionId: id(3), activeSnapshotId: "authored" }],
            ownedQuantity: 0,
            binderQuantity: 0,
            registeredQuantity: 0,
            locations: [
              {
                kind: "binder",
                id: id(3),
                displayName: "Binder",
                quantity: 0,
                activeSnapshotId: "authored",
              },
              {
                kind: "registered-deck",
                id: id(1),
                displayName: "This deck",
                quantity: 0,
                builtVersionId: id(2),
                currentVersionId: id(2),
              },
              {
                kind: "registered-deck",
                id: id(7),
                displayName: "Other deck",
                quantity: 0,
                builtVersionId: id(2),
                currentVersionId: id(2),
              },
            ],
          });
        const requested = JSON.parse(new URL(url, "http://fixture").searchParams.get("options")!);
        return Response.json([
          { ...comparison([], true), options: { ...requested, useSpecifiedVersions: true } },
          { ...comparison([], false), options: { ...requested, useSpecifiedVersions: false } },
        ]);
      }),
    );
    const signal = new AbortController().signal;
    await loadCollectionMatches(id(1), id(2), signal);
    let requested = JSON.parse(new URL(calls[1]!.url, "http://fixture").searchParams.get("options")!);
    expect(requested.collectionIds).toEqual([id(1), id(3)]);
    expect(requested.lookInOtherDecks).toBe(false);
    calls.length = 0;
    await loadCollectionMatches(id(1), id(2), signal, {
      ...defaultCollectionSettings,
      lookInOtherDecks: true,
    });
    requested = JSON.parse(new URL(calls[1]!.url, "http://fixture").searchParams.get("options")!);
    expect(requested.collectionIds).toEqual([id(1), id(3), id(7)]);
  });
});
