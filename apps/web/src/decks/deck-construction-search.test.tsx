// @vitest-environment happy-dom
import { act, type ReactElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DeckCommanderSearchOverlay,
  DeckConstructionSearch,
  deckCardSearchId,
  deckCommanderSearchId,
} from "./deck-construction-search.js";
import { mixedImageAvailability } from "./mixed-image-availability.fixture.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deckId = "10000000-0000-4000-8000-000000000001";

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
  vi.unstubAllGlobals();
});

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 30)));

async function render(element: ReactElement) {
  await act(async () => root.render(element));
  await flush();
}

function changeInput(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
  if (!setter) throw new Error("missing input value setter");
  return act(async () => {
    setter.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

function jsonResponse(body: unknown) {
  return Promise.resolve(
    new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
  );
}

function renderCommander() {
  return render(
    <DeckCommanderSearchOverlay
      deckId={deckId}
      busy={false}
      onClose={() => {}}
      onAdd={() => true}
      onError={() => {}}
    />,
  );
}

const searchFixture = {
  oracleId: "10000000-0000-4000-8000-000000000001",
  canonicalName: "Fixture Dawn",
  matchedName: "Fixture Dawn",
  matchKind: "primary",
  sourceSnapshotId: "10000000-0000-4000-8000-000000000001",
  printingId: "20000000-0000-4000-8000-000000000002",
  defaultFinish: "nonfoil",
};

function renderSearch() {
  return render(
    <DeckConstructionSearch
      deckId={deckId}
      busy={false}
      collectionOnly={false}
      onCollectionOnlyChange={() => {}}
      onAdd={() => true}
      onError={() => {}}
      collectionToggle={<button type="button">Collection</button>}
    />,
  );
}

function clearSearchButton() {
  return container.querySelector<HTMLButtonElement>('button[aria-label="Clear card search"]');
}

/** React's onBlur is focusout, so move focus by hand to control relatedTarget. */
function focusOutOf(element: HTMLElement, relatedTarget: Element | null) {
  return act(async () => {
    element.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget }));
  });
}

/** The page search's Collection toggle owns its state, as the deck screen does. */
function CollectionOnlySearch() {
  const [collectionOnly, setCollectionOnly] = useState(false);
  return (
    <DeckConstructionSearch
      deckId={deckId}
      busy={false}
      collectionOnly={collectionOnly}
      onCollectionOnlyChange={setCollectionOnly}
      onAdd={() => true}
      onError={() => {}}
      collectionToggle={<button type="button">Collection</button>}
    />
  );
}

describe("deck construction search", () => {
  it.each([
    [
      "flavor",
      {
        ...searchFixture,
        matchKind: "printed",
        matchedName: "Flavor title",
        flavorPrinting: { setCode: "tst", collectorNumber: "42" },
      },
      "Flavor title",
      "Fixture Dawn",
    ],
    ["oracle", searchFixture, "Fixture Dawn", null],
    [
      "printed without flavor",
      { ...searchFixture, matchKind: "printed", matchedName: "Printed title" },
      "Fixture Dawn",
      "Printed as Printed title",
    ],
  ])("titles %s matches appropriately", async (_kind, match, title, subtitle) => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "Fixture", matches: [match] })),
    );
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-result-name")).not.toBeNull());
    const name = container.querySelector(".deck-construction-result-name")!;
    expect(name.firstChild?.textContent).toBe(title);
    if (subtitle) expect(name.querySelector("small")?.textContent).toContain(subtitle);
    else expect(name.querySelector("small")).toBeNull();
  });

  it("has one search field, no board selector, and a stable focus target", () => {
    const html = renderToString(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={() => true}
        onError={() => {}}
        collectionToggle={<button type="button">Collection</button>}
      />,
    );
    expect(html).toContain(`id="${deckCardSearchId}"`);
    expect(html).toContain('aria-label="Add cards to deck"');
    expect(html).not.toContain("Board");
    expect(html).not.toMatch(/<select/);
  });

  it("puts the collection-only switch inside the add-card input's right end and refetches when it switches", async () => {
    const searches: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        searches.push(url);
        return jsonResponse({
          query: "Fixture Dawn",
          matches: url.includes("collectionOnly=1")
            ? []
            : [
                {
                  oracleId: "10000000-0000-4000-8000-000000000001",
                  canonicalName: "Fixture Dawn",
                  matchedName: "Fixture Dawn",
                  matchKind: "primary",
                  sourceSnapshotId: "10000000-0000-4000-8000-000000000001",
                  printingId: "20000000-0000-4000-8000-000000000002",
                  defaultFinish: "nonfoil",
                },
              ],
        });
      }),
    );
    // This test protects the moved search filter: it sits inside the add-card
    // field, is a pressed-state button, and drives owned-only searches.
    await render(<CollectionOnlySearch />);
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search only cards in my collection"]',
    );
    expect(toggle).not.toBeNull();
    expect(toggle?.closest(".deck-construction-search-field")).not.toBeNull();
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    expect(toggle?.textContent).toContain("Collection only");
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    expect(input.compareDocumentPosition(toggle!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    vi.useFakeTimers();
    await changeInput(input, "Fixture Dawn");
    await act(async () => vi.advanceTimersByTimeAsync(180));
    vi.useRealTimers();
    await vi.waitFor(() => expect(searches).toHaveLength(1));
    expect(searches[0]).not.toContain("collectionOnly=1");
    // The call alone is not the visible state: results render after the response is parsed and committed.
    await vi.waitFor(() => expect(container.textContent).toContain("Fixture Dawn"));

    vi.useFakeTimers();
    await act(async () => toggle?.click());
    await act(async () => vi.advanceTimersByTimeAsync(180));
    vi.useRealTimers();
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
    await vi.waitFor(() => expect(searches).toHaveLength(2));
    expect(searches[1]).toContain("collectionOnly=1");
    await vi.waitFor(() => expect(container.textContent).toContain("No matching cards in your active collection."));

    vi.useFakeTimers();
    await act(async () => toggle?.click());
    await act(async () => vi.advanceTimersByTimeAsync(180));
    vi.useRealTimers();
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    await vi.waitFor(() => expect(searches).toHaveLength(3));
    expect(searches[2]).not.toContain("collectionOnly=1");
    await vi.waitFor(() => expect(container.textContent).toContain("Fixture Dawn"));
  });

  it("labels the in-field switch Collection only while keeping its collection search name", async () => {
    await render(<CollectionOnlySearch />);
    const toggle = container.querySelector<HTMLButtonElement>(
      'button[aria-label="Search only cards in my collection"]',
    );
    expect(toggle?.textContent).toBe("Collection only");
    expect(toggle?.getAttribute("title")).toBe("Search only cards in my collection");
    expect(toggle?.getAttribute("aria-pressed")).toBe("false");
    await act(async () => toggle?.click());
    expect(toggle?.getAttribute("aria-pressed")).toBe("true");
  });

  it.each([false, true])(
    "shows a failed search error with Retry in %s mode and keeps the empty result text",
    async (buildMode) => {
      let state: "fail" | "empty" | "match" = "fail";
      const onError = vi.fn();
      vi.stubGlobal(
        "fetch",
        vi.fn((input: RequestInfo | URL) => {
          if (String(input).startsWith("/api/collection/named/destinations")) return jsonResponse({ destinations: [] });
          if (state === "fail")
            return Promise.resolve(
              new Response(JSON.stringify({ error: "Fixture search failed" }), {
                status: 500,
                headers: { "content-type": "application/json" },
              }),
            );
          if (state === "empty") return jsonResponse({ query: "Nothing", matches: [] });
          return jsonResponse({ query: "Fixture Dawn", matches: [searchFixture] });
        }),
      );
      await render(
        <DeckConstructionSearch
          deckId={deckId}
          busy={false}
          buildMode={buildMode}
          collectionOnly={false}
          onCollectionOnlyChange={() => {}}
          onAdd={() => true}
          onError={onError}
          collectionToggle={<button type="button">Collection</button>}
        />,
      );
      const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
      await act(async () => input.focus());
      await changeInput(input, "Fixture Dawn");
      await vi.waitFor(() =>
        expect(container.querySelector('[role="alert"]')?.textContent).toContain("The card search failed."),
      );
      expect(container.textContent).not.toContain("No matching cards");
      expect(onError).toHaveBeenCalled();
      state = "match";
      const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
      expect(retry).toBeDefined();
      await act(async () => retry?.click());
      await vi.waitFor(() =>
        expect(container.querySelector(".deck-construction-result-name")?.textContent).toBe("Fixture Dawn"),
      );

      state = "empty";
      await changeInput(input, "Nothing");
      await vi.waitFor(() => expect(container.textContent).toContain("No matching cards in the active local catalog."));
      expect(container.querySelector('[role="alert"]')).toBeNull();
    },
  );

  it("shows a failed Commander search error with Retry", async () => {
    let fail = true;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        if (!String(input).startsWith("/api/cards/search")) return jsonResponse({ costs: {} });
        return fail
          ? Promise.resolve(
              new Response(JSON.stringify({ error: "Fixture search failed" }), {
                status: 500,
                headers: { "content-type": "application/json" },
              }),
            )
          : jsonResponse({ query: "Fixture Dawn", matches: [searchFixture] });
      }),
    );
    await renderCommander();
    const input = document.getElementById(deckCommanderSearchId) as HTMLInputElement;
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() =>
      expect(container.querySelector('[role="alert"]')?.textContent).toContain("The card search failed."),
    );
    expect(container.textContent).not.toContain("No matching cards");
    fail = false;
    const retry = [...container.querySelectorAll("button")].find((button) => button.textContent === "Retry");
    expect(retry).toBeDefined();
    await act(async () => retry?.click());
    await vi.waitFor(() => expect(container.textContent).toContain("Fixture Dawn"));
  });

  it("hides the suggestions when focus leaves the field and keeps the typed text", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "Fixture Dawn", matches: [searchFixture] })),
    );
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results")).not.toBeNull());

    await act(async () => input.blur());

    expect(container.querySelector(".deck-construction-results")).toBeNull();
    expect(input.value).toBe("Fixture Dawn");
  });

  it("keeps the suggestions open when focus moves into a result", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "Fixture Dawn", matches: [searchFixture] })),
    );
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results button")).not.toBeNull());
    const row = container.querySelector(".deck-construction-results button")!;

    await focusOutOf(input, row);

    expect(container.querySelector(".deck-construction-results")).not.toBeNull();
  });

  it("reopens the suggestions when the input is refocused", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "Fixture Dawn", matches: [searchFixture] })),
    );
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results")).not.toBeNull());
    await act(async () => input.blur());
    expect(container.querySelector(".deck-construction-results")).toBeNull();

    await act(async () => input.focus());

    expect(container.querySelector(".deck-construction-results")).not.toBeNull();
  });

  it("shows the X only with text, then clears the text and returns focus to the input", async () => {
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    expect(clearSearchButton()).toBeNull();

    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    expect(clearSearchButton()).not.toBeNull();

    await act(async () => clearSearchButton()?.click());

    expect(clearSearchButton()).toBeNull();
    expect(input.value).toBe("");
    expect(document.activeElement).toBe(input);
    expect(container.querySelector(".deck-construction-results")).toBeNull();
  });

  it("clears the query after a card is added", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "Fixture Dawn", matches: [searchFixture] })),
    );
    const onAdd = vi.fn(() => true);
    await render(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={onAdd}
        onError={() => {}}
        collectionToggle={<button type="button">Collection</button>}
      />,
    );
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results button")).not.toBeNull());

    await act(async () => container.querySelector<HTMLButtonElement>(".deck-construction-results button")?.click());

    expect(onAdd).toHaveBeenCalledTimes(1);
    expect(input.value).toBe("");
    expect(container.querySelector(".deck-construction-results")).toBeNull();
  });

  it("clearing an in-flight search leaves no stale results", async () => {
    const pending: Array<(response: Response) => void> = [];
    const fetchMock = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          pending.push(resolve);
        }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    expect(clearSearchButton()).not.toBeNull();

    await act(async () => clearSearchButton()?.click());
    await changeInput(input, "Fixture Dusk");
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    // The cleared query's response arrives while the new query is still searching.
    await act(async () => {
      pending[0]!(
        new Response(JSON.stringify({ query: "Fixture Dawn", matches: [searchFixture] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        }),
      );
    });
    await flush();

    expect(container.querySelector(".deck-construction-results")).not.toBeNull();
    expect(container.textContent).not.toContain("Fixture Dawn");
  });

  it("shows the alternate printed name beside the Oracle name when it matched", async () => {
    const flavor = {
      ...searchFixture,
      canonicalName: "Skrelv, Defector Mite",
      matchedName: "Plankton, Tiny Tyrant",
      matchKind: "printed",
    };
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "Plankton", matches: [flavor, searchFixture] })),
    );
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Plankton");
    await vi.waitFor(() => expect(container.querySelectorAll(".deck-construction-results button")).toHaveLength(2));
    const [alternate, plain] = [...container.querySelectorAll(".deck-construction-results button")];
    expect(alternate?.textContent).toContain("Skrelv, Defector Mite");
    expect(alternate?.querySelector(".deck-construction-result-alias")?.textContent).toBe(
      "Printed as Plankton, Tiny Tyrant",
    );
    expect(plain?.querySelector(".deck-construction-result-alias")).toBeNull();
  });

  it("shows a split-card result as its name only", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        jsonResponse({
          query: "Fixture Dawn",
          matches: [
            {
              oracleId: "10000000-0000-4000-8000-000000000001",
              canonicalName: "Fixture Dawn // Fixture Dusk",
              matchedName: "Fixture Dawn",
              matchKind: "face",
              faceIndex: 0,
              sourceSnapshotId: "10000000-0000-4000-8000-000000000001",
              printingId: "20000000-0000-4000-8000-000000000002",
              defaultFinish: "nonfoil",
            },
          ],
        }),
      ),
    );
    await render(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={() => true}
        onError={() => {}}
        collectionToggle={<button type="button">Collection</button>}
      />,
    );
    await changeInput(document.getElementById(deckCardSearchId) as HTMLInputElement, "Fixture Dawn");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results button")).not.toBeNull());
    const row = container.querySelector(".deck-construction-results button") as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    expect(row.textContent).toBe("Fixture Dawn // Fixture Dusk");
  });

  it("shows the Add-card art on the row and no separate hover preview", async () => {
    const printingId = "30000000-0000-4000-8000-000000000042";
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        jsonResponse({
          query: "Fixture Dawn",
          matches: [
            {
              ...searchFixture,
              addPrinting: { printingId, finish: "nonfoil", faceIndex: -1, imageSize: "normal", smallImage: true },
            },
          ],
        }),
      ),
    );
    await renderSearch();
    const input = document.getElementById(deckCardSearchId) as HTMLInputElement;
    await act(async () => input.focus());
    await changeInput(input, "Fixture Dawn");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results button")).not.toBeNull());
    const row = container.querySelector(".deck-construction-results button") as HTMLButtonElement;
    expect(row.querySelector<HTMLImageElement>(".deck-construction-result-thumb img")?.getAttribute("src")).toBe(
      `/api/images/${printingId}/-1/small`,
    );

    await act(async () => row.focus());
    expect(container.querySelector(".deck-construction-card-preview")).toBeNull();
  });

  it("adds a card with no paper printing by Oracle identity", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        jsonResponse({
          query: "Fixture Extra",
          matches: [
            {
              oracleId: "10000000-0000-4000-8000-000000000003",
              canonicalName: "Fixture Extra",
              matchedName: "Fixture Extra",
              matchKind: "primary",
              sourceSnapshotId: "10000000-0000-4000-8000-000000000003",
            },
          ],
        }),
      ),
    );
    await render(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={() => true}
        onError={() => {}}
        collectionToggle={<button type="button">Collection</button>}
      />,
    );
    await changeInput(document.getElementById(deckCardSearchId) as HTMLInputElement, "Fixture Extra");
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results button")).not.toBeNull());
    const row = container.querySelector(".deck-construction-results button") as HTMLButtonElement;
    expect(row.disabled).toBe(false);
    expect(row.textContent).toBe("Fixture Extra");
  });

  it("renders the Commander search as a labelled modal with a Collection toggle and the empty state", () => {
    const html = renderToString(
      <DeckCommanderSearchOverlay
        deckId={deckId}
        busy={false}
        onClose={() => {}}
        onAdd={() => true}
        onError={() => {}}
      />,
    );
    expect(html).toContain('class="deck-modal-backdrop"');
    expect(html).toContain('role="dialog"');
    expect(html).toContain('aria-modal="true"');
    expect(html).toContain('aria-label="Add a Commander"');
    expect(html).toContain(`id="${deckCommanderSearchId}"`);
    expect(html).toContain('placeholder="Search commanders"');
    expect(html).toContain('aria-label="Close commander search"');
    expect(html).toContain('aria-pressed="false"');
    expect(html).toContain("Type a card name");
    for (const removed of ["Choose Commander", "Cancel", "Card target board", "eyebrow"])
      expect(html).not.toContain(removed);
  });

  it("focuses the new Commander search when the overlay opens", async () => {
    await renderCommander();
    expect(document.activeElement).toBe(document.getElementById(deckCommanderSearchId));
  });

  it("replaces the Type a card name box with a two-character hint after one typed character", async () => {
    await renderCommander();
    expect(container.textContent).toContain("Type a card name");
    const input = document.getElementById(deckCommanderSearchId) as HTMLInputElement;
    await changeInput(input, "F");
    await flush();
    expect(container.textContent).toContain("Type at least 2 characters");
    expect(container.textContent).not.toContain("Type a card name");
  });

  it("does not read the collection list until the toggle is on", async () => {
    const fetchMock = vi.fn(() => jsonResponse({ candidates: [], truncated: false }));
    vi.stubGlobal("fetch", fetchMock);
    await renderCommander();
    expect(fetchMock).not.toHaveBeenCalled();
    const toggle = [...container.querySelectorAll("button")].find((button) => button.textContent === "Collection")!;
    await act(async () => toggle.click());
    await flush();
    expect(fetchMock).toHaveBeenCalledWith("/api/collection/named/candidates", expect.anything());
  });

  it("lists candidates from more than one binder and keeps an unresolved lot visible", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/collection/named/candidates")) {
          return jsonResponse({
            candidates: [
              {
                key: "40000000-0000-4000-8000-00000000000a",
                oracleId: "40000000-0000-4000-8000-00000000000a",
                cardName: "Alpha Binder Card",
                printingId: "30000000-0000-4000-8000-00000000000a",
                finish: "nonfoil",
                imageFace: 0,
                imageSize: "small",
                quantity: 2,
              },
              {
                key: "40000000-0000-4000-8000-00000000000b",
                oracleId: "40000000-0000-4000-8000-00000000000b",
                cardName: "Bravo Binder Card",
                printingId: "30000000-0000-4000-8000-00000000000b",
                finish: "foil",
                imageFace: 0,
                imageSize: "normal",
                quantity: 1,
              },
              {
                key: "40000000-0000-4000-8000-00000000000c",
                oracleId: "40000000-0000-4000-8000-00000000000c",
                cardName: "No Image Card",
                printingId: "30000000-0000-4000-8000-00000000000c",
                finish: "nonfoil",
                imageFace: 0,
                quantity: 1,
              },
              { key: "lot:unknown", cardName: "Unknown card", quantity: 1 },
            ],
            truncated: false,
          });
        }
        if (url.startsWith("/api/cards/mana-costs")) return jsonResponse({ costs: {} });
        return jsonResponse({});
      }),
    );
    await renderCommander();
    const toggle = [...container.querySelectorAll("button")].find((button) => button.textContent === "Collection")!;
    await act(async () => toggle.click());
    await flush();
    expect(container.textContent).toContain("Alpha Binder Card");
    expect(container.textContent).toContain("Bravo Binder Card");
    expect(container.textContent).toContain("Unknown card");
    expect(container.textContent).toContain("No Image Card");
    const unknown = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("Unknown card"),
    );
    const noImage = [...container.querySelectorAll("button")].find((button) =>
      button.textContent?.includes("No Image Card"),
    );
    expect((unknown as HTMLButtonElement).disabled).toBe(true);
    expect(unknown?.querySelector("img")).toBeNull();
    // A resolved printing with no sourced scan keeps the placeholder and issues no image request.
    expect(noImage?.querySelector("img")).toBeNull();
    const images = [...container.querySelectorAll<HTMLImageElement>(".deck-commander-candidate img")];
    expect(images.map((image) => image.getAttribute("src"))).toEqual([
      "/api/images/30000000-0000-4000-8000-00000000000a/0/small",
      "/api/images/30000000-0000-4000-8000-00000000000b/0/normal",
    ]);
  });

  it("requests normal for a Commander preview without a small image and small when the face has one", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.startsWith("/api/cards/search")) {
          return jsonResponse({
            query: "Mixed",
            matches: [
              {
                oracleId: "40000000-0000-4000-8000-000000000099",
                canonicalName: "Mixed Availability Fixture",
                matchedName: "Mixed Availability Fixture",
                matchKind: "primary",
                sourceSnapshotId: "40000000-0000-4000-8000-000000000099",
                preview: {
                  printingId: mixedImageAvailability.printingId,
                  faceIndex: 0,
                  setCode: "MIX",
                  smallImage: false,
                },
                defaultFinish: "nonfoil",
              },
              {
                oracleId: "40000000-0000-4000-8000-000000000098",
                canonicalName: "Mixed Small Fixture",
                matchedName: "Mixed Small Fixture",
                matchKind: "primary",
                sourceSnapshotId: "40000000-0000-4000-8000-000000000098",
                preview: {
                  printingId: "30000000-0000-4000-8000-000000000098",
                  faceIndex: 1,
                  setCode: "MIX",
                  smallImage: true,
                },
                defaultFinish: "nonfoil",
              },
            ],
          });
        }
        return jsonResponse({ costs: {} });
      }),
    );
    await renderCommander();
    const input = document.getElementById(deckCommanderSearchId) as HTMLInputElement;
    await changeInput(input, "Mixed");
    await vi.waitFor(() => expect(container.querySelectorAll(".deck-commander-candidate img")).toHaveLength(2));
    const images = [...container.querySelectorAll<HTMLImageElement>(".deck-commander-candidate img")];
    expect(images.map((image) => image.getAttribute("src"))).toEqual([
      `/api/images/${mixedImageAvailability.printingId}/0/normal`,
      "/api/images/30000000-0000-4000-8000-000000000098/1/small",
    ]);
  });
});

describe("Build mode ranking controls", () => {
  const binderId = "30000000-0000-4000-8000-000000000001";
  const rankedMatch = {
    ...searchFixture,
    ownedInPool: 2,
    price: { state: "known", amount: "1.00", currency: "USD" },
    budgetStatus: "within",
    matchedBecause: ['name contains "fix"', "owned 2 in Binder One", "within $5 budget"],
  };

  it("keeps the plain search by default, then calls the ranked route with name-only rows", async () => {
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/api/collection/named/destinations"))
        return jsonResponse({
          state: "available",
          destinations: [{ collectionId: binderId, displayName: "Binder One" }],
        });
      if (url.startsWith(`/api/decks/${deckId}/construction-search`))
        return jsonResponse({ query: "fix", matches: [rankedMatch] });
      return jsonResponse({ query: "fix", matches: [searchFixture] });
    });
    vi.stubGlobal("fetch", fetchMock);
    await render(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        buildMode
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={() => true}
        onError={() => {}}
        collectionToggle={<button type="button">Collection</button>}
      />,
    );
    await changeInput(document.getElementById(deckCardSearchId) as HTMLInputElement, "fix");
    await vi.waitFor(() =>
      expect(fetchMock.mock.calls.some(([url]) => String(url).startsWith("/api/cards/search?q=fix"))).toBe(true),
    );
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("construction-search"))).toBe(false);

    const select = (label: string) =>
      [...container.querySelectorAll("label")]
        .find((element) => element.textContent?.startsWith(label))!
        .querySelector("select") as HTMLSelectElement;
    await act(async () => {
      const sort = select("Sort");
      sort.value = "owned-budget";
      sort.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await act(async () => {
      const pool = select("Ownership pool");
      pool.value = binderId;
      pool.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await changeInput(
      [...container.querySelectorAll("label")]
        .find((element) => element.textContent?.startsWith("Budget"))!
        .querySelector("input") as HTMLInputElement,
      "5",
    );
    await vi.waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/decks/${deckId}/construction-search?q=fix&sort=owned-budget&pool=${binderId}&budget=5`,
        expect.anything(),
      ),
    );
    await vi.waitFor(() => expect(container.querySelector(".deck-construction-results button")).not.toBeNull());
    expect(container.querySelector(".deck-construction-results button")?.textContent).toBe("Fixture Dawn");
  });

  it("steps Quantity with the chevron buttons and clamps to the input's 1–10,000 range", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => jsonResponse({ query: "", matches: [] })),
    );
    await render(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        buildMode
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={() => true}
        onError={() => {}}
        collectionToggle={<button type="button">Collection</button>}
      />,
    );
    const quantity = container.querySelector<HTMLInputElement>('input[type="number"]')!;
    const step = (label: string) => {
      const button = container.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`)!;
      expect(button.tabIndex).toBe(-1);
      expect(button.type).toBe("button");
      return act(async () => button.click());
    };

    await changeInput(quantity, "3");
    await step("Increase quantity");
    expect(quantity.value).toBe("4");
    await step("Decrease quantity");
    expect(quantity.value).toBe("3");

    await changeInput(quantity, "1");
    await step("Decrease quantity");
    expect(quantity.value).toBe("1");

    await changeInput(quantity, "10000");
    await step("Increase quantity");
    expect(quantity.value).toBe("10000");
  });

  it("shows an unknown price and leaves the controls out of the normal deck screen", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        jsonResponse({
          query: "fix",
          matches: [
            { ...rankedMatch, ownedInPool: null, price: { state: "unknown" }, matchedBecause: ["price unknown"] },
          ],
        }),
      ),
    );
    const props = {
      deckId,
      busy: false,
      collectionOnly: false,
      onCollectionOnlyChange: () => {},
      onAdd: () => true,
      onError: () => {},
      collectionToggle: <button type="button">Collection</button>,
    };
    expect(renderToString(<DeckConstructionSearch {...props} />)).not.toContain("Ownership pool");
    expect(renderToString(<DeckConstructionSearch {...props} buildMode />)).toContain("Owned first, then budget");
  });

  it("places the stats action last in the search row, the collection toggle before it", async () => {
    await render(
      <DeckConstructionSearch
        deckId={deckId}
        busy={false}
        collectionOnly={false}
        onCollectionOnlyChange={() => {}}
        onAdd={() => true}
        onError={() => {}}
        collectionToggle={
          <button type="button" className="deck-collection-toggle">
            Collection
          </button>
        }
        statsToggle={
          <span className="deck-bar-stats-slot" hidden>
            <button type="button">Deck stats</button>
          </span>
        }
      />,
    );
    const section = container.querySelector(".deck-construction-controls")!;
    const collection = section.querySelector(".deck-collection-toggle")!;
    const stats = section.querySelector(".deck-bar-stats-slot")!;
    expect(stats).not.toBeNull();
    expect(stats.hasAttribute("hidden")).toBe(true);
    expect(section.lastElementChild).toBe(stats);
    expect(collection.compareDocumentPosition(stats) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
});
