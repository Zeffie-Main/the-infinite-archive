// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ContextMenu, type ContextMenuAction } from "./context-menu.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("shared context menu", () => {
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
    document.documentElement.scrollTop = 0;
  });

  async function renderMenu(actions: ContextMenuAction[], onClose = vi.fn()) {
    await act(async () =>
      root.render(<ContextMenu label="Alpha actions" x={20} y={30} actions={actions} onClose={onClose} />),
    );
    return onClose;
  }
  const items = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
  const key = (target: Element | Document, name: string) =>
    act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));

  it("keeps the action order, focuses the first item, and marks the destructive last item red", async () => {
    await renderMenu([
      { label: "Edit", onSelect: () => {} },
      { label: "Export", onSelect: () => {} },
      { label: "Delete", danger: true, onSelect: () => {} },
    ]);
    expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Alpha actions");
    expect(items().map((item) => item.textContent)).toEqual(["Edit", "Export", "Delete"]);
    expect(document.activeElement).toBe(items()[0]);
    expect(items()[2]?.className).toBe("deck-context-menu__danger");
  });

  it("moves with arrows and Home/End, and Escape restores focus", async () => {
    const onClose = await renderMenu([
      { label: "Edit", onSelect: () => {} },
      { label: "Export", onSelect: () => {} },
      { label: "Delete", danger: true, onSelect: () => {} },
    ]);
    await key(items()[0]!, "ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    await key(items()[1]!, "End");
    expect(document.activeElement).toBe(items()[2]);
    await key(items()[2]!, "Home");
    expect(document.activeElement).toBe(items()[0]);
    await key(items()[0]!, "ArrowUp");
    expect(document.activeElement).toBe(items()[2]);

    await key(items()[2]!, "Escape");
    expect(onClose).toHaveBeenCalledWith(true);
  });

  it("hands a chosen action to the caller after asking for focus restoration", async () => {
    const order: string[] = [];
    const onClose = await renderMenu(
      [
        { label: "Disassemble", danger: true, onSelect: () => order.push("action") },
        { label: "Never", disabled: true, onSelect: () => order.push("disabled") },
      ],
      vi.fn(() => order.push("close")),
    );
    await act(async () => items()[0]?.click());
    expect(order).toEqual(["close", "action"]);
    expect(onClose).toHaveBeenCalledWith(true);

    await act(async () => items()[1]?.click());
    expect(order).toEqual(["close", "action"]);
    expect(items()[1]?.getAttribute("aria-disabled")).toBe("true");
  });

  it("returns to the opener on Tab and closes without restoring focus on an outside pointer press or a scroll", async () => {
    const tabClose = await renderMenu([{ label: "Edit", onSelect: () => {} }]);
    await key(items()[0]!, "Tab");
    expect(tabClose).toHaveBeenCalledWith(true);

    const pointerClose = await renderMenu([{ label: "Edit", onSelect: () => {} }]);
    await act(async () => void document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    expect(pointerClose).toHaveBeenCalledWith(false);

    const scrollClose = await renderMenu([{ label: "Edit", onSelect: () => {} }]);
    const documentScroll = () => void document.dispatchEvent(new Event("scroll", { bubbles: true }));
    await act(async () => documentScroll());
    expect(scrollClose).not.toHaveBeenCalled();
    document.documentElement.scrollTop = 120;
    await act(async () => documentScroll());
    expect(scrollClose).toHaveBeenCalledWith(false);
  });

  it("activates with Enter or Space and ignores a disabled item from the keyboard", async () => {
    const onSelect = vi.fn();
    const onDisabled = vi.fn();
    const onClose = await renderMenu(
      [
        { label: "Edit", onSelect },
        { label: "Delete", disabled: true, danger: true, onSelect: onDisabled },
      ],
      vi.fn(),
    );

    await act(async () => items()[1]?.focus());
    await key(items()[1]!, "Enter");
    await key(items()[1]!, " ");
    expect(onDisabled).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => items()[0]?.focus());
    await key(items()[0]!, "Enter");
    expect(onClose).toHaveBeenCalledWith(true);
    expect(onSelect).toHaveBeenCalledTimes(1);

    await key(items()[0]!, " ");
    expect(onSelect).toHaveBeenCalledTimes(2);
  });

  it("closes on a right-click inside, never runs the item, and restores the opener", async () => {
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    const onSelect = vi.fn();
    const onClose = vi.fn((restoreFocus?: boolean) => {
      if (restoreFocus) opener.focus();
    });
    await renderMenu([{ label: "Edit", onSelect }], onClose);

    const onItem = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => void items()[0]!.dispatchEvent(onItem));
    expect(onItem.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledWith(true);
    expect(onSelect).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(opener);

    onClose.mockClear();
    const onPadding = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => void container.querySelector('[role="menu"]')!.dispatchEvent(onPadding));
    expect(onPadding.defaultPrevented).toBe(true);
    expect(onClose).toHaveBeenCalledWith(true);
    expect(onSelect).not.toHaveBeenCalled();

    await act(async () => items()[0]?.click());
    expect(onSelect).toHaveBeenCalledTimes(1);
    opener.remove();
  });
});
