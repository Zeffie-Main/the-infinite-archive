// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DeckBarSummary, publishDeckBar, useDeckTitleVisible } from "./deck-compact-bar.js";

let container: HTMLDivElement;
let root: Root;
let observers: { callback: IntersectionObserverCallback; options?: IntersectionObserverInit }[] = [];

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  observers = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback, options?: IntersectionObserverInit) {
        observers.push({ callback, options });
      }
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    },
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("shows the saved-deck line only after the page title leaves the top bar, then hides it again", async () => {
  const targets: (HTMLElement | null)[] = [];
  await act(async () =>
    root.render(
      <>
        <DeckBarSummary deckName="Counter Intelligence" onDetails={(target) => targets.push(target)} />
        <div className="deck-page-title" />
      </>,
    ),
  );
  const line = container.querySelector<HTMLElement>(".deck-bar-summary")!;
  expect(line.classList.contains("is-visible")).toBe(false);
  expect(line.getAttribute("aria-hidden")).toBe("true");
  expect(line.hasAttribute("inert")).toBe(true);
  expect(targets.at(-1)).toBeNull();

  const observer = observers.at(-1)!;
  expect(observer.options?.rootMargin).toMatch(/^-\d+(?:\.\d+)?px 0px 0px 0px$/);
  await act(async () =>
    observer.callback([{ isIntersecting: false } as IntersectionObserverEntry], {} as IntersectionObserver),
  );
  expect(line.classList.contains("is-visible")).toBe(true);
  expect(line.getAttribute("aria-hidden")).toBe("false");
  expect(line.querySelector(".deck-bar-summary-name")?.textContent).toBe("Counter Intelligence");
  expect(targets.at(-1)).toBe(line.querySelector(".deck-bar-summary-details"));

  await act(async () =>
    observer.callback([{ isIntersecting: true } as IntersectionObserverEntry], {} as IntersectionObserver),
  );
  expect(line.classList.contains("is-visible")).toBe(false);
  expect(targets.at(-1)).toBeNull();
});

it("keeps the title state off when the hook is disabled", async () => {
  function Disabled() {
    return <span data-visible={useDeckTitleVisible(false)} />;
  }
  await act(async () => root.render(<Disabled />));
  expect(container.querySelector("span")?.dataset.visible).toBe("true");
  expect(observers).toHaveLength(0);
});

it("republishes the height when an open top panel removes the bar's top padding", () => {
  let notify: ResizeObserverCallback | undefined;
  const observe = vi.fn();
  class ResizeObserverStub {
    constructor(callback: ResizeObserverCallback) {
      notify = callback;
    }
    observe = observe;
    disconnect = vi.fn();
  }
  vi.stubGlobal("ResizeObserver", ResizeObserverStub);
  vi.stubGlobal(
    "MutationObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  const screen = document.createElement("div");
  screen.className = "decks-screen";
  const summary = document.createElement("div");
  summary.className = "deck-validation-summary";
  const bar = document.createElement("div");
  bar.className = "deck-construction-controls";
  bar.style.paddingTop = "16px";
  bar.style.paddingBottom = "7px";
  let height = 67;
  Object.defineProperty(bar, "offsetHeight", { configurable: true, get: () => height });
  screen.append(summary, bar);
  document.body.append(screen);
  try {
    const cleanup = publishDeckBar(bar);
    expect(observe).toHaveBeenCalledWith(bar, { box: "border-box" });
    const root = document.documentElement;
    expect(root.style.getPropertyValue("--deck-bar-height")).toBe("67px");
    expect(bar.style.getPropertyValue("--deck-bar-inset")).toBe("16px");
    expect(root.style.getPropertyValue("--deck-bar-tail")).toBe("7px");
    // An open top panel removes top padding; the border box shrinks while the content box stays.
    height = 43;
    bar.style.paddingTop = "0px";
    notify?.([], {} as ResizeObserver);
    expect(root.style.getPropertyValue("--deck-bar-height")).toBe("43px");
    cleanup();
    expect(root.style.getPropertyValue("--deck-bar-height")).toBe("");
  } finally {
    screen.remove();
  }
});
