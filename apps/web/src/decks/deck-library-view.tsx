import "../collection/collection-overview-menu.css";
import { Icon } from "../shared/icons.js";
import { DeckLibrary } from "./deck-library.js";
import { PlanDecksDialog } from "./plan-decks-dialog.js";
import { PreconExplore } from "./precon-explore.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";

/** The pinned search bars below the header ride on its real height, which grows when its buttons wrap (#1829). */
function publishHeaderHeight(element: HTMLDivElement | null) {
  if (!element || typeof ResizeObserver === "undefined") return;
  const root = document.documentElement;
  const sync = () => root.style.setProperty("--deck-library-header-height", `${element.offsetHeight}px`);
  sync();
  const observer = new ResizeObserver(sync);
  observer.observe(element);
  return () => {
    observer.disconnect();
    root.style.removeProperty("--deck-library-header-height");
  };
}

export function DeckLibraryView({
  workspace,
  preconId,
  catalogRequired,
}: {
  workspace: DeckWorkspace;
  preconId?: string;
  catalogRequired?: boolean;
}) {
  const exploring = Boolean(preconId) || window.location.hash === "#decks/explore";
  const {
    decks,
    isDetail,
    libraryFilters,
    message,
    deckContextMenu,
    duplicateDeck,
    onOpenCard,
    openDeckButtonMenu,
    openCreateDeck,
    openImport,
    openLibraryDeck,
    permanentlyDeleteDeck,
    reloadDirectory,
    setLibraryFilters,
    showSavedPresentation,
    status,
    writeToken,
    planDecksOpen,
    closePlanDecks,
  } = workspace;
  return (
    <>
      {!isDetail && !preconId && (
        <div ref={publishHeaderHeight} className="deck-library-header">
          <div
            role="tablist"
            className="page-tabs"
            aria-label="Deck library"
            onKeyDown={(event) => {
              if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
              event.preventDefault();
              const next = exploring ? "#decks" : "#decks/explore";
              window.location.hash = next;
              (
                event.currentTarget.querySelector(
                  exploring ? '[data-tab="decks"]' : '[data-tab="explore"]',
                ) as HTMLButtonElement | null
              )?.focus();
            }}
          >
            <button
              type="button"
              role="tab"
              data-tab="decks"
              aria-selected={!exploring}
              tabIndex={exploring ? -1 : 0}
              onClick={() => {
                window.location.hash = "#decks";
              }}
            >
              My decks
            </button>
            <button
              type="button"
              role="tab"
              data-tab="explore"
              aria-selected={exploring}
              tabIndex={exploring ? 0 : -1}
              onClick={() => {
                window.location.hash = "#decks/explore";
              }}
            >
              Explore
            </button>
          </div>
          <div className="decks-actions">
            {decks.length > 0 ? (
              <button
                type="button"
                className="primary-button deck-create-trigger deck-create-trigger--icon"
                aria-label="Create new deck"
                title={catalogRequired ? "Download card data first" : "Create new deck"}
                disabled={catalogRequired}
                onClick={openCreateDeck}
              >
                <Icon name="plus" className="ui-icon--button" />
              </button>
            ) : (
              <button
                type="button"
                className="primary-button deck-create-trigger"
                title={catalogRequired ? "Download card data first" : undefined}
                disabled={catalogRequired}
                onClick={openCreateDeck}
              >
                <Icon name="plus" className="ui-icon--label" /> Create new deck
              </button>
            )}
            <button
              type="button"
              className="secondary-button deck-import-trigger"
              title={catalogRequired ? "Download card data first" : undefined}
              disabled={catalogRequired}
              onClick={() => openImport()}
            >
              Import
            </button>
            {!exploring && (
              <button
                type="button"
                className="collection-options__trigger"
                aria-label="Deck actions"
                aria-haspopup="menu"
                aria-expanded={Boolean(deckContextMenu?.opener)}
                title="Deck actions"
                onClick={(event) => openDeckButtonMenu(event.currentTarget)}
              >
                <Icon name="dots" className="ui-icon--button" />
              </button>
            )}
          </div>
        </div>
      )}
      {!isDetail && !exploring && status === "loading" && <p role="status">Loading saved decks…</p>}
      {!isDetail && !exploring && status === "offline" && (
        <section className="empty-state">
          <h2>Deck storage is unavailable</h2>
          <p>Your saved decks could not be read. Make sure the app is still running, then try again.</p>
          <details className="error-details">
            <summary>Details</summary>
            <p>{message}</p>
          </details>
          <button type="button" className="secondary-button" onClick={() => void reloadDirectory()}>
            Try again
          </button>
        </section>
      )}
      {status === "ready" && !isDetail && !exploring && (
        <DeckLibrary
          decks={decks}
          filters={libraryFilters}
          onFiltersChange={setLibraryFilters}
          writeToken={writeToken}
          onOpenDeck={openLibraryDeck}
          onDeleteDeck={(deck) => void permanentlyDeleteDeck(deck)}
          onDuplicateDeck={(deck) => void duplicateDeck(deck.deckId)}
          onPresentationSaved={showSavedPresentation}
          onStale={reloadDirectory}
        />
      )}
      {/* Kept mounted across the read-only route so Back returns to the same sort. */}
      {!isDetail && exploring && (
        <PreconExplore
          preconId={preconId}
          writeToken={writeToken}
          reloadDirectory={reloadDirectory}
          onOpenCard={onOpenCard}
        />
      )}
      {!isDetail && planDecksOpen && <PlanDecksDialog decks={decks} onClose={closePlanDecks} />}
    </>
  );
}
