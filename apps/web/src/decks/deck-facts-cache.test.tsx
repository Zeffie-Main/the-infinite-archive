// @vitest-environment happy-dom
import {
  type CatalogReviewBinding,
  type DeckEntry,
  deckDocumentSchema,
  deckEntrySchema,
  deckSummarySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "../decks.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const version1 = "20000000-0000-4000-8000-000000000001";
const version2 = "20000000-0000-4000-8000-000000000002";
const entryA = "30000000-0000-4000-8000-000000000001";
const entryB = "30000000-0000-4000-8000-000000000002";
const oracleA = "40000000-0000-4000-8000-000000000001";
const oracleB = "40000000-0000-4000-8000-000000000002";
const printingA = "50000000-0000-4000-8000-000000000001";
const printingB = "50000000-0000-4000-8000-000000000002";
const unknown = { state: "unknown", reason: "not-provided" } as const;
const review: CatalogReviewBinding = {
  version: 1,
  storeId: "70000000-0000-4000-8000-000000000001",
  generationId: "70000000-0000-4000-8000-000000000002",
  dependencySetId: "a".repeat(64),
  activationSequence: "1",
  referenceEpoch: "1",
  gateRevision: "1",
  sourceSnapshotId: "70000000-0000-4000-8000-000000000003",
};

function entry(entryId: string, name: string, oracleId: string, quantity = 1): DeckEntry {
  return deckEntrySchema.parse({
    entryId,
    name,
    board: "mainboard",
    quantity,
    identity: { state: "known", oracleId },
    printing: { state: "unlocked" },
  });
}

const deck = deckDocumentSchema.parse({
  schemaVersion: 1,
  deckId,
  createdAt: "2026-12-10T00:00:00Z",
  version: {
    versionId: version1,
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-12-10T00:00:00Z",
    title: "Facts cache",
    format: "commander-paper-multiplayer",
    notes: "",
    entries: [entry(entryA, "Card A", oracleA), entry(entryB, "Card B", oracleB)],
    preferences: {
      schemaVersion: 1,
      budget: unknown,
      collectionMode: unknown,
      availability: unknown,
      strategy: unknown,
      normalizedStrategyTags: unknown,
      powerIntent: unknown,
      complexity: unknown,
      proxies: unknown,
      infiniteCombos: unknown,
      tutors: unknown,
      reservedList: unknown,
      protectedCards: [],
      dislikedCards: [],
      printingChoices: {
        gameMedium: "paper",
        preferredLanguages: unknown,
        allowedFinishes: unknown,
        conditions: unknown,
      },
      socialPolicy: neutralSocialPolicy(),
    },
  },
});

const nextDeck = deckDocumentSchema.parse({
  ...deck,
  version: {
    ...deck.version,
    versionId: version2,
    revision: 2,
    previousVersionId: version1,
    title: "Facts cache revised",
  },
});

const summary = deckSummarySchema.parse({
  deckId,
  createdAt: "2026-12-10T00:00:00Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId: version1,
  revision: 1,
  title: "Facts cache",
  entryCount: 2,
  commanderColors: [],
  commanderColorState: "none",
  artwork: null,
  registered: false,
});

const printingFor: Record<string, string> = { [oracleA]: printingA, [oracleB]: printingB };
const maxedDeck = deckDocumentSchema.parse({
  ...deck,
  version: { ...deck.version, entries: [entry(entryA, "Card A", oracleA, 10_000), entry(entryB, "Card B", oracleB)] },
});
const cardASearchMatch = {
  oracleId: oracleA,
  canonicalName: "Card A",
  matchedName: "Card A",
  matchKind: "primary",
  sourceSnapshotId: review.sourceSnapshotId,
  defaultFinish: "nonfoil",
  preview: { printingId: printingA, faceIndex: -1, setCode: "TST" },
};

function factsFor(versionId: string, entries: readonly DeckEntry[]) {
  return {
    versionId,
    priceSummary: { state: "unavailable", currency: "USD", pricedQuantity: 0, totalQuantity: entries.length },
    facts: entries.map((item) => ({
      entryId: item.entryId,
      manaValue: unknown,
      type: unknown,
      colors: unknown,
      rarity: unknown,
      set: unknown,
      manaCost: unknown,
      art: {
        state: "known",
        printingId: printingFor[item.identity.state === "known" ? item.identity.oracleId : ""]!,
        faceIndex: 0,
        setCode: "TST",
        collectorNumber: "1",
        rarity: unknown,
        previewKind: "assigned",
        smallImage: false,
      },
    })),
  };
}

describe("deck facts requests", () => {
  let container: HTMLDivElement;
  let root: Root;
  let factsRequests: string[];
  let versionsRequests: string[];
  let documentPending: boolean;
  let resolveDocument: ((value: Response) => void) | undefined;

  beforeEach(() => {
    factsRequests = [];
    versionsRequests = [];
    documentPending = false;
    resolveDocument = undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const url = new URL(path, "http://127.0.0.1");
        if (url.pathname === "/api/decks" && !init?.method)
          return Response.json({ decks: [summary], catalogReview: review });
        if (url.pathname === `/api/decks/${deckId}` && !init?.method) {
          documentPending = true;
          return new Promise<Response>((resolve) => {
            resolveDocument = resolve;
          });
        }
        if (url.pathname === `/api/decks/${deckId}/versions` && !init?.method)
          return Response.json({
            versions: [
              {
                versionId: version1,
                revision: 1,
                previousVersionId: null,
                createdAt: deck.version.createdAt,
                title: deck.version.title,
                active: true,
              },
              {
                versionId: version2,
                revision: 2,
                previousVersionId: version1,
                createdAt: deck.version.createdAt,
                title: nextDeck.version.title,
                active: false,
              },
            ],
          });
        if (url.pathname === `/api/decks/${deckId}/versions/${version1}` && !init?.method)
          return Response.json({ document: deck, catalogReview: review });
        if (url.pathname === `/api/decks/${deckId}/versions/${version2}` && !init?.method) {
          versionsRequests.push(version2);
          return Response.json({ document: nextDeck, catalogReview: review });
        }
        if (url.pathname.endsWith("/facts")) {
          const requested = url.pathname.split("/")[5]!;
          factsRequests.push(requested);
          return Response.json(
            factsFor(requested, requested === version2 ? nextDeck.version.entries : deck.version.entries),
          );
        }
        if (url.pathname.startsWith("/api/set-symbols/")) return new Response(null, { status: 204 });
        if (url.pathname === "/api/cards/search")
          return Response.json({ query: url.searchParams.get("q") ?? "", matches: [cardASearchMatch] });
        if (url.pathname === "/api/cards/printings")
          return Response.json({ state: "unresolved", reason: "printing-not-found" });
        return new Response("{}", { status: 500 });
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    vi.unstubAllGlobals();
  });

  const settle = async (times = 10) => {
    for (let index = 0; index < times; index++)
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  const art = () => container.querySelectorAll(".deck-entry-thumbnail img").length;
  const openBuildColumns = async () => {
    const button = container.querySelector<HTMLButtonElement>(".deck-build-toggle");
    if (!button || button.disabled) throw new Error("Build mode unavailable");
    await act(async () => button.click());
    const view = container.querySelector<HTMLSelectElement>(".build-toolbar select");
    if (!view) throw new Error("Build view picker missing");
    await act(async () => {
      view.value = "columns";
      view.dispatchEvent(new Event("change", { bubbles: true }));
    });
  };

  it("requests facts in parallel with the document and refetches when the version changes", async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    await settle();

    // The directory list knows the active version, so facts start while the document is pending.
    expect(documentPending).toBe(true);
    expect(factsRequests).toEqual([version1]);

    await act(async () => resolveDocument?.(Response.json({ document: deck, catalogReview: review })));
    await settle();
    // The document described the same version and review, so the early response is reused.
    expect(factsRequests).toEqual([version1]);
    await openBuildColumns();
    await settle();
    expect(art()).toBe(2);

    const select = container.querySelector<HTMLSelectElement>("#deck-version-history");
    if (!select) throw new Error("Version history is unavailable");
    await act(async () => {
      select.value = version2;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    expect(versionsRequests).toEqual([version2]);
    expect(factsRequests).toEqual([version1, version2]);
  });

  const searchCardA = async () => {
    const input = container.querySelector<HTMLInputElement>("#deck-card-search");
    if (!input) throw new Error("Card search is unavailable");
    await act(async () => input.focus());
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!setter) throw new Error("missing input value setter");
    await act(async () => {
      setter.call(input, "Card A");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 250)));
    const result = container.querySelector<HTMLButtonElement>(".deck-construction-results button");
    if (!result) throw new Error("Card search result missing");
    await act(async () => result.click());
    await settle();
  };
  const cardARows = () =>
    [...container.querySelectorAll<HTMLElement>(".deck-entry-row")].filter((item) =>
      item.textContent?.includes("Card A"),
    );

  it("raises a card already on the mainboard and Undo restores its old quantity", async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    await settle();
    await act(async () => resolveDocument?.(Response.json({ document: deck, catalogReview: review })));
    await settle();
    await openBuildColumns();
    await settle();
    expect(cardARows()).toHaveLength(1);

    await searchCardA();

    expect(cardARows()).toHaveLength(1);
    expect(cardARows()[0]?.querySelector(".deck-entry-live-quantity")?.textContent).toBe("2");
    expect(container.querySelector(".deck-undo-toast")?.textContent).toContain(
      "Card A already exists, increased its quantity by 1",
    );
    const undo = container.querySelector<HTMLButtonElement>('button[aria-label="Undo deck change"]');
    if (!undo) throw new Error("Undo is unavailable");
    await act(async () => undo.click());
    await settle();
    expect(cardARows()).toHaveLength(1);
    expect(cardARows()[0]?.querySelector(".deck-entry-live-quantity")?.textContent).toBe("1");
  });

  it("refuses to raise a card past 10,000 copies", async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    await settle();
    await act(async () => resolveDocument?.(Response.json({ document: maxedDeck, catalogReview: review })));
    await settle();
    await openBuildColumns();
    await settle();

    await searchCardA();

    expect(cardARows()).toHaveLength(1);
    expect(cardARows()[0]?.querySelector(".deck-entry-live-quantity")?.textContent).toBe("10000");
    expect(container.querySelector(".deck-message")?.textContent).toContain("Quantity must be between 1 and 10,000.");
  });
});
