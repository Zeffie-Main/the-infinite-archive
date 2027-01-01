// @vitest-environment happy-dom
import { type DeckEntry, deckDocumentSchema, neutralSocialPolicy } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckContextMenu } from "./deck-context-menu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const entry = deckDocumentSchema.parse({
  schemaVersion: 1,
  deckId: "10000000-0000-4000-8000-000000000001",
  createdAt: "2026-10-08T00:00:00Z",
  version: {
    versionId: "20000000-0000-4000-8000-000000000001",
    revision: 1,
    previousVersionId: null,
    createdAt: "2026-10-08T00:00:00Z",
    title: "Context fixture",
    format: "commander-paper-multiplayer",
    notes: "",
    entries: [
      {
        entryId: "30000000-0000-4000-8000-000000000001",
        name: "Adarkar Wastes",
        board: "mainboard",
        quantity: 1,
        identity: { state: "known", oracleId: "40000000-0000-4000-8000-000000000001" },
        printing: { state: "unlocked" },
      },
    ],
    preferences: {
      schemaVersion: 1,
      budget: { state: "unknown", reason: "not-provided" },
      collectionMode: { state: "unknown", reason: "not-provided" },
      availability: { state: "unknown", reason: "not-provided" },
      strategy: { state: "unknown", reason: "not-provided" },
      normalizedStrategyTags: { state: "unknown", reason: "not-provided" },
      powerIntent: { state: "unknown", reason: "not-provided" },
      complexity: { state: "unknown", reason: "not-provided" },
      proxies: { state: "unknown", reason: "not-provided" },
      infiniteCombos: { state: "unknown", reason: "not-provided" },
      tutors: { state: "unknown", reason: "not-provided" },
      reservedList: { state: "unknown", reason: "not-provided" },
      protectedCards: [],
      dislikedCards: [],
      printingChoices: {
        gameMedium: "paper",
        preferredLanguages: { state: "unknown", reason: "not-provided" },
        allowedFinishes: { state: "unknown", reason: "not-provided" },
        conditions: { state: "unknown", reason: "not-provided" },
      },
      socialPolicy: neutralSocialPolicy(),
    },
  },
}).version.entries[0]!;

describe("deck row context menu", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    Object.defineProperty(window, "scrollY", { value: 0, configurable: true });
  });

  const items = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  const key = (target: Element | Document, name: string, shiftKey = false) =>
    act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, shiftKey, bubbles: true })));

  async function renderMenu(overrides: {
    entry?: DeckEntry;
    disabledBoards?: Partial<Record<DeckEntry["board"], string>>;
    buildMoves?: boolean;
    onChangePrinting?: () => void;
    onClose?: (restoreFocus?: boolean) => void;
    onMove?: (board: DeckEntry["board"]) => void;
    onMoveToCommander?: () => void;
    onRemove?: () => void;
    onReplaceCommander?: () => void;
  }) {
    const onClose = overrides.onClose ?? (() => {});
    const onMove = overrides.onMove ?? (() => {});
    await act(async () =>
      root.render(
        <DeckContextMenu
          entry={overrides.entry ?? entry}
          x={40}
          y={60}
          onMove={onMove}
          onMoveToCommander={overrides.onMoveToCommander}
          onRemove={overrides.onRemove}
          onReplaceCommander={overrides.onReplaceCommander}
          disabledBoards={overrides.disabledBoards}
          buildMoves={overrides.buildMoves}
          onChangePrinting={overrides.onChangePrinting}
          onClose={onClose}
        />,
      ),
    );
    return { onClose, onMove };
  }

  it("orders actions and opens the board submenu with keyboard focus", async () => {
    const onMove = vi.fn();
    const onReplaceCommander = vi.fn();
    await renderMenu({ onMove, onReplaceCommander, onChangePrinting: () => {}, onRemove: () => {} });
    expect(items().map((item) => item.textContent)).toEqual([
      "Change printing…",
      "Replace as Commander",
      "Move to…",
      "Remove card",
    ]);
    await key(items()[2]!, "ArrowRight");
    let sub = container.querySelector('[aria-label="Move to"]')!;
    expect([...sub.querySelectorAll('[role="menuitem"]')].map((item) => item.textContent)).toEqual([
      "Sideboard",
      "Companion",
      "Maybeboard",
    ]);
    expect(document.activeElement?.textContent).toBe("Sideboard");
    await key(document.activeElement!, "Escape");
    expect(document.activeElement?.textContent).toBe("Move to…");
    await act(async () => items()[2]?.click());
    await act(
      async () =>
        (sub = container.querySelector('[aria-label="Move to"]')!) &&
        sub.querySelectorAll<HTMLButtonElement>("button")[0]?.click(),
    );
    expect(onMove).toHaveBeenCalledWith("sideboard");
  });

  it("treats a considering card as Maybeboard and moves it to Mainboard", async () => {
    const onMove = vi.fn();
    await renderMenu({ entry: { ...entry, board: "considering" }, onMove });
    await act(async () => items()[0]?.click());
    const choices = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Move to"] [role="menuitem"]')];
    expect(choices.map((item) => item.textContent)).toEqual(["Mainboard", "Sideboard", "Companion"]);
    await act(async () => choices[0]?.click());
    expect(onMove).toHaveBeenCalledWith("mainboard");
  });

  it("Build mode offers only Automatic category, Maybeboard and Sideboard", async () => {
    const onMove = vi.fn();
    await renderMenu({ entry: { ...entry, board: "commander" }, buildMoves: true, onMove });
    await act(async () => items()[0]?.click());
    const choices = [...container.querySelectorAll<HTMLButtonElement>('[aria-label="Move to"] [role="menuitem"]')];
    expect(choices.map((item) => item.textContent)).toEqual(["Automatic category", "Maybeboard", "Sideboard"]);
    await act(async () => choices[0]?.click());
    expect(onMove).toHaveBeenCalledWith("mainboard");
  });

  it("hides Replace as Commander when no commander is set", async () => {
    await renderMenu({});
    expect(items().map((item) => item.textContent)).not.toContain("Replace as Commander");
  });

  it("moves with arrows, Home and End, and gives Escape back to the caller", async () => {
    const onClose = vi.fn();
    await renderMenu({ onClose, onChangePrinting: () => {} });
    await key(document.activeElement as Element, "ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    await key(document.activeElement as Element, "ArrowUp");
    expect(document.activeElement).toBe(items()[0]);
    await key(document.activeElement as Element, "End");
    expect(document.activeElement).toBe(items().at(-1));
    await key(document.activeElement as Element, "Home");
    expect(document.activeElement).toBe(items()[0]);
    await key(document.activeElement as Element, "Escape");
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it("hands the chosen board and printing action to the deck screen", async () => {
    const onMove = vi.fn();
    const onChangePrinting = vi.fn();
    await renderMenu({ onMove, onChangePrinting });
    await act(async () => items()[0]?.click());
    await act(async () => items()[1]?.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Move to"] button')?.click());
    expect(onMove).toHaveBeenCalledWith("sideboard");
    expect(onChangePrinting).toHaveBeenCalledTimes(1);
  });

  it("closes without stealing focus on an outside press", async () => {
    const onClose = vi.fn();
    await renderMenu({ onClose });
    await act(async () => void document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })));
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it("makes Remove card the last, red action and hands it to the deck screen", async () => {
    const onRemove = vi.fn();
    await renderMenu({ onRemove, onChangePrinting: () => {} });
    expect(items().map((item) => item.textContent)).toEqual(["Change printing…", "Move to…", "Remove card"]);
    const remove = items().at(-1)!;
    expect(remove.classList.contains("deck-context-menu-remove")).toBe(true);
    await act(async () => remove.click());
    expect(onRemove).toHaveBeenCalledTimes(1);
  });

  it("hides change printing for an unresolved card", async () => {
    await renderMenu({});
    expect(items().map((item) => item.textContent)).not.toContain("Change printing…");
  });

  it("explains and blocks the Commander quantity refusal on Move to commander", async () => {
    const onMoveToCommander = vi.fn();
    await renderMenu({
      onMoveToCommander,
      disabledBoards: { commander: "quantity must be 1" },
    });
    const commander = items().find((item) => item.textContent?.startsWith("Move to commander"))!;
    expect(commander.textContent).toBe("Move to commander (quantity must be 1)");
    expect(commander.getAttribute("aria-disabled")).toBe("true");
    expect(commander.title).toBe("quantity must be 1");
    await act(async () => commander.click());
    expect(onMoveToCommander).not.toHaveBeenCalled();
  });

  it("offers Move to commander only when the caller marks the card eligible", async () => {
    await renderMenu({});
    expect(items().map((item) => item.textContent)).not.toContain("Move to commander");
    const onMoveToCommander = vi.fn();
    await renderMenu({ onMoveToCommander });
    const move = items().find((item) => item.textContent === "Move to commander")!;
    await act(async () => move.click());
    expect(onMoveToCommander).toHaveBeenCalledTimes(1);
  });

  it("shows no Replace as Commander for a card already in the command zone", async () => {
    // The deck screen withholds both props for a Commander board card, even when another
    // Commander exists, so the menu renders neither a move nor a replace item for it.
    await renderMenu({ entry: { ...entry, board: "commander" }, onRemove: () => {} });
    expect(items().map((item) => item.textContent)).toEqual(["Move to…", "Remove card"]);
  });

  it("ignores the scroll event a click leaves behind after the menu is positioned", async () => {
    const onClose = vi.fn();
    Object.defineProperty(window, "scrollY", { value: 120, configurable: true });
    await renderMenu({ onClose });
    await act(async () => void document.dispatchEvent(new Event("scroll", { bubbles: true })));
    expect(onClose).not.toHaveBeenCalled();
    Object.defineProperty(window, "scrollY", { value: 320, configurable: true });
    await act(async () => void document.dispatchEvent(new Event("scroll", { bubbles: true })));
    expect(onClose).toHaveBeenCalledWith(false);
  });

  it("keeps the menu open when scroll anchoring leaves its row in place", async () => {
    const row = document.createElement("div");
    row.dataset.entryId = entry.entryId;
    container.before(row);
    const position = vi.spyOn(row, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 426.7, 100, 24));
    const onClose = vi.fn();
    const documentScroll = () => void document.dispatchEvent(new Event("scroll", { bubbles: true }));
    try {
      Object.defineProperty(window, "scrollY", { value: 259, configurable: true });
      await renderMenu({ onClose });
      Object.defineProperty(window, "scrollY", { value: 290, configurable: true });
      position.mockReturnValue(new DOMRect(0, 427.4, 100, 24));
      await act(async () => documentScroll());
      expect(onClose).not.toHaveBeenCalled();
      Object.defineProperty(window, "scrollY", { value: 259, configurable: true });
      position.mockReturnValue(new DOMRect(0, 458.4, 100, 24));
      await act(async () => documentScroll());
      expect(onClose).toHaveBeenCalledWith(false);
    } finally {
      row.remove();
    }
  });

  it("moves Tab to the next focusable after the row and Shift+Tab before it", async () => {
    const before = document.createElement("button");
    before.textContent = "Before";
    document.body.append(before);
    const row = document.createElement("div");
    row.dataset.entryId = entry.entryId;
    const first = document.createElement("button");
    first.textContent = "First";
    const last = document.createElement("button");
    last.textContent = "Last";
    row.append(first, last);
    const after = document.createElement("button");
    after.textContent = "After";
    document.body.append(row, after);
    // Mirror the app: the menu is rendered after the deck rows.
    document.body.append(container);
    await renderMenu({});
    const forward = new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true });
    await act(async () => void (document.activeElement as Element).dispatchEvent(forward));
    expect(forward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(after);

    await act(async () => items()[0]?.focus());
    const backward = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
    await act(async () => void (document.activeElement as Element).dispatchEvent(backward));
    expect(backward.defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(before);
    before.remove();
    row.remove();
    after.remove();
  });

  it("closes on a right-click inside, never runs the action, and restores the opener", async () => {
    const opener = document.createElement("button");
    opener.dataset.entryId = entry.entryId;
    document.body.append(opener);
    opener.focus();
    const focus = vi.spyOn(opener, "focus");
    const onMove = vi.fn();
    const onClose = vi.fn((restoreFocus?: boolean) => {
      if (restoreFocus) opener.focus();
    });
    await renderMenu({ onMove, onClose });

    const onItem = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => void items()[0]!.dispatchEvent(onItem));
    expect(onItem.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledWith(false);
    expect(onMove).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);
    expect(focus).toHaveBeenCalledWith({ preventScroll: true });

    onClose.mockClear();
    const onPadding = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => void container.querySelector('[role="menu"]')!.dispatchEvent(onPadding));
    expect(onPadding.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledWith(false);
    expect(onMove).not.toHaveBeenCalled();

    await act(async () => items()[0]?.click());
    await act(async () => container.querySelectorAll<HTMLButtonElement>('[aria-label="Move to"] button')[0]?.click());
    expect(onMove).toHaveBeenCalledWith("sideboard");
    opener.remove();
  });
});
