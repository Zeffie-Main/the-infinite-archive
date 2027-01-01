// @vitest-environment happy-dom
import {
  type CatalogReviewBinding,
  type DeckDocument,
  deckDocumentSchema,
  deckEntrySchema,
  type DeckSummary,
  deckSummarySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DecksScreenProps } from "./deck-screen-types.js";
import { DecksScreen } from "./decks-screen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const version1 = "20000000-0000-4000-8000-000000000001";
const olderVersion = "20000000-0000-4000-8000-000000000009";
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

const entryId = (number: number) => `30000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const oracleId = (number: number) => `40000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const printingId = (number: number) => `50000000-0000-4000-8000-${String(number).padStart(12, "0")}`;

const fixtureEntries = () => [
  deckEntrySchema.parse({
    entryId: entryId(1),
    name: "Fixture Card 01",
    board: "mainboard",
    quantity: 3,
    identity: { state: "known", oracleId: oracleId(1) },
    printing: { state: "printing", printingId: printingId(1), finish: { state: "exact", value: "foil" } },
  }),
  deckEntrySchema.parse({
    entryId: entryId(2),
    name: "Fixture Card 02",
    board: "mainboard",
    quantity: 2,
    identity: { state: "known", oracleId: oracleId(2) },
    printing: { state: "printing", printingId: printingId(2), finish: { state: "exact", value: "nonfoil" } },
  }),
  deckEntrySchema.parse({
    entryId: entryId(3),
    name: "Fixture Card 03",
    board: "mainboard",
    quantity: 1,
    identity: { state: "known", oracleId: oracleId(3) },
    printing: { state: "printing", printingId: printingId(3), finish: { state: "exact", value: "foil" } },
  }),
];

function makeDeck(versionId: string, title: string, entries = fixtureEntries()): DeckDocument {
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId,
    createdAt: "2026-12-10T00:00:00Z",
    version: {
      versionId,
      revision: 1,
      previousVersionId: null,
      createdAt: "2026-12-10T00:00:00Z",
      title,
      format: "commander-paper-multiplayer",
      notes: "",
      entries,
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

function summaryFor(document: DeckDocument): DeckSummary {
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

describe("normal deck view multi-select", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: DeckDocument;
  let history: DeckDocument[];
  let versionSaves: Array<{ expectedActiveVersionId: string; entries: DeckDocument["version"]["entries"] }>;
  let onOpenCard: ReturnType<typeof vi.fn<NonNullable<DecksScreenProps["onOpenCard"]>>>;

  beforeEach(() => {
    store = makeDeck(version1, "Deck A");
    history = [store];
    versionSaves = [];
    onOpenCard = vi.fn<NonNullable<DecksScreenProps["onOpenCard"]>>();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const url = new URL(path, "http://127.0.0.1");
        const method = init?.method ?? "GET";
        if (url.pathname === "/api/decks" && method === "GET")
          return Response.json({ decks: [summaryFor(store)], catalogReview: review });
        if (url.pathname === `/api/decks/${deckId}` && method === "GET")
          return Response.json({ document: store, catalogReview: review });
        if (url.pathname === `/api/decks/${deckId}/registered` && method === "GET")
          return Response.json({ state: "available", registration: null });
        if (url.pathname === "/api/physical/locations") return Response.json({ state: "unavailable" });
        if (url.pathname === "/api/cards/deck-tokens") return Response.json({ tokens: [] });
        if (url.pathname === `/api/decks/${deckId}/versions` && method === "GET")
          return Response.json({
            versions: [...history].reverse().map((document) => ({
              versionId: document.version.versionId,
              revision: document.version.revision,
              previousVersionId: document.version.previousVersionId,
              createdAt: document.version.createdAt,
              title: document.version.title,
              active: document.version.versionId === store.version.versionId,
            })),
          });
        if (url.pathname === `/api/decks/${deckId}/versions` && method === "POST") {
          const body = JSON.parse(init?.body as string) as {
            expectedActiveVersionId: string;
            document: DeckDocument;
          };
          if (body.expectedActiveVersionId !== store.version.versionId)
            return Response.json({ error: "Stale head" }, { status: 409 });
          versionSaves.push({
            expectedActiveVersionId: body.expectedActiveVersionId,
            entries: body.document.version.entries,
          });
          const next = deckDocumentSchema.parse(body.document);
          history.push(next);
          store = next;
          return Response.json({ document: store, catalogReview: review });
        }
        const versionMatch = /^\/api\/decks\/[^/]+\/versions\/([^/]+)$/.exec(url.pathname);
        if (versionMatch && method === "GET") {
          const found = history.find((document) => document.version.versionId === decodeURIComponent(versionMatch[1]!));
          if (found) return Response.json({ document: found, catalogReview: review });
          return new Response("{}", { status: 404 });
        }
        if (url.pathname.endsWith("/facts")) return new Promise<Response>(() => {});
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
    localStorage.clear();
  });

  const settle = async (times = 12) => {
    for (let index = 0; index < times; index++)
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  };
  const click = async (element: HTMLElement) => {
    await act(async () => element.click());
    await settle();
  };
  const waitForSaves = async (count: number) => {
    for (let index = 0; index < 40 && versionSaves.length < count; index++)
      await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 25)));
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 500)));
    await settle();
  };
  const render = async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" onOpenCard={onOpenCard} />));
    await settle();
  };
  const buttonNamed = (name: string) =>
    [...container.querySelectorAll<HTMLButtonElement>("button")].find((item) => item.textContent?.trim() === name);
  const selectToggle = () => buttonNamed("Select")!;
  const bar = () => container.querySelector<HTMLElement>('[role="region"][aria-label="Selection actions"]');
  const box = (name: string) => container.querySelector<HTMLInputElement>(`input[aria-label="Select ${name}"]`)!;
  const selectValue = async (element: HTMLSelectElement, value: string) => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(element, value);
    await act(async () => element.dispatchEvent(new Event("change", { bubbles: true })));
    await settle();
  };
  const barSelect = (labelText: string) => {
    const label = [...(bar()?.querySelectorAll("label") ?? [])].find((item) =>
      item.textContent?.trim().startsWith(labelText),
    );
    return label!.querySelector<HTMLSelectElement>("select")!;
  };
  const check = async (name: string) => {
    await click(box(name));
  };

  it("moves two selected cards in one save request and leaves the third unchanged", async () => {
    await render();
    expect(selectToggle().getAttribute("aria-pressed")).toBe("false");
    await click(selectToggle());
    expect(selectToggle().getAttribute("aria-pressed")).toBe("true");
    expect(bar()).not.toBeNull();
    await check("Fixture Card 01");
    await check("Fixture Card 03");
    expect(bar()!.querySelector('[role="status"]')?.textContent).toBe("2 cards selected");
    await selectValue(barSelect("Board"), "sideboard");
    await click(buttonNamed("Apply")!);
    await waitForSaves(1);

    expect(versionSaves).toHaveLength(1);
    expect(store.version.revision).toBe(2);
    expect(store.version.entries.map((entry) => [entry.name, entry.board])).toEqual([
      ["Fixture Card 01", "sideboard"],
      ["Fixture Card 02", "mainboard"],
      ["Fixture Card 03", "sideboard"],
    ]);
    expect(store.version.entries[1]).toEqual(fixtureEntries()[1]);
    expect(bar()!.querySelector('[role="status"]')?.textContent).toBe("0 cards selected");
    expect(document.activeElement).toBe(selectToggle());
  });

  it("removes two selected cards and one Undo restores their printing, finish and quantity", async () => {
    const before = fixtureEntries();
    await render();
    await click(selectToggle());
    await check("Fixture Card 01");
    await check("Fixture Card 03");
    await selectValue(barSelect("Action"), "remove");
    await click(buttonNamed("Apply")!);
    await waitForSaves(1);

    expect(versionSaves).toHaveLength(1);
    expect(container.querySelector(".deck-action-notice")).toBeNull();
    expect(store.version.entries.map((entry) => entry.name)).toEqual(["Fixture Card 02"]);
    const undo = container.querySelector<HTMLButtonElement>('button[aria-label="Undo deck change"]')!;
    expect(undo).not.toBeNull();
    await click(undo);
    await waitForSaves(2);

    expect(store.version.entries).toEqual(before);
    for (const restored of store.version.entries)
      expect(restored).toEqual(before.find((entry) => entry.entryId === restored.entryId));
  });

  it("Escape leaves selection and returns focus to the Select button", async () => {
    await render();
    await click(selectToggle());
    await check("Fixture Card 02");
    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    await settle();
    expect(bar()).toBeNull();
    expect(selectToggle().getAttribute("aria-pressed")).toBe("false");
    expect(document.activeElement).toBe(selectToggle());
  });

  it("toggles a card on click instead of opening the card view while selecting", async () => {
    await render();
    const thumbnail = container.querySelector<HTMLButtonElement>(".deck-entry-thumbnail-button")!;
    await click(thumbnail);
    expect(onOpenCard).toHaveBeenCalledTimes(1);
    await click(selectToggle());
    onOpenCard.mockClear();
    await click(thumbnail);
    expect(onOpenCard).not.toHaveBeenCalled();
    expect(box("Fixture Card 01").checked).toBe(true);
    expect(bar()!.querySelector('[role="status"]')?.textContent).toBe("1 card selected");
    await click(thumbnail);
    expect(onOpenCard).not.toHaveBeenCalled();
    expect(box("Fixture Card 01").checked).toBe(false);
    expect(bar()!.querySelector('[role="status"]')?.textContent).toBe("0 cards selected");
  });

  it("drops a selected entry that disappears elsewhere in the normal view", async () => {
    await render();
    await click(selectToggle());
    await check("Fixture Card 01");
    await check("Fixture Card 03");
    const remove = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Decrease Fixture Card 03 quantity and remove it from the deck"]',
    )!;
    await click(remove);
    expect(box("Fixture Card 03")).toBeNull();
    expect(box("Fixture Card 01").checked).toBe(true);
    expect(bar()!.querySelector('[role="status"]')?.textContent).toBe("1 card selected");
    expect(container.querySelector(".deck-action-notice")?.textContent).toBe(
      "1 selected card(s) are no longer in the deck.",
    );
  });

  it("shows no Select button on a read-only earlier version", async () => {
    store = makeDeck(version1, "Deck A");
    history = [makeDeck(olderVersion, "Deck A older"), store];
    await render();
    expect(selectToggle()).toBeTruthy();
    const historySelect = container.querySelector<HTMLSelectElement>("#deck-version-history")!;
    await selectValue(historySelect, olderVersion);
    expect(buttonNamed("Select")).toBeUndefined();
    expect(bar()).toBeNull();
  });
});
