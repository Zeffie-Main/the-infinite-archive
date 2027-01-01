// @vitest-environment happy-dom
import {
  type DeckDocument,
  type DeckEntry,
  deckDocumentSchema,
  deckEntryIdSchema,
  deckEntrySchema,
  deckSummarySchema,
  deckVersionIdSchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "./decks.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const version1 = "20000000-0000-4000-8000-000000000001";
const version2 = "20000000-0000-4000-8000-000000000002";
const entryA = "30000000-0000-4000-8000-000000000001";
const entryB = "30000000-0000-4000-8000-000000000002";
const entryC = "30000000-0000-4000-8000-000000000003";
const oracleA = "40000000-0000-4000-8000-000000000001";
const oracleB = "40000000-0000-4000-8000-000000000002";
const oracleC = "40000000-0000-4000-8000-000000000003";
const unknown = { state: "unknown", reason: "not-provided" };

function entry(
  entryId: string,
  name: string,
  oracleId: string,
  quantity = 1,
  board: DeckEntry["board"] = "mainboard",
): DeckEntry {
  return deckEntrySchema.parse({
    entryId,
    name,
    board,
    quantity,
    identity: { state: "known", oracleId },
    printing: { state: "unlocked" },
  });
}

const deck = deckDocumentSchema.parse({
  schemaVersion: 1,
  deckId,
  createdAt: "2026-10-08T00:00:00Z",
  version: {
    versionId: version1,
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-10-08T00:00:00Z",
    title: "Facts flash",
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

const commanderDeck = deckDocumentSchema.parse({
  ...deck,
  version: {
    ...deck.version,
    title: "Preview stays",
    entries: [entry(entryA, "Card A", oracleA, 1, "commander"), entry(entryB, "Card B", oracleB)],
  },
});

const summary = deckSummarySchema.parse({
  deckId,
  createdAt: "2026-10-08T00:00:00Z",
  updatedAt: "2026-12-01T12:00:00.000Z",
  versionId: version1,
  revision: 1,
  title: "Facts flash",
  entryCount: 2,
  commanderColors: [],
  commanderColorState: "none",
  artwork: null,
  registered: false,
});

const printingFor: Record<string, string> = {
  [oracleA]: "50000000-0000-4000-8000-000000000001",
  [oracleB]: "50000000-0000-4000-8000-000000000002",
  [oracleC]: "50000000-0000-4000-8000-000000000003",
};

const printedNameForPrinting: Record<string, string> = {
  [printingFor[oracleA]!]: "Card A",
  [printingFor[oracleB]!]: "Card B",
  [printingFor[oracleC]!]: "Card C",
};

function previewVariant(printingId: string) {
  const unknownText = { state: "unknown", reason: "not-in-source" } as const;
  return {
    printingId,
    canonicalName: printedNameForPrinting[printingId] ?? "Card",
    printedName: printedNameForPrinting[printingId] ?? "Card",
    setCode: "TST",
    setName: "Test Set",
    collectorNumber: "1",
    language: "en",
    releasedAt: { state: "known", value: "2020-01-01" },
    rarity: { state: "known", value: "rare" },
    games: ["paper"],
    finish: "nonfoil",
    eligible: true,
    exclusionReasons: [],
    observations: [],
    images: [],
    textFaces: [
      {
        faceIndex: 0,
        oracleText: unknownText,
        printedText: unknownText,
        flavorText: unknownText,
        oracleSource: { state: "unknown", reason: "not-in-source" },
        printingSource: { state: "unknown", reason: "not-in-source" },
      },
    ],
    comparisonPrice: { state: "missing" },
    isResolvedPrinting: false,
  };
}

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

describe("deck facts during a save", () => {
  let container: HTMLDivElement;
  let root: Root;
  let saved: DeckDocument;
  let resolveFacts: ((value: unknown) => void) | undefined;
  let factsRequests: string[];
  let renumberIds: boolean;
  let addCard: boolean;

  beforeEach(() => {
    saved = deck;
    resolveFacts = undefined;
    factsRequests = [];
    renumberIds = false;
    addCard = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const url = new URL(path, "http://127.0.0.1");
        if (url.pathname === "/api/decks" && !init?.method) return Response.json({ decks: [summary] });
        if (url.pathname === `/api/decks/${deckId}` && !init?.method) return Response.json({ document: saved });
        if (url.pathname === `/api/decks/${deckId}/versions` && !init?.method)
          return Response.json({
            versions: [
              {
                versionId: saved.version.versionId,
                revision: saved.version.revision,
                previousVersionId: saved.version.previousVersionId,
                createdAt: saved.version.createdAt,
                title: saved.version.title,
                active: true,
              },
            ],
          });
        if (url.pathname === `/api/decks/${deckId}/versions` && init?.method === "POST") {
          const body = JSON.parse(String(init.body)) as { document: DeckDocument };
          const entries = body.document.version.entries.map((item, index) =>
            renumberIds
              ? { ...item, entryId: deckEntryIdSchema.parse(`${entryA.slice(0, -3)}${String(100 + index)}`) }
              : item,
          );
          if (addCard) entries.push(entry(entryC, "Card C", oracleC));
          saved = {
            ...body.document,
            version: {
              ...body.document.version,
              versionId: deckVersionIdSchema.parse(version2),
              revision: 2,
              previousVersionId: deckVersionIdSchema.parse(version1),
              entries,
            },
          };
          return Response.json({ document: saved });
        }
        if (url.pathname === "/api/cards/printings" && !init?.method) {
          const printingId = url.searchParams.get("printingId") ?? "";
          return Response.json({ state: "resolved", variants: [previewVariant(printingId)] });
        }
        if (url.pathname.endsWith("/facts")) {
          const requested = url.pathname.split("/")[5]!;
          factsRequests.push(requested);
          if (requested === version1) return Response.json(factsFor(version1, deck.version.entries));
          return new Promise<Response>((resolve) => {
            resolveFacts = (value) => resolve(Response.json(value));
          });
        }
        if (url.pathname === `/api/decks/${deckId}/legality`) {
          const profileId = "commander-fixture-v1";
          const catalogSnapshotId = "90000000-0000-4000-8000-000000000001";
          return Response.json({
            state: "evaluated",
            deckId,
            deckVersionId: version1,
            deckRevision: 1,
            profileId,
            effectiveDate: "2026-09-25",
            catalogSnapshotId,
            result: {
              schemaVersion: 1,
              state: "legal",
              profileId,
              effectiveDate: "2026-09-25",
              catalogSnapshotId,
              findings: [{ state: "legal", reason: "deck-size", profileId, scope: "deck" }],
            },
          });
        }
        if (url.pathname === `/api/decks/${deckId}/export/manabox.txt`)
          return new Response("1 Card A\n1 Card B\n", { status: 200, headers: { "content-type": "text/plain" } });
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
  const saveDraft = async () => {
    const button = container.querySelector<HTMLButtonElement>(".build-save");
    if (!button || button.disabled) throw new Error("Save unavailable");
    await act(async () => button.click());
  };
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
  const rows = () => [...container.querySelectorAll<HTMLElement>(".deck-entry-row")];
  const row = (name: string) => rows().find((item) => item.textContent?.includes(name));
  const art = () => rows().filter((item) => item.querySelector(".deck-entry-thumbnail img")).length;
  const setSymbol = (name: string) => Boolean(row(name)?.querySelector(".deck-set-icon-wrap"));
  const setSymbolFallback = (name: string) =>
    Boolean(row(name)?.querySelector('.deck-set-icon-fallback .ui-icon[data-icon="card"]'));

  it("keeps art and set symbols while a re-identified saved version's facts load", async () => {
    renumberIds = true;
    addCard = true;
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    for (let index = 0; index < 10; index++) await settle();
    await openBuildColumns();
    expect(rows()).toHaveLength(2);
    expect(art()).toBe(2);
    expect(setSymbol("Card A")).toBe(true);
    expect(setSymbol("Card B")).toBe(true);
    expect(setSymbolFallback("Card A")).toBe(false);

    const plus = container.querySelector<HTMLButtonElement>('[aria-label="Increase Card B quantity"]');
    if (!plus) throw new Error("quantity control missing");
    await act(async () => plus.click());
    // Build mode keeps the edit as a draft: no revision until Save.
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 500)));
    expect(saved.version.versionId).toBe(version1);
    await saveDraft();
    for (let index = 0; index < 10; index++) await settle();
    expect(saved.version.versionId).toBe(version2);
    expect(factsRequests).toContain(version2);
    expect(resolveFacts).toBeDefined();

    // The saved document re-identified every entry; unchanged cards keep their known facts.
    expect(rows()).toHaveLength(3);
    expect(art()).toBe(2);
    expect(setSymbol("Card A")).toBe(true);
    expect(setSymbol("Card B")).toBe(true);
    // The newly added card has no known facts until its version's response arrives.
    expect(row("Card C")?.querySelector(".deck-entry-thumbnail img")).toBeNull();
    expect(setSymbolFallback("Card C")).toBe(true);

    await act(async () => resolveFacts?.(factsFor(version2, saved.version.entries)));
    for (let index = 0; index < 10; index++) await settle();
    expect(art()).toBe(3);
    expect(setSymbol("Card C")).toBe(true);
  });

  it("keeps the previewed card after a quantity save instead of falling back to the commander", async () => {
    saved = commanderDeck;
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    for (let index = 0; index < 10; index++) await settle();
    await openBuildColumns();
    const previewTitle = () => container.querySelector(".deck-list-preview-title strong")?.textContent ?? "";
    expect(previewTitle()).toBe("Card A");

    const trigger = row("Card B")?.querySelector<HTMLButtonElement>(".deck-entry-thumbnail-button");
    if (!trigger) throw new Error("preview trigger missing");
    await act(async () => void trigger.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })));
    for (let index = 0; index < 5; index++) await settle();
    expect(previewTitle()).toBe("Card B");

    const plus = container.querySelector<HTMLButtonElement>('[aria-label="Increase Card B quantity"]');
    if (!plus) throw new Error("quantity control missing");
    await act(async () => plus.click());
    for (let index = 0; index < 5; index++) await settle();
    // The unsaved draft replaces the document; the preview must hold.
    expect(previewTitle()).toBe("Card B");

    expect(saved.version.versionId).toBe(version1);
    await saveDraft();
    for (let index = 0; index < 10; index++) await settle();
    expect(saved.version.versionId).toBe(version2);
    expect(previewTitle()).toBe("Card B");
  });

  it("shows the saved report count for a Build draft", async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    for (let index = 0; index < 10; index++) await settle();
    await openBuildColumns();
    const plus = container.querySelector<HTMLButtonElement>('[aria-label="Increase Card B quantity"]');
    if (!plus) throw new Error("quantity control missing");
    await act(async () => plus.click());
    for (let index = 0; index < 5; index++) await settle();

    const report = container.querySelector<HTMLButtonElement>(".deck-validation-report-action");
    if (!report) throw new Error("validation report trigger missing");
    await act(async () => report.click());
    for (let index = 0; index < 10; index++) await settle();
    const reportDialog = document.querySelector<HTMLElement>(".deck-validation-modal");
    expect(reportDialog?.textContent).toContain("2/100 cards");
    expect(reportDialog?.textContent).not.toContain("3/100");
  });

  it("shows the unsaved-export notice for a Build draft", async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    for (let index = 0; index < 10; index++) await settle();
    await openBuildColumns();
    const plus = container.querySelector<HTMLButtonElement>('[aria-label="Increase Card B quantity"]');
    if (!plus) throw new Error("quantity control missing");
    await act(async () => plus.click());
    for (let index = 0; index < 5; index++) await settle();

    const actions = container.querySelector<HTMLButtonElement>(".deck-actions-trigger");
    if (!actions) throw new Error("deck actions trigger missing");
    await act(async () => actions.click());
    const exportItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Export",
    );
    expect(exportItem).toBeDefined();
    await act(async () => exportItem?.click());
    for (let index = 0; index < 10; index++) await settle();
    const exportDialog = document.querySelector<HTMLDialogElement>(".deck-text-export-dialog");
    expect(exportDialog?.textContent).toContain("Exports the saved version. Unsaved changes are not included.");
  });

  it("shows no unsaved-export notice for a clean Build draft", async () => {
    await act(async () => root.render(<DecksScreen deckId={deckId} writeToken="t" />));
    for (let index = 0; index < 10; index++) await settle();
    await openBuildColumns();
    const actions = container.querySelector<HTMLButtonElement>(".deck-actions-trigger");
    if (!actions) throw new Error("deck actions trigger missing");
    await act(async () => actions.click());
    const exportItem = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')].find(
      (item) => item.textContent === "Export",
    );
    expect(exportItem).toBeDefined();
    await act(async () => exportItem?.click());
    for (let index = 0; index < 10; index++) await settle();
    const exportDialog = document.querySelector<HTMLDialogElement>(".deck-text-export-dialog");
    expect(exportDialog).not.toBeNull();
    expect(exportDialog?.textContent).not.toContain("Exports the saved version.");
  });
});
