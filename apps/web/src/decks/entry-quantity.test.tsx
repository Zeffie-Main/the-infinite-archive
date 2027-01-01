// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DeckEntryQuantity } from "./entry-quantity.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("DeckEntryQuantity keyboard editing", () => {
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
    vi.restoreAllMocks();
  });

  const render = async (onSave: (quantity: number) => Promise<string>, quantity = 5) => {
    await act(async () => {
      root.render(<DeckEntryQuantity name="Fixture Card" quantity={quantity} disabled={false} onSave={onSave} />);
    });
  };

  const trigger = () => container.querySelector<HTMLButtonElement>(".deck-entry-quantity-trigger");
  const input = () => container.querySelector<HTMLInputElement>(".deck-entry-quantity-input");

  const change = (field: HTMLInputElement, value: string) =>
    act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
      if (!setter) throw new Error("missing input value setter");
      setter.call(field, value);
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });

  const press = (field: HTMLElement, key: string) =>
    act(async () => {
      field.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
    });

  it("commits on Enter and keeps focus on the quantity trigger, while blur still commits for the mouse", async () => {
    const onSave = vi.fn(async () => "Save failed");
    await render(onSave);
    await act(async () => trigger()?.click());
    expect(document.activeElement).toBe(input());
    await change(input()!, "7");
    await press(input()!, "Enter");
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave).toHaveBeenCalledWith(7);
    expect(trigger()).not.toBeNull();
    expect(document.activeElement).toBe(trigger());

    await act(async () => trigger()?.click());
    await change(input()!, "8");
    await act(async () => input()?.blur());
    expect(onSave).toHaveBeenCalledTimes(2);
    expect(onSave).toHaveBeenLastCalledWith(8);
    expect(trigger()).not.toBeNull();
  });

  it("keeps focus in the input on an invalid Enter and restores the old value with focus on Escape", async () => {
    const onSave = vi.fn(async () => "Save failed");
    await render(onSave);
    await act(async () => trigger()?.click());
    await change(input()!, "1.5");
    await press(input()!, "Enter");

    expect(onSave).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')?.textContent).toBe("Enter a whole number from 0 to 10,000.");
    expect(document.activeElement).toBe(input());

    await press(input()!, "Escape");
    expect(onSave).not.toHaveBeenCalled();
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(trigger()?.textContent).toBe("5");
    expect(document.activeElement).toBe(trigger());
  });
});
