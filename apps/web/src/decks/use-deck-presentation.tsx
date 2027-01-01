import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { downloadAllCollectionsCsv } from "../collection/collection-export-download.js";
import { useWorkableAreaContextMenu } from "../shared/context-menu.js";
import { Icon } from "../shared/icons.js";
import { commanderMoveRefusal } from "./construction-entry.js";
import { commanderEligible, deckFactsByEntry } from "./deck-facts.js";
import { deckEntryReference } from "./deck-navigation.js";
import { type DeckOrganizationKey } from "./deck-organization.js";
import { type DeckScreenRoute, type DeletableDeck } from "./deck-screen-types.js";
import { useStatsPin } from "./deck-stats-strip.js";
import type { DeckEdits } from "./use-deck-edits.js";
import { useDeckHoverPreview } from "./use-deck-hover-preview.js";
import type { DeckSession } from "./use-deck-session.js";

export function useDeckPresentation(
  { deckId, onBackToDecks, catalogRequired }: Pick<DeckScreenRoute, "deckId" | "onBackToDecks" | "catalogRequired">,
  session: DeckSession,
  edits: DeckEdits,
) {
  const {
    activeDocument,
    activeRoute,
    backHadFocus,
    backToDecksButton,
    buffers,
    buildReviewOpen,
    catalogFacts,
    catalogFactsFailed,
    collection,
    collectionMode,
    contextMenu,
    deckFactsIndex,
    deckCardView,
    decks,
    decksScreen,
    directSave,
    displayedDocument,
    editSteps,
    guardLeave,
    openCreateDeck,
    printingEntry,
    saveState,
    setCollectionMode,
    deckContextMenu,
    setDeckContextMenu,
    setMessage,
    showEditorNotice,
    undoToast,
  } = session;
  const { factsTick, openImport } = edits;
  const [statsPinned, setStatsPinned] = useStatsPin(deckId);
  const [planDecksOpen, setPlanDecksOpen] = useState(false);
  const closePlanDecks = useCallback(() => setPlanDecksOpen(false), []);
  const factsByEntry = useMemo(
    () =>
      deckFactsByEntry(
        displayedDocument?.deckId ?? "",
        displayedDocument?.version.entries ?? [],
        deckFactsIndex.current,
      ),
    [catalogFacts, displayedDocument, factsTick],
  );
  const {
    preview: deckHoverPreview,
    setPreview: setDeckHoverPreview,
    showHoverPreview: showDeckHoverPreview,
    variants: deckPreviewVariants,
  } = useDeckHoverPreview({
    entries: displayedDocument?.version.entries,
    factsByEntry,
    warmupKey: displayedDocument?.version.versionId ?? null,
  });
  // The preview only shows in the list view, so a view switch clears it.
  useEffect(() => {
    if (deckCardView !== "list") setDeckHoverPreview(null);
  }, [deckCardView, setDeckHoverPreview]);
  const statsFactsStatus: "updating" | "stale" | "current" = catalogFactsFailed
    ? "stale"
    : factsByEntry.size === (displayedDocument?.version.entries.length ?? 0)
      ? "current"
      : "updating";
  const entryArt = useMemo(() => {
    const byEntry = new Map<string, { printingId: string; faceIndex: number; smallImage: boolean }>();
    for (const [entryId, facts] of factsByEntry)
      if (facts.art.state === "known")
        byEntry.set(entryId, {
          printingId: facts.art.printingId,
          faceIndex: facts.art.faceIndex,
          smallImage: facts.art.smallImage,
        });
    return byEntry;
  }, [factsByEntry]);
  const organizationLabels: Record<DeckOrganizationKey | "none", string> = {
    name: "Name",
    manaValue: "Mana Value",
    type: "Type",
    colors: "Color",
    rarity: "Rarity",
    set: "Set",
    none: "None",
  };

  const isDetail = Boolean(deckId);
  const topPanels = useRef<HTMLDivElement>(null);
  const [topPanelsScrollable, setTopPanelsScrollable] = useState(false);
  // The pinned top boxes publish their height so the search bar and preview sit under them.
  useLayoutEffect(() => {
    const wrapper = topPanels.current;
    if (!wrapper) return;
    const root = document.documentElement;
    const sync = () => {
      root.style.setProperty("--deck-panel-height", `${wrapper.offsetHeight}px`);
      setTopPanelsScrollable(wrapper.scrollHeight > wrapper.clientHeight + 1);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(wrapper);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--deck-panel-height");
    };
  }, [isDetail, displayedDocument?.deckId, buildReviewOpen]);
  const openDeckEmptyMenu = useCallback((x: number, y: number) => {
    decksScreen.current?.focus({ preventScroll: true });
    setDeckContextMenu({ x, y });
  }, []);
  useWorkableAreaContextMenu(isDetail ? null : openDeckEmptyMenu, decksScreen);
  const closeDeckContextMenu = (restoreFocus = true) => {
    // Return focus without scrolling, or the page scroll dismisses the next menu.
    if (restoreFocus) (deckContextMenu?.opener ?? decksScreen.current)?.focus({ preventScroll: true });
    setDeckContextMenu(null);
  };
  const openDeckButtonMenu = (opener: HTMLButtonElement) => {
    if (deckContextMenu?.opener) return closeDeckContextMenu();
    const { top, right, bottom } = opener.getBoundingClientRect();
    setDeckContextMenu({ x: right, y: bottom, anchor: { top, right, bottom }, opener });
  };
  const exportAllCollections = async () => {
    setMessage("");
    try {
      showEditorNotice(await downloadAllCollectionsCsv());
    } catch (error) {
      setMessage(error instanceof Error ? error.message : "Export failed.");
    }
  };
  const planDeckCount = decks.filter((deck) => !deck.registered).length;
  const deckContextActions = [
    { label: "New deck", onSelect: openCreateDeck, disabled: catalogRequired },
    { label: "Import", onSelect: () => openImport(), disabled: catalogRequired },
    { label: "Export all", onSelect: () => void exportAllCollections() },
    {
      label: "Plan decks together",
      onSelect: () => setPlanDecksOpen(true),
      disabled: planDeckCount < 2,
      title: planDeckCount < 2 ? "You need two decks that are not registered yet" : undefined,
    },
  ];
  const undoLabel = undoToast;
  const historyActive = editSteps.undo.length > 0 || editSteps.redo.length > 0;
  const canUndo = editSteps.undo.length > 0;
  const canRedo = editSteps.redo.length > 0;
  const saveFailed = saveState === "failed";
  const printingEntryReference = printingEntry ? deckEntryReference(printingEntry) : null;
  const contextCommanderRefusal =
    contextMenu && contextMenu.entry.board !== "commander" ? commanderMoveRefusal(contextMenu.entry) : null;
  const contextCommanderEligible =
    contextMenu !== null &&
    contextMenu.entry.board !== "commander" &&
    commanderEligible(factsByEntry.get(contextMenu.entry.entryId));
  const displayedCommanders = (
    displayedDocument?.version.entries.filter((entry) => entry.board === "commander") ?? []
  ).sort(
    (left, right) =>
      left.name.localeCompare(right.name, "en-US", { sensitivity: "base" }) ||
      left.entryId.localeCompare(right.entryId),
  );
  const commanderLabels = new Map(
    displayedCommanders.map((entry, index) => [
      entry.entryId,
      `${entry.name}${displayedCommanders.some((other) => other.entryId !== entry.entryId && other.name === entry.name) ? ` (Commander ${index + 1})` : ""}`,
    ]),
  );
  const contextCommanders = contextMenu
    ? displayedCommanders.filter((entry) => entry.entryId !== contextMenu.entry.entryId)
    : [];
  const activeDeckSummary = deckId ? decks.find((deck) => deck.deckId === deckId) : undefined;
  // The directory page may not hold this deck (large libraries), so the open deck can always be deleted.
  const deletableActiveDeck: DeletableDeck | undefined =
    activeDeckSummary ??
    (isDetail && activeDocument
      ? {
          deckId: activeDocument.deckId,
          title: activeDocument.version.title,
          versionId: activeDocument.version.versionId,
        }
      : undefined);
  const constructionCollectionToggle = (
    <button
      type="button"
      className="secondary-button deck-collection-toggle"
      aria-label="Collection"
      title="Collection"
      aria-pressed={collectionMode}
      aria-controls={collectionMode ? "deck-collection-panel" : undefined}
      aria-expanded={collectionMode}
      onClick={() => {
        collection.retry();
        if (!collectionMode) window.scrollTo({ top: 0 });
        setCollectionMode((value) => !value);
      }}
    >
      <Icon name={collectionMode ? "collection-check" : "collection"} />
    </button>
  );
  // One node for the pinned deck tools or the loading screen.
  const backToDecks = (
    <button
      ref={backToDecksButton}
      type="button"
      className="back-to-directory deck-back-button"
      aria-label="Back to decks"
      title="Back to decks"
      onFocus={() => {
        backHadFocus.current = true;
      }}
      onBlur={(event) => {
        // A null relatedTarget also covers the node's own removal, so the swap
        // below still sees that the arrow had focus.
        if (event.relatedTarget) backHadFocus.current = false;
      }}
      onClick={() =>
        guardLeave(() => {
          void (async () => {
            // Wait for a running save; a failed one keeps the deck open, so the arrow keeps its focus hand-off.
            if ((await directSave.current) === false) return;
            if (!(await (buffers.current.get(deckId)?.flush() ?? Promise.resolve(true)))) return;
            // The user may have gone elsewhere during the wait.
            if (activeRoute.current !== deckId) return;
            backHadFocus.current = false;
            onBackToDecks?.();
          })();
        })
      }
    >
      <Icon name="back" className="back-arrow-icon" />
    </button>
  );
  const backInBar = Boolean(displayedDocument);
  // The flag only describes this deck's swap; a later deck must not inherit it.
  useEffect(() => {
    backHadFocus.current = false;
  }, [deckId]);
  useEffect(() => {
    if (backInBar && backHadFocus.current) backToDecksButton.current?.focus();
  }, [backInBar]);

  return {
    activeDeckSummary,
    backToDecks,
    canRedo,
    canUndo,
    closeDeckContextMenu,
    closePlanDecks,
    commanderLabels,
    constructionCollectionToggle,
    contextCommanderRefusal,
    contextCommanderEligible,
    contextCommanders,
    deckContextActions,
    openDeckButtonMenu,
    deckHoverPreview,
    deckPreviewVariants,
    deletableActiveDeck,
    entryArt,
    factsByEntry,
    historyActive,
    isDetail,
    organizationLabels,
    planDecksOpen,
    printingEntryReference,
    saveFailed,
    setStatsPinned,
    showDeckHoverPreview,
    statsFactsStatus,
    statsPinned,
    topPanels,
    topPanelsScrollable,
    undoLabel,
  };
}
