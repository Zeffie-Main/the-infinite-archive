// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardListText, CopyCardListButton } from "./copy-card-list.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const lines = [
  { name: "Sol Ring", quantity: 1 },
  { name: "Arcane Signet", quantity: 2 },
  { name: "Sol Ring", quantity: 2 },
];
const expected = "3 Sol Ring\n2 Arcane Signet";

const setClipboard = (writeText: (text: string) => Promise<void>) => {
  Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText } });
};

describe("cardListText", () => {
  it("adds up the same name, keeps first-seen order and has no trailing newline", () => {
    expect(cardListText(lines)).toBe(expected);
    expect(cardListText([])).toBe("");
  });
});

describe("CopyCardListButton", () => {
  let container: HTMLDivElement;
  let root: Root | undefined;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
  });

  afterEach(async () => {
    if (root) await act(async () => root!.unmount());
    root = undefined;
    container.remove();
    vi.useRealTimers();
    Reflect.deleteProperty(navigator, "clipboard");
  });

  const render = async (props = { lines, label: "Copy missing cards" }) => {
    root = createRoot(container);
    await act(async () => root!.render(<CopyCardListButton {...props} />));
  };
  const button = () => container.querySelector<HTMLButtonElement>("button");

  it("copies the exact text, shows Copied for two seconds and goes back", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    setClipboard(writeText);
    await render();
    await act(async () => button()!.click());
    expect(writeText).toHaveBeenCalledWith(expected);
    expect(button()!.textContent).toBe("Copied");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("Copied.");
    await act(async () => {
      vi.advanceTimersByTime(1999);
    });
    expect(button()!.textContent).toBe("Copied");
    await act(async () => {
      vi.advanceTimersByTime(1);
    });
    expect(button()!.textContent).toBe("Copy missing cards");
    expect(container.querySelector('[role="status"]')?.textContent).toBe("");
  });

  it("shows an alert and a selected read-only textarea when copying is blocked", async () => {
    setClipboard(() => Promise.reject(new Error("blocked")));
    await render();
    await act(async () => button()!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Copying was blocked. Select the list and copy it yourself.",
    );
    const area = container.querySelector<HTMLTextAreaElement>('textarea[aria-label="Missing cards"]')!;
    expect(area).not.toBeNull();
    expect(area.readOnly).toBe(true);
    expect(area.value).toBe(expected);
    expect(document.activeElement).toBe(area);
    expect(area.selectionStart).toBe(0);
    expect(area.selectionEnd).toBe(expected.length);
  });

  it("treats an unavailable clipboard as blocked", async () => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: undefined });
    await render();
    await act(async () => button()!.click());
    expect(container.querySelector('[role="alert"]')?.textContent).toBe(
      "Copying was blocked. Select the list and copy it yourself.",
    );
    expect(container.querySelector('textarea[aria-label="Missing cards"]')).not.toBeNull();
  });

  it("leaves no timer after unmount", async () => {
    vi.useFakeTimers();
    setClipboard(async () => {});
    await render();
    await act(async () => button()!.click());
    expect(vi.getTimerCount()).toBe(1);
    await act(async () => root!.unmount());
    root = undefined;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("renders nothing for an empty list", async () => {
    await render({ lines: [], label: "Copy missing cards" });
    expect(container.textContent).toBe("");
  });
});
