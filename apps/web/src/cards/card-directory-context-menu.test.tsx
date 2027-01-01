// @vitest-environment happy-dom
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CardDirectoryItem } from "../shared/types.js";
import { AddToDeckAction } from "../decks/add-to-deck.js";
import { CardDirectoryTile } from "./card-directory.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const card = {
  oracleId: "11111111-1111-4111-8111-111111111111",
  canonicalName: "Fixture Card",
  matchedName: "Fixture Card",
  matchKind: "primary" as const,
  printingId: "22222222-2222-4222-8222-222222222222",
};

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
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

async function render(element: ReactElement) {
  await act(async () => root.render(element));
  await flush();
}

const tile = () => container.querySelector(".card-directory-option");
const trigger = () => container.querySelector<HTMLButtonElement>(".add-to-deck-trigger");
const panel = () => document.querySelector<HTMLElement>(".add-to-deck-panel");
const menu = () => document.querySelector<HTMLElement>('[role="menu"]');
const menuItems = () => [...(menu()?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
const optionLabels = () => menuItems().map((item) => item.textContent);

function click(element: Element | null | undefined) {
  if (!element) throw new Error("missing element");
  return act(async () => element.dispatchEvent(new MouseEvent("click", { bubbles: true })));
}

function key(element: Element | null | undefined, name: string) {
  if (!element) throw new Error("missing element");
  return act(async () =>
    element.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })),
  );
}

async function contextMenu(target: Element, x = 40, y = 50) {
  const event = new MouseEvent("contextmenu", {
    bubbles: true,
    cancelable: true,
    button: 2,
    clientX: x,
    clientY: y,
  });
  await act(async () => void target.dispatchEvent(event));
  return event;
}

const renderTile = (writeToken: string) =>
  render(<CardDirectoryTile card={card} view="grid" sort="name" writeToken={writeToken} onChoose={() => {}} />);

describe("a digital card's tile (#463)", () => {
  const renderVersion = (facts: Partial<CardDirectoryItem>) =>
    render(
      <CardDirectoryTile
        card={{ ...card, ...facts }}
        view="grid"
        sort="name"
        writeToken="t"
        anyPrinting
        onChoose={() => {}}
      />,
    );
  const tags = () => [...container.querySelectorAll(".tag")].map((item) => item.textContent);

  it("is labeled, and both ways to add it say why it can't be added", async () => {
    await renderVersion({ platforms: ["arena"], versionKind: "rebalanced" });
    expect(tags()).toEqual(["Arena", "Rebalanced"]);
    await click(trigger());
    const reason = "This card is only on Arena, so it can't go in a paper deck or wishlist.";
    expect(optionLabels()).toEqual([reason]);
    expect(document.activeElement).toBe(menuItems()[0]);
    expect(menuItems()[0]?.getAttribute("aria-disabled")).toBe("true");
    await click(menuItems()[0]);
    await key(document.activeElement, "Enter");
    expect(panel()).toBeNull();
    expect(menu()).not.toBeNull();
    await key(document.activeElement, "Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await contextMenu(tile()!);
    expect(optionLabels()).toEqual([reason]);
  });

  it("shows no label for a paper or unknown card, and still refuses the unknown one", async () => {
    await renderVersion({ platforms: ["paper", "arena"], versionKind: "paper" });
    expect(tags()).toEqual([]);
    await click(trigger());
    expect(optionLabels()).toHaveLength(3);
    await click(trigger());
    await renderVersion({ platforms: [], versionKind: "unknown" });
    expect(tags()).toEqual([]);
    expect(container.textContent).not.toContain("Paper");
    await click(trigger());
    expect(optionLabels()).toEqual([
      "No paper version of this card is known, so it can't go in a paper deck or wishlist.",
    ]);
  });
});

describe("Cards tile right-click menu", () => {
  it("opens the same items as the + menu at the pointer and restores focus on Escape", async () => {
    await renderTile("write-token");
    await click(trigger());
    const plusItems = optionLabels();
    expect(plusItems).toHaveLength(3);
    expect(plusItems[2]).toBe("Add to wishlist…");
    await key(document.activeElement, "Escape");
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    const event = await contextMenu(tile()!.querySelector(".card-directory-image")!);
    expect(event.defaultPrevented).toBe(true);
    expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
    expect(trigger()?.getAttribute("aria-haspopup")).toBe("menu");
    expect(optionLabels()).toEqual(plusItems);
    expect(menu()!.style.left).toBe("40px");
    expect(menu()!.style.top).toBe("50px");

    // Choosing an item enters the same New deck form the + menu shows.
    await click(menuItems()[0]);
    expect(panel()?.querySelector("input")).not.toBeNull();

    await key(document.activeElement, "Escape");
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("opens from the contextmenu event a keyboard Shift+F10 fires on a focused tile control", async () => {
    await renderTile("write-token");
    const focused = tile()!.querySelector<HTMLButtonElement>(".card-directory-select")!;
    focused.focus();
    // Browsers translate Shift+F10 / the ContextMenu key into this bubbling event.
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 0, clientY: 0 });
    await act(async () => void focused.dispatchEvent(event));

    expect(event.defaultPrevented).toBe(true);
    expect(menu()).not.toBeNull();
    expect(document.activeElement).toBe(menuItems()[0]);
  });

  it("keeps its own panel scroll open and closes on a page scroll", async () => {
    await renderTile("write-token");
    await contextMenu(tile()!);
    await click(menuItems()[0]);
    const opened = panel()!;

    await act(async () => void opened.dispatchEvent(new Event("scroll")));
    expect(panel()).toBe(opened);

    await act(async () => void document.documentElement.dispatchEvent(new Event("scroll")));
    expect(panel()).toBeNull();
  });

  it("closes on an outside pointerdown", async () => {
    await renderTile("write-token");
    await contextMenu(tile()!);
    expect(menu()).not.toBeNull();

    await act(async () => void document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(menu()).toBeNull();
  });

  it("moves through the menu with arrow keys and Enter opens the focused form", async () => {
    await renderTile("write-token");
    await contextMenu(tile()!);
    expect(document.activeElement).toBe(menuItems()[0]);
    await key(document.activeElement, "ArrowDown");
    expect(document.activeElement).toBe(menuItems()[1]);
    await key(document.activeElement, "Enter");
    expect(menu()).toBeNull();
    expect(panel()).not.toBeNull();
    expect(panel()!.querySelector(".add-to-deck-panel-heading strong")?.textContent).toBe("Add to deck");
    expect(panel()!.querySelector("select")).not.toBeNull();
    await key(document.activeElement, "Escape");
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("closes the + menu on a second click without reopening it", async () => {
    await renderTile("write-token");
    await click(trigger());
    expect(menu()).not.toBeNull();
    expect(trigger()?.getAttribute("aria-expanded")).toBe("true");
    await click(trigger());
    expect(menu()).toBeNull();
    expect(trigger()?.getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(trigger());
  });

  it("Back returns to the menu at the same place and keeps focus return", async () => {
    await renderTile("write-token");
    await contextMenu(tile()!, 40, 50);
    expect(menu()!.style.left).toBe("40px");
    expect(menu()!.style.top).toBe("50px");
    await click(menuItems()[0]);
    const back = [...panel()!.querySelectorAll("button")].find((item) => item.textContent?.trim() === "Back");
    await click(back);
    expect(panel()).toBeNull();
    expect(menu()).not.toBeNull();
    expect(menu()!.style.left).toBe("40px");
    expect(menu()!.style.top).toBe("50px");
    expect(optionLabels()).toHaveLength(3);
    expect(document.activeElement).toBe(menuItems()[0]);
    await key(document.activeElement, "Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("leaves the native menu alone when there is no + button or write token", async () => {
    await renderTile("");
    expect(trigger()).toBeNull();

    const event = await contextMenu(tile()!);
    expect(event.defaultPrevented).toBe(false);
    expect(menu()).toBeNull();
  });
});

describe("Add to binder from the card menu", () => {
  const renderBinderTile = (extra: Partial<CardDirectoryItem> = {}, onAddToBinder = () => {}) =>
    render(
      <CardDirectoryTile
        card={{ ...card, ...extra }}
        view="grid"
        sort="name"
        writeToken="write-token"
        anyPrinting
        onChoose={() => {}}
        onAddToBinder={onAddToBinder}
      />,
    );

  it("puts Add to binder… in order, closes the menu and returns focus to the + button", async () => {
    const onAddToBinder = vi.fn();
    await renderBinderTile({}, onAddToBinder);
    await click(trigger());
    expect(optionLabels()).toEqual(["Add to new deck…", "Add to existing deck…", "Add to binder…", "Add to wishlist…"]);
    expect(menuItems()).toHaveLength(4);
    await key(document.activeElement, "Escape");
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    await click(trigger());
    await click(menuItems()[2]);
    expect(menu()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(onAddToBinder).toHaveBeenCalledTimes(1);
  });

  it("disables Add to binder… when the printing id is missing", async () => {
    const onAddToBinder = vi.fn();
    await renderBinderTile({ printingId: undefined }, onAddToBinder);
    await click(trigger());
    const binder = menuItems().find((item) => item.textContent === "Add to binder…")!;
    expect(binder.getAttribute("aria-disabled")).toBe("true");
    await click(binder);
    expect(menu()).not.toBeNull();
    expect(onAddToBinder).not.toHaveBeenCalled();
    await key(document.activeElement, "Escape");
    expect(menu()).toBeNull();
  });

  it("keeps only the refusal item for a digital-only card", async () => {
    await renderBinderTile({ platforms: ["arena"], versionKind: "rebalanced" });
    await click(trigger());
    expect(optionLabels()).toEqual(["This card is only on Arena, so it can't go in a paper deck or wishlist."]);
    expect(menuItems()[0]?.getAttribute("aria-disabled")).toBe("true");
  });

  it("does not add the binder entry to the non-compact card view menu", async () => {
    await render(
      <AddToDeckAction
        card={{
          cardName: "Fixture Card",
          oracleId: card.oracleId,
          printingId: card.printingId,
          finish: "nonfoil",
        }}
        writeToken="token"
        onAddToBinder={() => {}}
      />,
    );
    await click(container.querySelector<HTMLButtonElement>(".add-to-deck-trigger")!);
    expect(optionLabels()).toEqual(["Add to new deck…", "Add to existing deck…", "Add to wishlist…"]);
    expect(optionLabels()).not.toContain("Add to binder…");
    expect([...container.querySelectorAll("button")].map((item) => item.textContent?.trim())).toContain(
      "Add to binder",
    );
  });
});
