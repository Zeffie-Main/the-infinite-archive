// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QuickOptions } from "./quick-options.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

function Harness({ initial = true, onChange = () => {} }: { initial?: boolean; onChange?: (value: boolean) => void }) {
  const [value, setValue] = useState(initial);
  return (
    <QuickOptions
      groupPrintings={value}
      onChange={(next) => {
        setValue(next);
        onChange(next);
      }}
    />
  );
}

describe("search quick options", () => {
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
  });

  const toggle = () => container.querySelector<HTMLButtonElement>(".quick-options-toggle")!;
  const panel = () => container.querySelector<HTMLDivElement>(".quick-options-panel")!;
  const pill = (name: string) =>
    [...panel().querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === name)!;

  it("opens a labelled Show box with the two pressed pills and closes on a second click", async () => {
    await act(async () => root.render(<Harness />));
    expect(toggle().getAttribute("aria-label")).toBe("Search options");
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(panel().hidden).toBe(true);

    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(panel().hidden).toBe(false);
    expect(panel().querySelector(".quick-options-label")?.textContent).toBe("Show");
    expect(panel().querySelector('[role="group"]')?.getAttribute("aria-label")).toBe("Show");
    expect(pill("One per card").getAttribute("aria-pressed")).toBe("true");
    expect(pill("Every printing").getAttribute("aria-pressed")).toBe("false");

    await act(async () => toggle().click());
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(panel().hidden).toBe(true);
  });

  it("closes on Escape and returns focus to the button", async () => {
    await act(async () => root.render(<Harness />));
    await act(async () => toggle().click());
    pill("Every printing").focus();
    expect(document.activeElement).toBe(pill("Every printing"));

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(panel().hidden).toBe(true);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    expect(document.activeElement).toBe(toggle());
  });

  it("closes on an outside pointerdown but not inside, and keeps the box open after a choice", async () => {
    const onChange = vi.fn();
    await act(async () => root.render(<Harness initial onChange={onChange} />));
    await act(async () => toggle().click());

    await act(async () => {
      panel().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(panel().hidden).toBe(false);

    await act(async () => pill("Every printing").click());
    expect(onChange).toHaveBeenCalledWith(false);
    expect(panel().hidden).toBe(false);
    expect(pill("Every printing").getAttribute("aria-pressed")).toBe("true");
    expect(pill("One per card").getAttribute("aria-pressed")).toBe("false");

    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(panel().hidden).toBe(true);
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
  });
});
