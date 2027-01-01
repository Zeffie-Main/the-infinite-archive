// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardsScreen } from "./CardsScreen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const oracleId = "10000000-0000-4000-8000-000000000001";

describe("card search suggestions", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (path: string) => {
        if (path.startsWith("/api/cards/search?"))
          return new Response(
            JSON.stringify({
              matches: [
                { oracleId, canonicalName: "Sol Ring", matchedName: "Sol Ring", matchKind: "primary" },
                {
                  oracleId: "10000000-0000-4000-8000-000000000002",
                  canonicalName: "Solitude",
                  matchedName: "Solitude",
                  matchKind: "primary",
                  cardKind: "Plane",
                },
              ],
            }),
          );
        if (path.startsWith("/api/cards/directory?"))
          return new Response(JSON.stringify({ offset: 0, limit: 60, totalCards: 0, cards: [] }));
        return new Response("{}", { status: 404 });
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
  });

  const flush = (ms = 30) => act(async () => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const list = () => container.querySelector<HTMLUListElement>(".search-results");
  const suggestions = () => [...(list()?.querySelectorAll<HTMLButtonElement>("button") ?? [])];

  async function renderScreen(onPushCardsRoute = vi.fn()) {
    await act(async () =>
      root.render(
        <CardsScreen
          writeToken="token"
          route={{ view: "cards" }}
          active
          cardNameCount={null}
          onPushCardsRoute={onPushCardsRoute}
          onReplaceCard={() => {}}
          onCloseCard={() => {}}
        />,
      ),
    );
    await flush();
    return onPushCardsRoute;
  }

  async function typeCardName(value: string, refocus = true) {
    const input = container.querySelector<HTMLInputElement>("#catalog-search");
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    if (!input || !setter) throw new Error("card name search missing");
    await act(async () => {
      if (refocus) input.focus();
      setter.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await flush(250);
    return input;
  }

  it("closes on Tab and on blur, and keeps the list open for a suggestion pick", async () => {
    const push = await renderScreen();
    const input = await typeCardName("sol");
    expect(suggestions()).toHaveLength(2);

    // Pressing Enter submits the search; the open list must not follow it.
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
    });
    await flush();
    expect(list()).toBeNull();

    // Click-away (focus leaves for nothing) also closes it.
    await typeCardName("soli");
    expect(list()).not.toBeNull();
    await act(async () => input.blur());
    expect(list()).toBeNull();

    // Focus entering a suggestion is the pointer-pick path, so it stays open.
    await typeCardName("sol ring");
    const first = suggestions()[0];
    if (!first) throw new Error("suggestion missing");
    await act(async () => first.focus());
    expect(list()).not.toBeNull();
    await act(async () => first.click());
    expect(push).toHaveBeenCalledWith(`#cards/card/${oracleId}`);
  });

  it("shows no second line for an ordinary card and the card kind for a plane", async () => {
    await renderScreen();
    await typeCardName("sol");
    const rows = suggestions();
    expect(rows[0]?.querySelector("small")).toBeNull();
    expect(rows[1]?.querySelector("small")?.textContent).toBe("Plane");
  });

  it("moves into and through the list with the arrow keys and closes it on Escape", async () => {
    await renderScreen();
    const input = await typeCardName("sol");
    const key = (target: Element, name: string) =>
      act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true })));

    await key(input, "ArrowDown");
    expect(document.activeElement).toBe(suggestions()[0]);
    expect(list()).not.toBeNull();

    await key(suggestions()[0]!, "ArrowDown");
    expect(document.activeElement).toBe(suggestions()[1]);

    await key(suggestions()[1]!, "Escape");
    expect(list()).toBeNull();
    expect(document.activeElement).toBe(input);

    // The field kept focus, so only the onChange reset can reopen the list.
    await typeCardName("solo", false);
    expect(document.activeElement).toBe(input);
    expect(list()).not.toBeNull();
  });
});
