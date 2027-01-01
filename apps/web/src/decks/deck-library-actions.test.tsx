// @vitest-environment happy-dom
import {
  type CatalogReviewBinding,
  deckDocumentSchema,
  deckSummarySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "../decks.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const versionId = "20000000-0000-4000-8000-000000000001";
const copyId = "10000000-0000-4000-8000-000000000002";
const copyVersionId = "20000000-0000-4000-8000-000000000002";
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

function makeDocument(id: string, idVersion: string, title: string) {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: id,
    createdAt: "2026-12-10T00:00:00Z",
    version: {
      versionId: idVersion,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-12-10T00:00:00Z",
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries: [],
      tokens: [],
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
}

function summaryFor(document: ReturnType<typeof makeDocument>) {
  return deckSummarySchema.parse({
    deckId: document.deckId,
    createdAt: document.createdAt,
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId: document.version.versionId,
    revision: document.version.revision,
    title: document.version.title,
    entryCount: document.version.entries.length,
    format: document.version.format,
    commanderColors: [],
    commanderColorState: "none",
    artwork: null,
    registered: false,
  });
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json({ decks: [] })),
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

const settle = async (times = 12) => {
  for (let index = 0; index < times; index++)
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
};

function tileLibrary(overrides: {
  duplicateFailure?: string | null;
  holdDuplicate?: () => { promise: Promise<void>; release: () => void };
}) {
  const originalDocument = makeDocument(deckId, versionId, "Alpha Deck");
  let decks = [summaryFor(originalDocument)];
  const requests: Array<{
    token: string | null;
    body: { expectedCatalogReview?: unknown };
  }> = [];
  let release: (() => void) | undefined;
  let hold: Promise<void> | undefined;
  if (overrides.holdDuplicate) {
    const held = overrides.holdDuplicate();
    hold = held.promise;
    release = held.release;
  }
  vi.stubGlobal(
    "fetch",
    vi.fn(async (path: string, init?: RequestInit) => {
      const url = new URL(path, "http://127.0.0.1");
      const method = init?.method ?? "GET";
      if (url.pathname === "/api/decks" && method === "GET") {
        return Response.json({ decks, catalogReview: review });
      }
      if (url.pathname === `/api/decks/${deckId}/duplicate` && method === "POST") {
        requests.push({
          token: (init?.headers as Record<string, string> | undefined)?.["x-mtg-tool-write-token"] ?? null,
          body: JSON.parse((init?.body as string) ?? "{}") as { expectedCatalogReview?: unknown },
        });
        if (hold) await hold;
        if (overrides.duplicateFailure) return Response.json({ error: overrides.duplicateFailure }, { status: 409 });
        const copy = makeDocument(copyId, copyVersionId, "Copy of Alpha Deck");
        decks = [...decks, summaryFor(copy)];
        return Response.json({ document: copy, catalogReview: review });
      }
      return Response.json({ decks: [] });
    }),
  );
  return { requests, release };
}

describe("the Deck actions button", () => {
  it("opens the deck menu with Export all, and Escape gives focus back", async () => {
    await act(async () =>
      root.render(<DecksScreen deckId="" writeToken="t" onBackToDecks={() => {}} onOpenDeck={() => {}} />),
    );
    const trigger = container.querySelector<HTMLButtonElement>('button[aria-label="Deck actions"]')!;
    await act(async () => {
      trigger.focus();
      trigger.click();
    });
    const menu = document.querySelector('[role="menu"]')!;
    expect([...menu.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
      "New deck",
      "Import",
      "Export all",
      "Plan decks together",
    ]);
    const planItem = menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[3]!;
    expect(planItem.getAttribute("aria-disabled")).toBe("true");
    expect(planItem.title).toBe("You need two decks that are not registered yet");
    await act(async () => void menu.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });

  it("opens the tile menu in order and duplicates the deck, showing the copy and a saved-title notice on the list", async () => {
    const { requests } = tileLibrary({});
    const onOpenDeck = vi.fn();
    await act(async () =>
      root.render(<DecksScreen deckId="" writeToken="t" onBackToDecks={() => {}} onOpenDeck={onOpenDeck} />),
    );
    await settle();
    const dots = container.querySelector<HTMLButtonElement>('button[aria-label="Alpha Deck options"]')!;
    await act(async () => dots.click());
    const items = [...container.querySelectorAll<HTMLButtonElement>('[role="menu"] [role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual([
      "Edit",
      "Open with Builder",
      "Duplicate",
      "Export",
      "Delete",
    ]);
    await act(async () => items[2]!.click());
    await settle();
    expect(requests).toEqual([{ token: "t", body: { expectedCatalogReview: review } }]);
    expect(container.querySelectorAll(".deck-tile")).toHaveLength(2);
    expect(container.textContent).toContain("Alpha Deck");
    expect(container.textContent).toContain("Copy of Alpha Deck");
    expect(container.querySelector(".deck-action-notice")?.textContent).toBe("Made “Copy of Alpha Deck”.");
    expect(document.activeElement).toBe(dots);
    expect(container.querySelector(".deck-library")).not.toBeNull();
    expect(onOpenDeck).not.toHaveBeenCalled();
  });

  it("sends one Duplicate request for a double click and still shows the copy", async () => {
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { requests } = tileLibrary({
      holdDuplicate: () => ({ promise: held, release }),
    });
    await act(async () =>
      root.render(<DecksScreen deckId="" writeToken="t" onBackToDecks={() => {}} onOpenDeck={() => {}} />),
    );
    await settle();
    const dots = container.querySelector<HTMLButtonElement>('button[aria-label="Alpha Deck options"]')!;
    await act(async () => dots.click());
    const duplicate = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Duplicate",
    )!;
    await act(async () => {
      duplicate.click();
      duplicate.click();
    });
    expect(requests).toHaveLength(1);
    await act(async () => release());
    await settle();
    expect(requests).toHaveLength(1);
    expect(container.querySelectorAll(".deck-tile")).toHaveLength(2);
    expect(container.querySelector(".deck-action-notice")?.textContent).toBe("Made “Copy of Alpha Deck”.");
  });

  it("shows a failed tile Duplicate in the failed-delete message place", async () => {
    const { requests } = tileLibrary({ duplicateFailure: "Could not copy the deck." });
    await act(async () =>
      root.render(<DecksScreen deckId="" writeToken="t" onBackToDecks={() => {}} onOpenDeck={() => {}} />),
    );
    await settle();
    const dots = container.querySelector<HTMLButtonElement>('button[aria-label="Alpha Deck options"]')!;
    await act(async () => dots.click());
    const duplicate = [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Duplicate",
    )!;
    await act(async () => duplicate.click());
    await settle();
    expect(requests).toHaveLength(1);
    expect(container.querySelector(".deck-message")?.textContent).toContain("Could not copy the deck.");
    expect(container.querySelector(".deck-action-notice")).toBeNull();
    expect(container.querySelectorAll(".deck-tile")).toHaveLength(1);
  });
});
