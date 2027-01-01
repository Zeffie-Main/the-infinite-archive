// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { type DeckSummary, deckSummarySchema } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { renderToString } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DeckLibrary } from "./deck-library.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const deck = (deckId: string, versionId: string, title: string, registered: boolean): DeckSummary =>
  deckSummarySchema.parse({
    deckId,
    createdAt: "2026-10-28T10:00:00.000Z",
    updatedAt: "2026-12-01T12:00:00.000Z",
    versionId,
    revision: 1,
    title,
    entryCount: 1,
    commanderColors: [],
    commanderColorState: "none",
    artwork: null,
    registered,
  });

describe("DeckLibrary", () => {
  it("marks only a registered deck with the Collection icon under its three-dots menu", () => {
    const html = renderToString(
      <DeckLibrary
        decks={[
          deck("10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", "Registered Deck", true),
          deck(
            "10000000-0000-4000-8000-000000000002",
            "20000000-0000-4000-8000-000000000002",
            "Unregistered Deck",
            false,
          ),
        ]}
        filters={{ query: "", direction: "asc" }}
        onFiltersChange={() => {}}
        writeToken="fixture-token"
        onOpenDeck={() => {}}
        onDeleteDeck={() => {}}
        onPresentationSaved={() => {}}
        onStale={async () => {}}
      />,
    );
    const registeredTile = html.slice(html.indexOf("Registered Deck"), html.indexOf("Unregistered Deck"));
    const unregisteredTile = html.slice(html.indexOf("Unregistered Deck"));
    const icon = /role="img" aria-label="Registered in the collection"/;

    // The tile text comes first, then its options trigger, then the badge under the trigger.
    expect(registeredTile.indexOf("Registered Deck")).toBeLessThan(registeredTile.indexOf("Registered Deck options"));
    expect(registeredTile.indexOf("Registered Deck options")).toBeLessThan(
      registeredTile.indexOf("deck-box-menu__registered"),
    );
    expect(registeredTile).toMatch(icon);
    expect(html).toContain('aria-describedby="deck-registered-10000000-0000-4000-8000-000000000001"');
    expect(html).toContain('id="deck-registered-10000000-0000-4000-8000-000000000001"');
    expect(registeredTile).toContain('class="deck-box-menu__registered"');
    expect(registeredTile).toContain('<svg class="ui-icon" viewBox="0 0 24 24"');
    expect(registeredTile).toContain("Commander deck");
    expect(html).not.toContain("deck-tile-edit");
    expect(html).not.toContain("name and artwork");
    expect(unregisteredTile).not.toMatch(icon);
    expect(unregisteredTile).toContain("Commander deck");
  });

  it("labels the search box Search and keeps the direction filter", () => {
    const html = renderToString(
      <DeckLibrary
        decks={[]}
        filters={{ query: "", direction: "asc" }}
        onFiltersChange={() => {}}
        writeToken="fixture-token"
        onOpenDeck={() => {}}
        onDeleteDeck={() => {}}
        onPresentationSaved={() => {}}
        onStale={async () => {}}
      />,
    );
    expect(html).toMatch(/<label><span class="deck-visually-hidden">Search<\/span><input/);
    expect(html).toContain('placeholder="Search"');
    expect(html).toContain('<span class="deck-visually-hidden">Sort</span>');
    expect(html).not.toContain("Commander colors");
  });

  it("keeps Saved decks only for screen readers, drops the count and keeps both empty messages", () => {
    const render = (decks: DeckSummary[], query = "") =>
      renderToString(
        <DeckLibrary
          decks={decks}
          filters={{ query, direction: "asc" }}
          onFiltersChange={() => {}}
          writeToken="fixture-token"
          onOpenDeck={() => {}}
          onDeleteDeck={() => {}}
          onPresentationSaved={() => {}}
          onStale={async () => {}}
        />,
      );
    const alpha = deck("10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", "Alpha", false);
    const withDecks = render([alpha]);
    expect(withDecks).toContain('<h2 class="deck-visually-hidden">Saved decks</h2>');
    expect(withDecks).not.toContain("deck-library-heading");
    expect(withDecks).not.toMatch(/\d+ of \d+/);
    const empty = render([]);
    expect(empty).toContain('<h2 class="deck-visually-hidden">Saved decks</h2>');
    expect(empty).toContain("No decks saved yet. Create a deck or import a list.");
    expect(empty).not.toMatch(/\d+ of \d+/);
    const filtered = render([alpha], "zzz");
    expect(filtered).toContain("No saved decks match these filters.");
    expect(filtered).not.toContain("No decks saved yet");
    expect(filtered).not.toMatch(/\d+ of \d+/);
  });

  it("keeps the whole title visible by wrapping it in a slightly smaller font", () => {
    const css = readFileSync("src/styles.css", "utf8");
    const title = /\.deck-tile-title \{[^}]*\}/.exec(css)?.[0] ?? "";
    const heading = /\.deck-tile-copy strong \{[^}]*\}/.exec(css)?.[0] ?? "";
    expect(title).toContain("white-space: normal");
    expect(title).toContain("overflow-wrap: anywhere");
    expect(title).not.toContain("text-overflow");
    expect(heading).toContain("600 var(--text-large)");
  });

  describe("both triggers open the one shared menu", () => {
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

    const labels = () =>
      [...container.querySelectorAll<HTMLElement>('[role="menuitem"]')].map((item) => item.textContent);

    it("shows the same items from the tile's right-click and its dots, returning focus to each opener", async () => {
      await act(async () =>
        root.render(
          <DeckLibrary
            decks={[
              deck("10000000-0000-4000-8000-000000000001", "20000000-0000-4000-8000-000000000001", "Alpha", false),
            ]}
            filters={{ query: "", direction: "asc" }}
            onFiltersChange={() => {}}
            writeToken="fixture-token"
            onOpenDeck={() => {}}
            onDeleteDeck={() => {}}
            onPresentationSaved={() => {}}
            onStale={async () => {}}
          />,
        ),
      );
      const tile = container.querySelector<HTMLButtonElement>(".deck-tile")!;
      const dots = container.querySelector<HTMLButtonElement>(".deck-box-menu__trigger")!;

      await act(async () =>
        tile.dispatchEvent(
          new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 10, clientY: 10 }),
        ),
      );
      expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Alpha actions");
      const contextLabels = labels();
      expect(contextLabels).toEqual(["Edit", "Open with Builder", "Duplicate", "Export", "Delete"]);
      expect(container.querySelector('[role="menuitem"]:last-child')?.className).toBe("deck-context-menu__danger");
      await act(async () =>
        container
          .querySelector('[role="menu"]')!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(container.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(tile);

      await act(async () => dots.click());
      expect(dots.getAttribute("aria-expanded")).toBe("true");
      expect(container.querySelector('[role="menu"]')?.getAttribute("aria-label")).toBe("Alpha actions");
      expect(labels()).toEqual(contextLabels);
      expect(container.querySelector('[role="menuitem"]:last-child')?.className).toBe("deck-context-menu__danger");
      await act(async () =>
        container
          .querySelector('[role="menu"]')!
          .dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })),
      );
      expect(container.querySelector('[role="menu"]')).toBeNull();
      expect(document.activeElement).toBe(dots);
    });
  });
});
