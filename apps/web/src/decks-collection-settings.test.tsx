// @vitest-environment happy-dom
import {
  type BuildabilityOptions,
  type DeckDocument,
  deckDocumentSchema,
  deckSummarySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CollectionMatches, CollectionPanel, defaultCollectionSettings } from "./decks/collection-mode.js";
import { DecksScreen } from "./decks.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unknown = { state: "unknown", reason: "not-provided" };
const decks = [
  {
    deckId: "10000000-0000-4000-8000-000000000001",
    versionId: "20000000-0000-4000-8000-000000000001",
    title: "Deck A",
  },
  {
    deckId: "10000000-0000-4000-8000-000000000002",
    versionId: "20000000-0000-4000-8000-000000000002",
    title: "Deck B",
  },
];

function deckDocument({ deckId, versionId, title }: (typeof decks)[number]): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-10-08T00:00:00Z",
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-10-08T00:00:00Z",
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries: [],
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

const summaries = decks.map(({ deckId, versionId, title }) =>
  deckSummarySchema.parse({
    deckId,
    createdAt: "2026-10-08T00:00:00Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId,
    revision: 1,
    title,
    entryCount: 0,
    commanderColors: [],
    commanderColorState: "none",
    artwork: null,
    registered: false,
  }),
);

const buildabilityOptions: BuildabilityOptions = {
  collectionIds: [],
  boards: ["mainboard"],
  includeBasicLands: true,
  useSpecifiedVersions: false,
  lookInOtherDecks: false,
  allowProxies: false,
  languages: null,
};

function matches(total: number, rows: CollectionMatches["rows"] = []): CollectionMatches {
  return {
    options: buildabilityOptions,
    selections: [],
    rows,
    assignments: [],
    total,
    matched: rows.reduce((sum, row) => sum + row.matchedQuantity, 0),
  };
}

const oneMatchedRow: CollectionMatches["rows"] = [
  { entryId: "entry-1", requiredQuantity: 1, matchedQuantity: 1, otherPrinting: false, collections: ["Binder"] },
];

describe("deck Collection panel switches", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const url = new URL(path, "http://127.0.0.1");
        if (url.pathname === "/api/decks" && !init?.method) return Response.json({ decks: summaries });
        const deck = decks.find(({ deckId }) => url.pathname === `/api/decks/${deckId}`);
        if (deck && !init?.method) return Response.json({ document: deckDocument(deck) });
        const versions = decks.find(({ deckId }) => url.pathname === `/api/decks/${deckId}/versions`);
        if (versions && !init?.method)
          return Response.json({
            versions: [
              {
                versionId: versions.versionId,
                revision: 1,
                previousVersionId: null,
                createdAt: "2026-10-08T00:00:00Z",
                title: versions.title,
                active: true,
              },
            ],
          });
        if (url.pathname.endsWith("/registered")) return Response.json({ state: "available", registration: null });
        // The panel keeps its switches while the comparison is unavailable.
        if (url.pathname === "/api/physical/locations") return Response.json({ state: "unavailable" });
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

  const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const panel = () => container.querySelector<HTMLElement>('[aria-label="Collection mode"]');
  const switchFor = (name: string) =>
    [...container.querySelectorAll<HTMLLabelElement>("label.deck-collection-row")]
      .find((label) => label.textContent?.startsWith(name))
      ?.querySelector<HTMLInputElement>('input[role="switch"]');
  const collectionOnlyToggle = () =>
    container.querySelector<HTMLButtonElement>('button[aria-label="Search only cards in my collection"]');
  const registerButton = () => container.querySelector<HTMLButtonElement>(".deck-collection-panel > .primary-button");
  const statusMessage = () => container.querySelector<HTMLElement>('[role="status"]');

  async function renderPanel(overrides: Partial<Parameters<typeof CollectionPanel>[0]> = {}) {
    const onSettings = vi.fn();
    await act(async () =>
      root.render(
        <CollectionPanel
          pending={false}
          retry={() => {}}
          onRegister={() => {}}
          settings={defaultCollectionSettings}
          onSettings={onSettings}
          {...overrides}
        />,
      ),
    );
    return { onSettings };
  }

  async function openCollection(index: number) {
    await act(async () => root.render(<DecksScreen deckId={decks[index]!.deckId} writeToken="t" />));
    for (let attempt = 0; attempt < 10; attempt++) await settle();
    const builder = container.querySelector<HTMLButtonElement>(".deck-build-toggle");
    if (!builder || builder.disabled) throw new Error("Build mode unavailable");
    await act(async () => builder.click());
    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Collection"]');
    if (!toggle) throw new Error("Collection toggle missing");
    await act(async () => toggle.click());
    for (let attempt = 0; attempt < 5; attempt++) await settle();
    if (!panel()) throw new Error("Collection panel missing");
  }

  it("shows the defaults in every deck instead of carrying deck A's choices over", async () => {
    await openCollection(0);
    // The search-only filter lives with the add-card input now, not in the Collection box.
    expect(panel()?.textContent).not.toContain("Search only cards in my collection");
    expect(switchFor("Search only cards in my collection")).toBeUndefined();
    expect(switchFor("Basic lands")?.checked).toBe(true);
    expect(switchFor("Allow proxies")?.checked).toBe(false);
    await act(async () => switchFor("Basic lands")?.click());
    await act(async () => switchFor("Allow proxies")?.click());
    await act(async () => collectionOnlyToggle()?.click());
    expect(switchFor("Basic lands")?.checked).toBe(false);
    expect(switchFor("Allow proxies")?.checked).toBe(true);
    expect(collectionOnlyToggle()?.getAttribute("aria-pressed")).toBe("true");

    await openCollection(1);
    expect(switchFor("Basic lands")?.checked).toBe(true);
    expect(switchFor("Use specified versions")?.checked).toBe(false);
    expect(switchFor("Look in other decks")?.checked).toBe(false);
    expect(switchFor("Allow proxies")?.checked).toBe(false);
    expect(collectionOnlyToggle()?.getAttribute("aria-pressed")).toBe("false");

    await openCollection(0);
    expect(switchFor("Basic lands")?.checked).toBe(true);
    expect(switchFor("Allow proxies")?.checked).toBe(false);
    expect(collectionOnlyToggle()?.getAttribute("aria-pressed")).toBe("false");
  });

  it("shows an empty deck and keeps the Register action unavailable", async () => {
    await renderPanel({ data: matches(0) });
    expect(statusMessage()?.textContent).toContain("This deck has no cards to compare.");
    expect(statusMessage()?.className).not.toContain("deck-visually-hidden");
    expect(registerButton()?.disabled).toBe(true);
  });

  it("keeps the rules usable while the collection comparison loads", async () => {
    const { onSettings } = await renderPanel();
    expect(statusMessage()?.textContent).toContain("Checking your collection…");
    expect(registerButton()?.disabled).toBe(true);
    expect(switchFor("Basic lands")?.disabled).toBe(false);
    await act(async () => switchFor("Basic lands")?.click());
    expect(onSettings).toHaveBeenCalledWith(expect.objectContaining({ includeBasicLands: false }));
  });

  it("keeps Register unavailable while stale results reload, without announcing them as current", async () => {
    await renderPanel({ data: matches(1, oneMatchedRow), loading: true });
    expect(statusMessage()?.textContent).toContain("Checking your collection…");
    expect(statusMessage()?.textContent).not.toContain("copies available");
    expect(registerButton()?.disabled).toBe(true);
    expect(registerButton()?.getAttribute("aria-describedby")).toBe("deck-collection-state");
    expect(switchFor("Basic lands")?.disabled).toBe(false);
  });

  it("keeps a comparison error visible and never enables Register from stale data", async () => {
    await renderPanel({ data: matches(1, oneMatchedRow), error: "Collection comparison failed." });
    expect(container.querySelector('[role="alert"]')?.textContent).toContain("Collection comparison failed.");
    expect(registerButton()?.disabled).toBe(true);
    expect(switchFor("Allow proxies")?.disabled).toBe(false);
  });

  it("shows when the rules consider none of the deck's cards", async () => {
    await renderPanel({
      data: matches(0, [
        { entryId: "entry-1", requiredQuantity: 0, matchedQuantity: 0, otherPrinting: false, collections: [] },
      ]),
    });
    expect(statusMessage()?.textContent).toContain("No deck cards are considered by these collection rules.");
    expect(registerButton()?.disabled).toBe(true);
  });

  it("disables the rules with a visible reason while deck edits are pending", async () => {
    await renderPanel({ data: matches(1, oneMatchedRow), pending: true });
    expect(statusMessage()?.textContent).toContain("Deck changes are pending; collection rules are unavailable.");
    expect(switchFor("Basic lands")?.disabled).toBe(true);
    expect(switchFor("Basic lands")?.getAttribute("aria-describedby")).toBe("deck-collection-state");
    expect(registerButton()?.disabled).toBe(true);
  });
});
