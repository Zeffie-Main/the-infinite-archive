// @vitest-environment happy-dom
import { createElement, act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type BuildabilityCandidate,
  type DeckBuildabilityResult,
  type DeckDocument,
  type DeckEntry,
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  oracleIdSchema,
  printingIdSchema,
} from "@mtg-tool/shared";
import {
  collectionMatchesFromBinders,
  collectionMatchesFromComparisons,
  defaultCollectionSettings,
  loadCollectionMatches,
  type CollectionMatches,
  type CollectionSettings,
  useCollectionMode,
} from "./collection-mode.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Compared = Extract<DeckBuildabilityResult, { state: "compared" }>;
const id = (n: number) => `10000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const deckId = id(1);
const binderId = id(3);
const otherDeckId = id(7);

function candidate(pool: number, quantity: number): BuildabilityCandidate {
  return {
    collectionName: `Binder ${pool}`,
    locationKind: "binder",
    state: "eligible",
    reasons: [],
    matchedQuantity: quantity,
    lot: {
      lotId: id(pool + 10),
      collectionId: binderId,
      snapshotId: "authored",
      poolKey: `pool:${pool}`,
      origin: { collectionId: binderId, snapshotId: "authored" },
      oracleId: oracleIdSchema.parse(id(4)),
      printingId: printingIdSchema.parse(id(pool + 30)),
      finish: "nonfoil",
      language: "en",
      quantity,
      freeQuantity: { state: "known", value: quantity },
      proxy: { state: "known", value: false },
    },
  };
}

function entries(marker: string): DeckEntry[] {
  return [
    {
      entryId: deckEntryIdSchema.parse(id(5)),
      board: "mainboard",
      quantity: 2,
      name: `Fixture ${marker}`,
      identity: { state: "known", oracleId: oracleIdSchema.parse(id(4)) },
      printing: { state: "unlocked" },
    },
  ];
}

function comparison(versionId: string, options: Record<string, unknown>): Compared {
  const deckCopy = {
    ...candidate(2, 1),
    collectionName: "Other deck",
    locationKind: "registered-deck" as const,
  };
  const rows = [
    {
      entryId: id(5),
      required: 2,
      candidates: options.useSpecifiedVersions ? [candidate(1, 1)] : [candidate(1, 1), deckCopy],
    },
  ];
  const resultRows = rows.map((row) => ({
    entryId: deckEntryIdSchema.parse(row.entryId),
    state: "shortage" as const,
    requiredQuantity: row.required,
    matchedQuantity: row.candidates.reduce((sum, item) => sum + item.matchedQuantity, 0),
    missingQuantity: 0,
    reasons: [],
    candidates: row.candidates,
  }));
  return {
    state: "compared",
    deckId: deckIdSchema.parse(deckId),
    versionId: deckVersionIdSchema.parse(versionId),
    sourceHeads: [{ collectionId: binderId, activeSnapshotId: "authored" }],
    scopes: [],
    options: options as Compared["options"],
    rows: resultRows,
    requiredQuantity: rows.reduce((sum, row) => sum + row.required, 0),
    matchedQuantity: resultRows.reduce((sum, row) => sum + row.matchedQuantity, 0),
    missingQuantity: 0,
    unknownQuantity: 0,
  };
}

function settingsFor(mask: number): CollectionSettings {
  return {
    includeBasicLands: Boolean(mask & 1),
    useSpecifiedVersions: Boolean(mask & 2),
    lookInOtherDecks: Boolean(mask & 4),
    allowProxies: Boolean(mask & 8),
  };
}

function stubFetch(calls: string[], failOnce = { value: false }) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes("/locations"))
        return Response.json({
          state: "available",
          sourceHeads: [{ collectionId: binderId, activeSnapshotId: "authored" }],
          ownedQuantity: 0,
          binderQuantity: 0,
          registeredQuantity: 0,
          locations: [
            { kind: "binder", id: binderId, displayName: "Binder", quantity: 0, activeSnapshotId: "authored" },
            {
              kind: "registered-deck",
              id: otherDeckId,
              displayName: "Other deck",
              quantity: 0,
              builtVersionId: id(2),
              currentVersionId: id(2),
            },
          ],
        });
      if (failOnce.value) {
        failOnce.value = false;
        return new Response(JSON.stringify({ error: "Authored failure" }), { status: 503 });
      }
      const requested = JSON.parse(new URL(url, "http://fixture").searchParams.get("options")!);
      const versionId = new URL(url, "http://fixture").pathname.split("/")[5]!;
      return Response.json([
        comparison(versionId, { ...requested, useSpecifiedVersions: true }),
        comparison(versionId, { ...requested, useSpecifiedVersions: false }),
      ]);
    }),
  );
}

afterEach(() => vi.unstubAllGlobals());

function Panel({
  deckDocument,
  enabled,
  settings,
}: {
  deckDocument: DeckDocument;
  enabled: boolean;
  settings: CollectionSettings;
}) {
  const state = useCollectionMode(deckDocument, enabled, false, settings);
  return createElement("span", { "data-loaded": state.data ? "yes" : "no" });
}

describe("Collection mode parallel and cached loads", () => {
  it("keeps every combination of the four toggles identical to the direct projection", async () => {
    for (let mask = 0; mask < 16; mask++) {
      const calls: string[] = [];
      stubFetch(calls);
      const settings = settingsFor(mask);
      const versionId = id(100 + mask);
      const options = {
        collectionIds: settings.lookInOtherDecks ? [binderId, otherDeckId] : [binderId],
        boards: ["commander", "companion", "mainboard"],
        includeBasicLands: settings.includeBasicLands,
        useSpecifiedVersions: settings.useSpecifiedVersions,
        lookInOtherDecks: settings.lookInOtherDecks,
        allowProxies: settings.allowProxies,
        languages: null,
      };
      const exact = comparison(versionId, { ...options, useSpecifiedVersions: true });
      const relaxed = settings.useSpecifiedVersions
        ? exact
        : comparison(versionId, { ...options, useSpecifiedVersions: false });
      const expected = collectionMatchesFromComparisons(exact, relaxed);
      const result = await loadCollectionMatches(deckId, versionId, undefined, settings, entries("all"));
      expect(result).toEqual(
        settings.lookInOtherDecks ? { ...expected, binder: collectionMatchesFromBinders(exact, relaxed) } : expected,
      );
      expect(calls.filter((url) => url.includes("/buildability"))).toHaveLength(1);
      expect(calls.filter((url) => url.includes("/buildability")).every((url) => url.includes("pair=1"))).toBe(true);
    }
  });

  it("serves a repeated combination from cache, but refetches a new version, an entry edit and an error", async () => {
    const calls: string[] = [];
    const failOnce = { value: false };
    stubFetch(calls, failOnce);
    const cache = new Map<string, CollectionMatches>();
    const versionId = id(300);
    const fixtureEntries = entries("cache");
    const buildabilityCalls = () => calls.filter((url) => url.includes("/buildability")).length;

    await loadCollectionMatches(deckId, versionId, undefined, defaultCollectionSettings, fixtureEntries, cache);
    expect(buildabilityCalls()).toBe(1);
    expect(calls).toHaveLength(2);
    await loadCollectionMatches(deckId, versionId, undefined, defaultCollectionSettings, fixtureEntries, cache);
    expect(buildabilityCalls()).toBe(1);
    expect(calls).toHaveLength(2);

    const basicLandsOff = { ...defaultCollectionSettings, includeBasicLands: false };
    await loadCollectionMatches(deckId, versionId, undefined, basicLandsOff, fixtureEntries, cache);
    expect(buildabilityCalls()).toBe(2);
    await loadCollectionMatches(deckId, versionId, undefined, defaultCollectionSettings, fixtureEntries, cache);
    expect(buildabilityCalls()).toBe(2);
    expect(calls).toHaveLength(4);

    await loadCollectionMatches(deckId, id(301), undefined, defaultCollectionSettings, fixtureEntries, cache);
    expect(buildabilityCalls()).toBe(3);
    await loadCollectionMatches(deckId, versionId, undefined, defaultCollectionSettings, entries("edited"), cache);
    expect(buildabilityCalls()).toBe(4);

    const errorVersion = id(302);
    failOnce.value = true;
    await expect(
      loadCollectionMatches(
        deckId,
        errorVersion,
        undefined,
        {
          ...defaultCollectionSettings,
          useSpecifiedVersions: true,
        },
        fixtureEntries,
        cache,
      ),
    ).rejects.toThrow("Authored failure");
    await loadCollectionMatches(
      deckId,
      errorVersion,
      undefined,
      {
        ...defaultCollectionSettings,
        useSpecifiedVersions: true,
      },
      fixtureEntries,
      cache,
    );
    expect(buildabilityCalls()).toBe(6);
  });

  it("keeps matches only while the panel stays open on the same deck", async () => {
    const calls: string[] = [];
    stubFetch(calls);
    const versionId = id(400);
    const deckDocument = {
      deckId,
      version: { versionId, entries: entries("panel") },
    } as unknown as DeckDocument;
    const container = globalThis.document.createElement("div");
    globalThis.document.body.append(container);
    const root = createRoot(container);
    const buildabilityCalls = () => calls.filter((url) => url.includes("/buildability")).length;
    const settle = async () => {
      for (let tick = 0; tick < 5; tick++) {
        await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
      }
    };
    const render = async (enabled: boolean, settings: CollectionSettings) => {
      await act(async () => root.render(createElement(Panel, { deckDocument, enabled, settings })));
      await settle();
    };
    try {
      await render(true, defaultCollectionSettings);
      expect(buildabilityCalls()).toBe(1);

      await render(true, { ...defaultCollectionSettings, includeBasicLands: false });
      expect(buildabilityCalls()).toBe(2);

      // Toggling back inside the open panel reuses the cached match.
      await render(true, defaultCollectionSettings);
      expect(buildabilityCalls()).toBe(2);

      // Turning Collection mode off discards the cache, so opening it again refetches.
      await render(false, defaultCollectionSettings);
      await render(true, defaultCollectionSettings);
      expect(buildabilityCalls()).toBe(3);
    } finally {
      await act(async () => root.unmount());
      container.remove();
    }
  });
});
