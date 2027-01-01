// @vitest-environment happy-dom
import { deckDocumentSchema, deckSummarySchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "./decks-screen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const unknown = { state: "unknown", reason: "not-provided" };
const deck = {
  deckId: "10000000-0000-4000-8000-000000000001",
  versionId: "20000000-0000-4000-8000-000000000001",
  title: "Deck A",
};

const deckDocument = deckDocumentSchema.parse({
  schemaVersion: 1,
  deckId: deck.deckId,
  createdAt: "2026-10-08T00:00:00Z",
  version: {
    versionId: deck.versionId,
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-10-08T00:00:00Z",
    title: deck.title,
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

const summary = deckSummarySchema.parse({
  deckId: deck.deckId,
  createdAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId: deck.versionId,
  revision: 1,
  title: deck.title,
  entryCount: 0,
  commanderColors: [],
  commanderColorState: "none",
  artwork: null,
  registered: false,
});

describe("deck build/register header", () => {
  let container: HTMLDivElement;
  let root: Root;
  let directoryDecks: (typeof summary)[];

  beforeEach(() => {
    directoryDecks = [summary];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const url = new URL(path, "http://127.0.0.1");
        if (url.pathname === "/api/decks" && !init?.method) return Response.json({ decks: directoryDecks });
        if (url.pathname === `/api/decks/${deck.deckId}` && !init?.method)
          return Response.json({ document: deckDocument });
        if (url.pathname === `/api/decks/${deck.deckId}/versions` && !init?.method)
          return Response.json({
            versions: [
              {
                versionId: deck.versionId,
                revision: 1,
                previousVersionId: null,
                createdAt: "2026-10-08T00:00:00Z",
                title: deck.title,
                active: true,
              },
            ],
          });
        if (url.pathname.endsWith("/registered")) return Response.json({ state: "available", registration: null });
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
  const menu = () => container.querySelector(".deck-actions-menu");
  const pencil = () => container.querySelector('button[aria-label="Edit deck name"]');

  it("keeps deck actions and rename in plain Collection mode (only the Build/Update review hides them)", async () => {
    await act(async () => root.render(<DecksScreen deckId={deck.deckId} writeToken="t" />));
    for (let attempt = 0; attempt < 10; attempt++) await settle();
    expect(menu()).not.toBeNull();
    expect(pencil()).not.toBeNull();

    const toggle = container.querySelector<HTMLButtonElement>('button[aria-label="Collection"]');
    if (!toggle) throw new Error("Collection toggle missing");
    await act(async () => toggle.click());
    for (let attempt = 0; attempt < 5; attempt++) await settle();
    expect(toggle.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector('[aria-label="Collection mode"]')).not.toBeNull();
    expect(menu()).not.toBeNull();
    expect(pencil()).not.toBeNull();

    await act(async () => toggle.click());
    for (let attempt = 0; attempt < 5; attempt++) await settle();
    expect(toggle.getAttribute("aria-pressed")).toBe("false");
    expect(menu()).not.toBeNull();
    expect(pencil()).not.toBeNull();
  });

  const libraryStates = [
    { name: "empty library", decks: [] as (typeof summary)[] },
    { name: "existing decks", decks: [summary] },
  ];

  it.each(libraryStates)(
    "disables deck library Create and Import while first-run card data is required ($name)",
    async ({ decks }) => {
      directoryDecks = decks;
      window.location.hash = "#decks";
      await act(async () => root.render(<DecksScreen writeToken="t" catalogRequired />));
      for (let attempt = 0; attempt < 10; attempt++) await settle();
      const create = container.querySelector<HTMLButtonElement>(".deck-create-trigger");
      const importButton = container.querySelector<HTMLButtonElement>(".deck-import-trigger");
      expect(create?.disabled).toBe(true);
      expect(importButton?.disabled).toBe(true);
      expect(create?.getAttribute("title")).toBe("Download card data first");
      expect(importButton?.getAttribute("title")).toBe("Download card data first");
      if (decks.length > 0) expect(create?.getAttribute("aria-label")).toBe("Create new deck");
      const tabs = [...container.querySelectorAll<HTMLButtonElement>('.page-tabs [role="tab"]')];
      expect(tabs.map((tab) => tab.textContent)).toEqual(["My decks", "Explore"]);
      expect(tabs.every((tab) => !tab.disabled)).toBe(true);
    },
  );

  it.each(libraryStates)(
    "keeps deck library Create and Import enabled without first-run card data restriction ($name)",
    async ({ decks }) => {
      directoryDecks = decks;
      window.location.hash = "#decks";
      await act(async () => root.render(<DecksScreen writeToken="t" />));
      for (let attempt = 0; attempt < 10; attempt++) await settle();
      const create = container.querySelector<HTMLButtonElement>(".deck-create-trigger");
      const importButton = container.querySelector<HTMLButtonElement>(".deck-import-trigger");
      expect(create?.disabled).toBe(false);
      expect(importButton?.disabled).toBe(false);
      expect(create?.getAttribute("title")).toBe(decks.length > 0 ? "Create new deck" : null);
      expect(importButton?.hasAttribute("title")).toBe(false);
    },
  );

  it("puts the ? shortcuts button last in the Build bar, not in the header toolbar", async () => {
    await act(async () => root.render(<DecksScreen deckId={deck.deckId} writeToken="t" />));
    for (let attempt = 0; attempt < 10; attempt++) await settle();
    const build = container.querySelector<HTMLButtonElement>('button[aria-label="Build mode"]');
    if (!build) throw new Error("Build mode toggle missing");
    await act(async () => build.click());
    for (let attempt = 0; attempt < 10; attempt++) await settle();

    const bar = container.querySelector(".build-bar");
    if (!bar) throw new Error("Build bar missing");
    const help = bar.querySelector<HTMLButtonElement>('button[aria-label="Keyboard shortcuts"]');
    expect(help).not.toBeNull();
    expect(help?.textContent).toBe("?");
    // Collection and its "?" are the bar's own last group, and the "?" is its last control.
    expect(bar.lastElementChild?.className).toContain("build-bar-tail");
    expect(bar.lastElementChild?.lastElementChild).toBe(help);
    expect(container.querySelector('.decks-actions [aria-label="Keyboard shortcuts"]')).toBeNull();
    expect(container.querySelector(".decks-actions .deck-keys-trigger")).toBeNull();
  });
});
