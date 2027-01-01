// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardsScreen } from "./CardsScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("Cards search quick options", () => {
  let container: HTMLDivElement;
  let root: Root;
  let directoryRequests: URL[];

  beforeEach(() => {
    directoryRequests = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        const url = new URL(path, "http://127.0.0.1");
        if (url.pathname === "/api/cards/directory") {
          directoryRequests.push(url);
          return Response.json({ offset: 0, limit: 60, totalCards: 0, cards: [] });
        }
        if (url.pathname === "/api/cards/search") return Response.json({ matches: [] });
        if (url.pathname === "/api/sets/search") return Response.json({ matches: [] });
        return Response.json({ error: "Unexpected request" }, { status: 404 });
      }),
    );
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    localStorage.clear();
    vi.unstubAllGlobals();
  });

  const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
  const quickPanel = () => container.querySelector<HTMLElement>(".quick-options-panel")!;
  const filterPanel = () => container.querySelector<HTMLElement>(".cards-filter-overlay")!;
  const buttonIn = (scope: HTMLElement, name: string) =>
    [...scope.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent?.trim() === name)!;

  async function renderCards() {
    await act(async () =>
      root.render(
        <CardsScreen
          writeToken="token"
          route={{ view: "cards" }}
          active
          cardNameCount={null}
          onPushCardsRoute={() => {}}
          onReplaceCard={() => {}}
          onCloseCard={() => {}}
        />,
      ),
    );
    await flush();
  }

  it("swaps the submit key for the options box and keeps it in step with the Filters panel", async () => {
    await renderCards();
    expect(container.querySelector('[aria-label="Search card names"]')).toBeNull();
    expect(container.querySelector('[aria-label="Open top set match"]')).toBeNull();
    const optionsButton = container.querySelector<HTMLButtonElement>('[aria-label="Search options"]')!;
    expect(optionsButton).not.toBeNull();
    await act(async () => optionsButton.click());
    await flush();
    expect(quickPanel().querySelector(".quick-options-label")?.textContent).toBe("Show");
    expect(buttonIn(quickPanel(), "One per card").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(quickPanel(), "Every printing").getAttribute("aria-pressed")).toBe("false");

    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".search-filters-button")]
        .find((button) => button.textContent?.includes("Filters"))!
        .click(),
    );
    await flush();
    expect(buttonIn(filterPanel(), "One per card").getAttribute("aria-pressed")).toBe("true");

    await act(async () => buttonIn(quickPanel(), "Every printing").click());
    await flush();
    expect(buttonIn(quickPanel(), "Every printing").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(filterPanel(), "Every printing").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(filterPanel(), "One per card").getAttribute("aria-pressed")).toBe("false");
    await flush();
    expect(directoryRequests.at(-1)?.searchParams.get("groupPrintings")).toBe("0");

    await act(async () => buttonIn(filterPanel(), "One per card").click());
    await flush();
    expect(buttonIn(quickPanel(), "One per card").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(filterPanel(), "One per card").getAttribute("aria-pressed")).toBe("true");
    expect(buttonIn(filterPanel(), "Every printing").getAttribute("aria-pressed")).toBe("false");
    await flush();
    expect(directoryRequests.at(-1)?.searchParams.get("groupPrintings")).toBe("1");
  });

  it("shows neither submit key nor options button in Set mode while Enter still searches", async () => {
    await renderCards();
    await act(async () =>
      [...container.querySelectorAll<HTMLButtonElement>(".page-tabs button")]
        .find((button) => button.textContent?.trim() === "Set")!
        .click(),
    );
    await flush();
    expect(container.querySelector('[aria-label="Search options"]')).toBeNull();
    expect(container.querySelector('[aria-label="Open top set match"]')).toBeNull();
    expect(container.querySelector('[aria-label="Search card names"]')).toBeNull();
    const input = container.querySelector<HTMLInputElement>("#catalog-search")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Fixture Set");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush();
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flush();
  });
});
