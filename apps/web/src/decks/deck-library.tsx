import type { DeckPresentationResponse, DeckSummary } from "@mtg-tool/shared";
import { useMemo, useRef, useState } from "react";
import { ContextMenu } from "../shared/context-menu.js";
import { DeckBoxMenu } from "./deck-box-menu.js";
import { DeckPresentationDialog } from "./deck-presentation-dialog.js";
import { DeckTileBody } from "./deck-tile.js";
import { DeckTextExportDialog } from "./text-export.js";

export type DeckLibraryFilters = { query: string; direction: "asc" | "desc" };

/** Saved-deck tiles with their filters, artwork and the name/artwork editor they open. */
export function DeckLibrary({
  decks,
  filters,
  onFiltersChange,
  writeToken,
  onOpenDeck,
  onDeleteDeck,
  onDuplicateDeck,
  onPresentationSaved,
  onStale,
}: {
  decks: DeckSummary[];
  /** Kept by the screen so they survive opening a deck and coming back. */
  filters: DeckLibraryFilters;
  onFiltersChange: (filters: DeckLibraryFilters) => void;
  writeToken: string;
  onOpenDeck: (deckId: string, withBuilder?: boolean) => void;
  onDeleteDeck: (deck: DeckSummary) => void;
  onDuplicateDeck?: (deck: DeckSummary) => void;
  onPresentationSaved: (deck: DeckSummary, saved: DeckPresentationResponse) => void;
  onStale: () => Promise<void>;
}) {
  const [presentationDeckId, setPresentationDeckId] = useState("");
  const presentationDeck = decks.find((deck) => deck.deckId === presentationDeckId);
  // Both triggers open this one menu: the pointer's right-click point or the dots' anchor.
  const [tileMenu, setTileMenu] = useState<{
    deck: DeckSummary;
    x: number;
    y: number;
    anchor: { top: number; right: number; bottom: number } | null;
    focusLast: boolean;
  } | null>(null);
  const [exportDeck, setExportDeck] = useState<DeckSummary | null>(null);
  const menuReturnFocus = useRef<HTMLElement | null>(null);
  const visibleDecks = useMemo(() => {
    const term = filters.query.trim().toLocaleLowerCase("en-US");
    return decks
      .filter((deck) => !term || deck.title.toLocaleLowerCase("en-US").includes(term))
      .sort(
        (left, right) =>
          (left.title.localeCompare(right.title, "en-US", { sensitivity: "base" }) ||
            left.deckId.localeCompare(right.deckId)) * (filters.direction === "asc" ? 1 : -1),
      );
  }, [decks, filters]);
  const showSavedPresentation = (deck: DeckSummary, body: DeckPresentationResponse) => {
    setPresentationDeckId("");
    onPresentationSaved(deck, body);
  };
  const openTileMenu = (
    deck: DeckSummary,
    element: HTMLElement,
    x: number,
    y: number,
    anchor: { top: number; right: number; bottom: number } | null = null,
    focusLast = false,
  ) => {
    menuReturnFocus.current = element;
    setTileMenu({ deck, x, y, anchor, focusLast });
  };
  const closeTileMenu = (restoreFocus = true) => {
    // Return focus without scrolling, or the page scroll dismisses the next menu.
    if (restoreFocus) menuReturnFocus.current?.focus({ preventScroll: true });
    setTileMenu(null);
  };
  const openTileMenuFromDots = (deck: DeckSummary, trigger: HTMLButtonElement, focusLast: boolean) => {
    if (tileMenu?.deck.deckId === deck.deckId) {
      closeTileMenu();
      return;
    }
    const { top, right, bottom } = trigger.getBoundingClientRect();
    openTileMenu(deck, trigger, right, bottom, { top, right, bottom }, focusLast);
  };
  const tileMenuActions = (deck: DeckSummary) => [
    { label: "Edit", onSelect: () => setPresentationDeckId(deck.deckId) },
    { label: "Open with Builder", onSelect: () => onOpenDeck(deck.deckId, true) },
    { label: "Duplicate", onSelect: () => onDuplicateDeck?.(deck) },
    { label: "Export", onSelect: () => setExportDeck(deck) },
    { label: "Delete", danger: true, onSelect: () => onDeleteDeck(deck) },
  ];

  return (
    <>
      <div className="deck-library">
        <div className="deck-library-controls">
          <label>
            <span className="deck-visually-hidden">Search</span>
            <input
              type="search"
              value={filters.query}
              placeholder="Search"
              onChange={(event) => onFiltersChange({ ...filters, query: event.currentTarget.value })}
            />
          </label>
          <label>
            <span className="deck-visually-hidden">Sort</span>
            <select
              value={filters.direction}
              onChange={(event) =>
                onFiltersChange({ ...filters, direction: event.currentTarget.value as "asc" | "desc" })
              }
            >
              <option value="asc">Name A–Z</option>
              <option value="desc">Name Z–A</option>
            </select>
          </label>
        </div>
        <h2 className="deck-visually-hidden">Saved decks</h2>
        {decks.length === 0 ? (
          <p>No decks saved yet. Create a deck or import a list.</p>
        ) : visibleDecks.length === 0 ? (
          <p>No saved decks match these filters.</p>
        ) : (
          <ul className="deck-grid">
            {visibleDecks.map((deck) => (
              <li className="deck-library-item" key={deck.deckId}>
                <div className="deck-tile-wrap">
                  <button
                    type="button"
                    className="deck-tile"
                    aria-describedby={deck.registered ? `deck-registered-${deck.deckId}` : undefined}
                    onClick={() => onOpenDeck(deck.deckId)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      event.currentTarget.focus({ preventScroll: true });
                      openTileMenu(deck, event.currentTarget, event.clientX, event.clientY);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
                      openTileMenu(deck, event.currentTarget, rect.left + inset, rect.top + inset);
                    }}
                  >
                    <DeckTileBody deck={deck} />
                  </button>
                  <DeckBoxMenu
                    title={deck.title}
                    registered={deck.registered}
                    registeredId={`deck-registered-${deck.deckId}`}
                    menuId={`deck-menu-${deck.deckId}`}
                    expanded={tileMenu?.deck.deckId === deck.deckId}
                    onOpen={(trigger, focusLast) => openTileMenuFromDots(deck, trigger, focusLast)}
                  />
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>
      {presentationDeck && (
        <DeckPresentationDialog
          deck={presentationDeck}
          writeToken={writeToken}
          onClose={() => setPresentationDeckId("")}
          onSaved={showSavedPresentation}
          onStale={onStale}
        />
      )}
      {tileMenu && (
        <ContextMenu
          id={`deck-menu-${tileMenu.deck.deckId}`}
          label={`${tileMenu.deck.title} actions`}
          x={tileMenu.x}
          y={tileMenu.y}
          anchor={tileMenu.anchor ?? undefined}
          focusLast={tileMenu.focusLast}
          opener={menuReturnFocus.current}
          actions={tileMenuActions(tileMenu.deck)}
          onClose={closeTileMenu}
        />
      )}
      {exportDeck && (
        <DeckTextExportDialog
          deckId={exportDeck.deckId}
          versionId={exportDeck.versionId}
          title={exportDeck.title}
          onClose={() => setExportDeck(null)}
        />
      )}
    </>
  );
}
