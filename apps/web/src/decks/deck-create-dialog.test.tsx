// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { DECK_TITLE_MAX_LENGTH } from "@mtg-tool/shared";
import { writeDeckFormatPreference } from "../deck-format-preference.js";
import { DeckCreateDialog } from "./deck-create-dialog.js";
import { unknownDeckPreferences } from "./deck-import.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const DECK_ID = "40000000-0000-4000-8000-000000000001";
const VERSION_ID = "40000000-0000-4000-8000-000000000002";

function createdDeck(title: string) {
  return {
    document: {
      schemaVersion: 1,
      deckId: DECK_ID,
      createdAt: "2026-11-03T12:00:00.000Z",
      version: {
        versionId: VERSION_ID,
        revision: 1,
        previousVersionId: null,
        createdAt: "2026-11-03T12:00:00.000Z",
        title,
        format: "commander-paper-multiplayer",
        notes: "",
        preferences: unknownDeckPreferences(),
        entries: [],
      },
    },
  };
}

const json = (body: object, status = 200) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

describe("new deck sheet", () => {
  let container: HTMLDivElement | null = null;
  let root: Root | null = null;
  let fetchMock: ReturnType<typeof vi.fn>;

  async function mount(
    deckCount: number,
    response: (input: RequestInfo | URL, init?: RequestInit) => Response = () => json(createdDeck("Deck")),
  ) {
    fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => response(input, init));
    vi.stubGlobal("fetch", fetchMock);
    const onClose = vi.fn();
    const onCreated = vi.fn();
    const onFailed = vi.fn();
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root!.render(
        <DeckCreateDialog
          deckCount={deckCount}
          directoryReview={undefined}
          writeToken="write-token"
          onClose={onClose}
          onCreated={onCreated}
          onFailed={onFailed}
        />,
      ),
    );
    return { onClose, onCreated, onFailed };
  }

  const dialog = () => container!.querySelector<HTMLDialogElement>("dialog")!;
  const nameInput = () => container!.querySelector<HTMLInputElement>(".collection-import-name input")!;
  const formatSelect = () => container!.querySelector<HTMLSelectElement>(".collection-import-name select")!;
  const button = (label: string) =>
    [...container!.querySelectorAll<HTMLButtonElement>("button")].find(
      (element) => element.textContent?.trim() === label,
    )!;
  const setText = async (element: HTMLInputElement, value: string) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    await act(async () => {
      setter?.call(element, value);
      element.dispatchEvent(new Event("input", { bubbles: true }));
    });
  };
  const click = async (element: HTMLElement) => {
    await act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
  };
  const submit = async () => {
    await act(async () => {
      container!.querySelector("form")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
  };

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (root) await act(async () => root!.unmount());
    root = null;
    container?.remove();
    container = null;
    window.localStorage.clear();
  });

  it.each([
    [0, "Deck 1"],
    [1, "Deck 2"],
    [5, "Deck 6"],
  ])("counts the %i saved decks into the default name %s", async (deckCount, expected) => {
    await mount(deckCount);
    expect(nameInput().value).toBe(expected);
  });

  it("shows Commander, focuses the name field and keeps the import-sheet look", async () => {
    await mount(2);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 25));
    });
    expect(nameInput().value).toBe("Deck 3");
    expect(nameInput().maxLength).toBe(DECK_TITLE_MAX_LENGTH);
    expect(formatSelect().value).toBe("commander-paper-multiplayer");
    expect([...formatSelect().options].map((option) => option.textContent)).toEqual([
      "Commander",
      "Modern",
      "No format",
    ]);
    expect(document.activeElement).toBe(nameInput());
    expect(dialog().className).toContain("collection-import-sheet");
    expect(dialog().className).toContain("deck-import-sheet");
    expect(dialog().querySelector(".collection-import-stage-actions .collection-import-stage-spacer")).not.toBeNull();
  });

  it.each([
    ["commander-paper-multiplayer", "Commander"],
    ["modern-paper", "Modern"],
    ["no-format", "No format"],
  ] as const)("starts a new deck with the saved default format %s", async (saved, label) => {
    window.localStorage.clear();
    writeDeckFormatPreference(saved);
    try {
      await mount(0);
      expect(formatSelect().value).toBe(saved);
      expect(formatSelect().selectedOptions[0]?.textContent).toBe(label);
    } finally {
      window.localStorage.clear();
    }
  });

  it("disables Create for an empty or whitespace-only name", async () => {
    await mount(0);
    expect(button("Create").disabled).toBe(false);
    await setText(nameInput(), "   ");
    expect(button("Create").disabled).toBe(true);
    await setText(nameInput(), "");
    expect(button("Create").disabled).toBe(true);
    await setText(nameInput(), "Kept");
    expect(button("Create").disabled).toBe(false);
  });

  it("closes without creating on Cancel", async () => {
    const { onClose, onCreated } = await mount(3);
    await click(button("Cancel"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCreated).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("creates the typed name through POST /api/decks and opens the deck", async () => {
    const { onClose, onCreated } = await mount(5);
    await setText(nameInput(), "  My First Deck  ");
    await submit();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0]!;
    expect(url).toBe("/api/decks");
    expect(init!.method).toBe("POST");
    expect(JSON.parse(String(init!.body))).toEqual({ title: "My First Deck", format: "commander-paper-multiplayer" });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onCreated).toHaveBeenCalledWith(DECK_ID);
  });

  it.each(["no-format", "modern-paper"])("submits the selected %s", async (format) => {
    await mount(0);
    await act(async () => {
      formatSelect().value = format;
      formatSelect().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      formatSelect().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]!.body))).toMatchObject({ format });
  });

  it("names the chosen format when the store needs an upgrade first", async () => {
    await mount(0, () => json({ error: "upgrade", code: "deck-format-upgrade-required" }, 409));
    await act(async () => {
      formatSelect().value = "modern-paper";
      formatSelect().dispatchEvent(new Event("change", { bubbles: true }));
    });
    await submit();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe(
      "This store needs an upgrade before creating a Modern deck.",
    );
  });

  it("keeps the sheet open and shows the API error inline when creation fails", async () => {
    const { onClose, onCreated, onFailed } = await mount(1, () => json({ error: "Fixture creation unavailable" }, 503));
    await setText(nameInput(), "Doomed Deck");
    await submit();
    expect(dialog().querySelector('[role="alert"]')?.textContent).toBe("Fixture creation unavailable");
    expect(onCreated).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
    expect(onFailed).toHaveBeenCalledWith("Fixture creation unavailable");
    expect(container!.querySelector("dialog")).not.toBeNull();
  });

  it("cancels like the import sheet on Escape", async () => {
    const { onClose } = await mount(1);
    await act(async () => {
      dialog().dispatchEvent(new Event("cancel", { bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
