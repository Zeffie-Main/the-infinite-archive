// @vitest-environment happy-dom
import {
  type CatalogReviewBinding,
  type DeckDocument,
  type DeckSummary,
  deckDocumentSchema,
  deckEntrySchema,
  deckSummarySchema,
  neutralSocialPolicy,
} from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DecksScreen } from "./decks-screen.js";
import type { DeckEditorActions } from "./deck-screen-types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";
const version1 = "20000000-0000-4000-8000-000000000001";
const version2 = "20000000-0000-4000-8000-000000000002";
const olderVersion = "20000000-0000-4000-8000-000000000009";
const entryId = "30000000-0000-4000-8000-000000000001";
const oracleId = "40000000-0000-4000-8000-000000000001";
const printingId = "50000000-0000-4000-8000-000000000001";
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

function makeDeck(
  versionId: string,
  title: string,
  format: DeckDocument["version"]["format"] = "commander-paper-multiplayer",
  quantity = 1,
): DeckDocument {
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
      format,
      notes: "",
      entries: [
        deckEntrySchema.parse({
          entryId,
          name: "Fixture Card",
          board: "mainboard",
          quantity,
          identity: { state: "known", oracleId },
          printing: { state: "printing", printingId, finish: { state: "exact", value: "nonfoil" } },
        }),
      ],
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

describe("Edit in the open deck actions menu", () => {
  let container: HTMLDivElement;
  let root: Root;
  let store: DeckDocument;
  let history: DeckDocument[];
  let listOverride: DeckSummary[] | null;
  let directoryReads: number;
  let deckReads: number;
  let presentationWrites: Array<{ title: string; expectedActiveVersionId: string }>;
  let versionSaves: Array<{ expectedActiveVersionId: string; versionId: string }>;
  let artOptionRequests: string[];
  let heldDeckRead: Promise<void> | null;
  let heldVersionSave: Promise<void> | null;
  let heldDelete: Promise<void> | null;
  let actions: DeckEditorActions | null;
  let duplicateRequests: Array<{ token: string | null; body: { expectedCatalogReview?: unknown } }>;
  let duplicateFailure: string | null;

  beforeEach(() => {
    store = makeDeck(version1, "Deck A");
    history = [store];
    listOverride = null;
    directoryReads = 0;
    deckReads = 0;
    presentationWrites = [];
    versionSaves = [];
    artOptionRequests = [];
    heldDeckRead = null;
    heldVersionSave = null;
    heldDelete = null;
    actions = null;
    duplicateRequests = [];
    duplicateFailure = null;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string, init?: RequestInit) => {
        const url = new URL(path, "http://127.0.0.1");
        const method = init?.method ?? "GET";
        if (url.pathname === "/api/decks" && method === "GET") {
          directoryReads += 1;
          return Response.json({ decks: listOverride ?? [summaryFor(store)], catalogReview: review });
        }
        if (url.pathname === `/api/decks/${deckId}` && method === "GET") {
          deckReads += 1;
          if (heldDeckRead) await heldDeckRead;
          return Response.json({ document: store, catalogReview: review });
        }
        if (url.pathname === `/api/decks/${deckId}` && method === "DELETE") {
          if (heldDelete) await heldDelete;
          return Response.json({});
        }
        if (url.pathname === `/api/decks/${deckId}/registered` && method === "GET")
          return Response.json({ state: "available", registration: null });
        if (url.pathname === "/api/physical/locations") return Response.json({ state: "unavailable" });
        if (url.pathname === `/api/decks/${deckId}/versions` && method === "GET") {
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
        }
        if (url.pathname === `/api/decks/${deckId}/versions` && method === "POST") {
          const body = JSON.parse(init?.body as string) as {
            expectedActiveVersionId: string;
            document: DeckDocument;
          };
          if (heldVersionSave) await heldVersionSave;
          if (body.expectedActiveVersionId !== store.version.versionId)
            return Response.json({ error: "Stale head" }, { status: 409 });
          versionSaves.push({
            expectedActiveVersionId: body.expectedActiveVersionId,
            versionId: body.document.version.versionId,
          });
          const next = deckDocumentSchema.parse(body.document);
          history.push(next);
          store = next;
          return Response.json({ document: store, catalogReview: review });
        }
        if (url.pathname === `/api/decks/${deckId}/duplicate` && method === "POST") {
          const body = JSON.parse((init?.body as string) ?? "{}") as { expectedCatalogReview?: unknown };
          duplicateRequests.push({
            token: (init?.headers as Record<string, string> | undefined)?.["x-mtg-tool-write-token"] ?? null,
            body,
          });
          if (duplicateFailure) return Response.json({ error: duplicateFailure }, { status: 500 });
          const copy = deckDocumentSchema.parse({
            ...store,
            deckId: "10000000-0000-4000-8000-000000000099",
            version: {
              ...store.version,
              versionId: crypto.randomUUID(),
              revision: 1,
              previousVersionId: null,
              title: `Copy of ${store.version.title}`,
            },
          });
          return Response.json({ document: copy, catalogReview: review });
        }
        if (url.pathname === `/api/decks/${deckId}/presentation` && method === "PUT") {
          const body = JSON.parse(init?.body as string) as {
            title: string;
            artwork: unknown;
            expectedActiveVersionId: string;
          };
          presentationWrites.push({
            title: body.title,
            expectedActiveVersionId: body.expectedActiveVersionId,
          });
          if (body.expectedActiveVersionId !== store.version.versionId)
            return Response.json({ error: "Deck changed" }, { status: 409 });
          const next = deckDocumentSchema.parse({
            ...store,
            version: {
              ...store.version,
              versionId: crypto.randomUUID(),
              revision: store.version.revision + 1,
              previousVersionId: store.version.versionId,
              title: body.title,
            },
          });
          history.push(next);
          store = next;
          return Response.json({ document: store, artwork: body.artwork ?? null, catalogReview: review });
        }
        const versionMatch = /^\/api\/decks\/[^/]+\/versions\/([^/]+)$/.exec(url.pathname);
        if (versionMatch && method === "GET") {
          const found = history.find((document) => document.version.versionId === decodeURIComponent(versionMatch[1]!));
          if (found) return Response.json({ document: found, catalogReview: review });
          return new Response("{}", { status: 404 });
        }
        if (url.pathname.endsWith("/art-options") && method === "GET") {
          artOptionRequests.push(url.pathname);
          return Response.json({ options: [] });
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
  const render = async (id: string = deckId) => {
    await act(async () =>
      root.render(
        <DecksScreen
          deckId={id}
          writeToken="t"
          onEditorActionsReady={(ready) => {
            actions = ready;
          }}
        />,
      ),
    );
    await settle();
  };
  const trigger = () => container.querySelector<HTMLButtonElement>('button[aria-label="Deck actions"]')!;
  const menuItems = () => [
    ...(container.querySelector('[role="menu"]')?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []),
  ];
  const openMenu = async () => {
    if (trigger().getAttribute("aria-expanded") !== "true") await click(trigger());
    return menuItems();
  };
  const editItem = () => menuItems().find((item) => item.textContent === "Edit")!;
  const dialog = () => container.querySelector<HTMLDialogElement>("dialog.deck-image-sheet");
  const nameInput = () => dialog()!.querySelector<HTMLInputElement>(".deck-image-name input")!;
  const saveButton = () => dialog()!.querySelector<HTMLButtonElement>(".deck-image-actions .sheet-primary")!;
  const cancelButton = () => dialog()!.querySelector<HTMLButtonElement>(".deck-image-actions .secondary-button")!;
  const setInput = async (value: string) => {
    const element = nameInput();
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(element, value);
    await act(async () => element.dispatchEvent(new Event("input", { bubbles: true })));
  };
  const openEdit = async () => {
    const items = await openMenu();
    await click(items[0]!);
    await settle();
    expect(dialog()).not.toBeNull();
  };

  it("applies the reviewed swap as one undoable edit and refuses stale entries", async () => {
    await render();
    const editor = actions!.editFrom;
    const reviewed = editor.entries()!;
    const original = reviewed[0]!;
    const replacement = deckEntrySchema.parse({
      ...original,
      entryId: crypto.randomUUID(),
      name: "Replacement",
      identity: { state: "known", oracleId: crypto.randomUUID() },
      printing: { state: "unlocked" },
    });
    await act(async () => {
      expect(await editor.apply(reviewed, [replacement], "Swap complete.")).toBe("Swap complete.");
    });
    expect(editor.entries()).toEqual([replacement]);
    await act(async () => {
      expect(await editor.apply(reviewed, [original], "Stale edit.")).toBe("The deck changed since. Ask again.");
    });
    expect(editor.entries()).toEqual([replacement]);
    await click(container.querySelector<HTMLButtonElement>('button[aria-label="Undo deck change"]')!);
    expect(editor.entries()).toEqual(reviewed);
  });

  it("accepts a review whose entries a save has only reordered", async () => {
    await render();
    const editor = actions!.editFrom;
    const [original] = editor.entries()!;
    const other = deckEntrySchema.parse({
      ...original,
      entryId: crypto.randomUUID(),
      name: "Other",
      identity: { state: "known", oracleId: crypto.randomUUID() },
      printing: { state: "unlocked" },
    });
    const pair = [original!, other];
    await act(async () => {
      expect(await editor.apply(editor.entries()!, pair, "Added.")).toBe("Added.");
    });
    await act(async () => {
      expect(await editor.apply([...pair].reverse(), [other], "Cut.")).toBe("Cut.");
    });
    expect(editor.entries()).toEqual([other]);
  });

  it("puts Edit first and opens the editor with the open deck's current version, not an older list entry", async () => {
    const current = makeDeck(version2, "Deck A current");
    store = current;
    history = [makeDeck(version1, "Deck A"), current];
    listOverride = [
      deckSummarySchema.parse({ ...summaryFor(current), versionId: version1, revision: 1, title: "Deck A" }),
    ];
    await render();
    const items = await openMenu();
    expect(items.map((item) => item.textContent)).toEqual(["Edit", "Import", "Duplicate", "Export", "Delete"]);
    await click(items[0]!);
    await settle();
    expect(dialog()).not.toBeNull();
    expect(nameInput().value).toBe("Deck A current");
    expect(artOptionRequests.some((path) => path.includes(version2))).toBe(true);
    await setInput("Deck A renamed");
    await click(saveButton());
    await settle();
    expect(presentationWrites[0]).toMatchObject({ expectedActiveVersionId: version2, title: "Deck A renamed" });
    expect(container.querySelector("#decks-title")?.textContent).toBe("Deck A renamed");
    expect(dialog()).toBeNull();
  });

  it("omits Edit when the directory does not hold the open deck", async () => {
    listOverride = [];
    await render();
    expect(container.querySelector("#decks-title")?.textContent).toBe("Deck A");
    const items = await openMenu();
    expect(items.map((item) => item.textContent)).toEqual(["Import", "Duplicate", "Export", "Delete"]);
  });

  it("disables Edit while the deck is loading even with a retained document", async () => {
    await render();
    await render("");
    let release!: () => void;
    heldDeckRead = new Promise<void>((resolve) => {
      release = resolve;
    });
    await act(async () =>
      root.render(
        <DecksScreen
          deckId={deckId}
          writeToken="t"
          onEditorActionsReady={(ready) => {
            actions = ready;
          }}
        />,
      ),
    );
    await settle();
    const items = await openMenu();
    expect(items[0]!.textContent).toBe("Edit");
    expect(items[0]!.getAttribute("aria-disabled")).toBe("true");
    release();
    heldDeckRead = null;
    await settle();
    expect((await openMenu())[0]!.getAttribute("aria-disabled")).toBeNull();
  });

  it("disables Edit with the Build draft reason while a Build draft is unsaved", async () => {
    await render();
    const build = container.querySelector<HTMLButtonElement>('button[aria-label="Build mode"]');
    if (!build) throw new Error("Build mode toggle missing");
    await click(build);
    await act(async () => {
      await actions!.changeQuantity(entryId, 1);
    });
    await settle();
    expect(container.querySelector('[data-save-state="unsaved"]')).not.toBeNull();
    const items = await openMenu();
    expect(items[0]!.textContent).toBe("Edit");
    expect(items[0]!.getAttribute("aria-disabled")).toBe("true");
    expect(items[0]!.title).toBe("Save or discard your changes first.");
    expect(container.querySelector<HTMLButtonElement>('button[aria-label="Edit deck name"]')?.disabled).toBe(true);
  });

  it("disables Edit while a direct save is running", async () => {
    await render();
    const pencil = container.querySelector<HTMLButtonElement>('button[aria-label="Edit deck name"]');
    if (!pencil) throw new Error("Rename control missing");
    await click(pencil);
    const titleInput = container.querySelector<HTMLInputElement>('input[aria-label="Deck name"]');
    if (!titleInput) throw new Error("Title input missing");
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(titleInput, "Deck renamed");
    await act(async () => titleInput.dispatchEvent(new Event("input", { bubbles: true })));
    let release!: () => void;
    heldVersionSave = new Promise<void>((resolve) => {
      release = resolve;
    });
    const saveTitle = container.querySelector<HTMLButtonElement>('button[aria-label="Save deck name"]');
    if (!saveTitle) throw new Error("Save title button missing");
    await click(saveTitle);
    const items = await openMenu();
    expect(items[0]!.getAttribute("aria-disabled")).toBe("true");
    release();
    heldVersionSave = null;
    await settle();
  });

  it("disables Edit while the open deck is being deleted", async () => {
    await render();
    const items = await openMenu();
    await click(items.find((item) => item.textContent === "Delete")!);
    await settle();
    const deleteButton = [...container.querySelectorAll<HTMLButtonElement>("dialog button")].find(
      (button) => button.textContent === "Delete",
    );
    if (!deleteButton) throw new Error("Delete confirmation button missing");
    let release!: () => void;
    heldDelete = new Promise<void>((resolve) => {
      release = resolve;
    });
    await act(async () => deleteButton.click());
    await settle();
    const openItems = await openMenu();
    expect(openItems[0]!.getAttribute("aria-disabled")).toBe("true");
    release();
    heldDelete = null;
    await settle();
  });

  it("disables Edit while an earlier saved version is shown", async () => {
    const older = makeDeck(olderVersion, "Deck A older");
    const current = makeDeck(version1, "Deck A current", "commander-paper-multiplayer", 2);
    store = current;
    history = [older, current];
    await render();
    const select = container.querySelector<HTMLSelectElement>("#deck-version-history");
    if (!select) throw new Error("Version history is unavailable");
    await act(async () => {
      select.value = olderVersion;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await settle();
    const items = await openMenu();
    expect(items[0]!.getAttribute("aria-disabled")).toBe("true");
  });

  it("updates the title, clears old undo steps, and saves the next card change and edit on the new version", async () => {
    await render();
    await act(async () => {
      await actions!.changeQuantity(entryId, 1);
    });
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 450)));
    await settle();
    const afterCardEdit = store.version.versionId;
    expect(container.querySelector(".deck-undo-toast")).not.toBeNull();

    await openEdit();
    await setInput("Deck B");
    await click(saveButton());
    await settle();
    expect(presentationWrites.at(-1)).toMatchObject({ expectedActiveVersionId: afterCardEdit, title: "Deck B" });
    expect(dialog()).toBeNull();
    expect(container.querySelector("#decks-title")?.textContent).toBe("Deck B");
    const afterPresentation = store.version.versionId;
    expect(afterPresentation).not.toBe(afterCardEdit);
    expect(container.querySelector(".deck-undo-toast")).toBeNull();

    const savesBefore = versionSaves.length;
    await act(async () => {
      await actions!.changeQuantity(entryId, 1);
    });
    await act(async () => new Promise<void>((resolve) => setTimeout(resolve, 450)));
    await settle();
    expect(versionSaves).toHaveLength(savesBefore + 1);
    expect(versionSaves.at(-1)).toMatchObject({ expectedActiveVersionId: afterPresentation });
    expect(container.textContent).not.toContain("latest revision is loaded");
    expect(store.version.entries[0]?.quantity).toBe(3);

    await openEdit();
    expect(nameInput().value).toBe("Deck B");
    const beforeSecondPresentation = store.version.versionId;
    await setInput("Deck C");
    await click(saveButton());
    await settle();
    expect(presentationWrites.at(-1)).toMatchObject({
      expectedActiveVersionId: beforeSecondPresentation,
      title: "Deck C",
    });
  });

  it("keeps the conflict message, and closing re-reads the deck and the list", async () => {
    await render();
    await openEdit();
    const newer = makeDeck(olderVersion, "Deck newer", "modern-paper", 2);
    history.push(newer);
    store = newer;
    await setInput("Deck conflict");
    await click(saveButton());
    await settle();
    expect(dialog()!.querySelector('[role="alert"]')?.textContent).toBe(
      "The deck or catalog changed since this editor was opened. Close it and reopen it before saving.",
    );
    expect(dialog()).not.toBeNull();
    const readsBefore = { deck: deckReads, directory: directoryReads };
    await click(cancelButton());
    await settle();
    expect(dialog()).toBeNull();
    expect(deckReads).toBeGreaterThan(readsBefore.deck);
    expect(directoryReads).toBeGreaterThan(readsBefore.directory);
    expect(container.querySelector("#decks-title")?.textContent).toBe("Deck newer");
  });

  it("disables Duplicate with the Build draft reason while a Build draft is unsaved", async () => {
    await render();
    const build = container.querySelector<HTMLButtonElement>('button[aria-label="Build mode"]');
    if (!build) throw new Error("Build mode toggle missing");
    await click(build);
    await act(async () => {
      await actions!.changeQuantity(entryId, 1);
    });
    await settle();
    const items = await openMenu();
    const duplicate = items.find((item) => item.textContent === "Duplicate")!;
    const importItem = items.find((item) => item.textContent === "Import")!;
    expect(duplicate.getAttribute("aria-disabled")).toBe("true");
    expect(duplicate.title).toBe("Save or discard your changes first.");
    expect(importItem.getAttribute("aria-disabled")).toBe("true");
  });

  it("duplicates the open deck from its menu in the normal view without navigating and shows the saved title notice", async () => {
    await render();
    const readsBefore = directoryReads;
    const items = await openMenu();
    const duplicate = items.find((item) => item.textContent === "Duplicate")!;
    expect(duplicate.getAttribute("aria-disabled")).toBeNull();
    await click(duplicate);
    expect(duplicateRequests).toHaveLength(1);
    expect(duplicateRequests[0]).toEqual({
      token: "t",
      body: { expectedCatalogReview: review },
    });
    expect(directoryReads).toBeGreaterThan(readsBefore);
    expect(container.querySelector(".deck-action-notice")?.textContent).toBe("Made “Copy of Deck A”.");
    expect(container.querySelector("#decks-title")?.textContent).toBe("Deck A");
  });

  it("shows a failed Duplicate in the deck message with the server error", async () => {
    duplicateFailure = "Could not copy this deck.";
    await render();
    const build = container.querySelector<HTMLButtonElement>('button[aria-label="Build mode"]');
    if (!build) throw new Error("Build mode toggle missing");
    await click(build);
    const items = await openMenu();
    await click(items.find((item) => item.textContent === "Duplicate")!);
    expect(duplicateRequests).toHaveLength(1);
    expect(container.querySelector(".deck-message")?.textContent).toContain("Could not copy this deck.");
    expect(container.querySelector(".deck-action-notice")).toBeNull();
  });

  it("returns focus to the deck actions button after cancel, Escape and save", async () => {
    await render();
    await openEdit();
    await click(cancelButton());
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await openEdit();
    await act(async () => {
      dialog()!.dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await openEdit();
    await setInput("Deck saved");
    await click(saveButton());
    await settle();
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });
});
