import { DECK_TITLE_MAX_LENGTH, type DeckSummary } from "@mtg-tool/shared";
import { type MouseEvent, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ContextMenu } from "../shared/context-menu.js";
import { Icon } from "../shared/icons.js";
import { showBracketAnalysis } from "./build/build-bracket.js";
import { BuildLeaveGuard } from "./build/build-save.js";
import { deckCanvasImage } from "./build/deck-canvas.js";
import { DeckPlaytest } from "./build/playtest/playtest.js";
import { DeckActionsMenu } from "./deck-actions-menu.js";
import { DeckCommanderSearchOverlay } from "./deck-construction-search.js";
import { DeckContextMenu } from "./deck-context-menu.js";
import { DeckCreateDialog } from "./deck-create-dialog.js";
import { DeckEditorView } from "./deck-editor-view.js";
import { DeckImport } from "./deck-import.js";
import { DeckLibraryView } from "./deck-library-view.js";
import { deckCardNavigationEntries, deckEntryReference, deckPreviewTarget } from "./deck-navigation.js";
import { DeckPresentationDialog } from "./deck-presentation-dialog.js";
import { DeckPrintingDialog } from "./deck-printing-dialog.js";
import type { DecksScreenProps } from "./deck-screen-types.js";
import { DeckStatsPopover } from "./deck-stats-strip.js";
import { prefetchPreconList } from "./precon-cache.js";
import { DeckPhysical } from "./physical.js";
import { deckPrintingCounts } from "./printing-counts.js";
import {
  DeleteDeckSheet,
  DeleteRegisteredCardsSheet,
  DisassembleFirstSheet,
  DisassembleOptionsSheet,
  MoveCardsToBinderSheet,
  NewDeckFromRegisteredCardsSheet,
} from "./registration-sheets.js";
import { SaveFailureBar } from "./save-failure-bar.js";
import { DeckTextExportDialog } from "./text-export.js";
import { isUndoDeadZone, UNDO_WINDOW_MS } from "./undo-window.js";
import { useDeckWorkspace } from "./use-deck-workspace.js";
import { DeckValidationSummary } from "./validation.js";
import { DeckVersionComparisonDialog } from "./version-comparison.js";

const modalSelector = "dialog:modal, [role='dialog'][aria-modal='true']";

/** The read-only precon route is not a saved-deck detail, so it is carried beside the deck props. */
type DecksScreenRoute = DecksScreenProps & { preconId?: string };

/**
 * The undo/redo window closes 10 s after the latest saved change, regardless of
 * where the pointer or keyboard focus is. A click on the body dismisses it; clicks
 * on or near the buttons do not, so a misclick cannot hide the buttons.
 */
export function DeckUndoToast({
  label,
  canUndo,
  canRedo,
  busy,
  saveFailed,
  restartKey,
  onUndo,
  onRedo,
  onTimeout,
  onClose,
}: {
  label: string;
  canUndo: boolean;
  canRedo: boolean;
  busy: boolean;
  saveFailed: boolean;
  restartKey: number;
  onUndo: () => void;
  onRedo: () => void;
  onTimeout: () => void;
  onClose: () => void;
}) {
  const group = useRef<HTMLDivElement>(null);
  const timeout = useRef(onTimeout);
  timeout.current = onTimeout;
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const timer = window.setTimeout(() => timeout.current(), UNDO_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, [restartKey]);
  const dismiss = (event: MouseEvent<HTMLDivElement>) => {
    const toast = group.current;
    if (!toast || isUndoDeadZone(event.clientX, event.clientY, toast.querySelectorAll("button"))) return;
    close.current();
  };
  return (
    // biome-ignore lint/a11y/noNoninteractiveElementInteractions: the toast body is the dismiss surface.
    // biome-ignore lint/a11y/useKeyWithClickEvents: the toast is not focusable; its buttons keep keyboard access and it closes on its own.
    <div
      ref={group}
      className="deck-undo-toast"
      role="group"
      aria-label="Undo or redo the latest deck change"
      onClick={(event) => {
        // Keyboard activation of a button has no pointer position; let that button act.
        if (event.detail > 0) dismiss(event);
      }}
      onContextMenu={(event) => {
        event.preventDefault();
        dismiss(event);
      }}
    >
      {label && <span aria-hidden="true">{label}</span>}
      {saveFailed && (
        <span id="deck-undo-failed-reason" className="deck-visually-hidden">
          Retry or discard the failed save first.
        </span>
      )}
      <button
        type="button"
        aria-label="Undo deck change"
        aria-disabled={saveFailed ? "true" : undefined}
        aria-describedby={saveFailed ? "deck-undo-failed-reason" : undefined}
        title={saveFailed ? "Retry or discard the failed save first." : undefined}
        disabled={!canUndo || busy}
        onClick={onUndo}
      >
        <Icon name="undo" className="ui-icon--button" />
      </button>
      <button
        type="button"
        aria-label="Redo deck change"
        aria-disabled={saveFailed ? "true" : undefined}
        aria-describedby={saveFailed ? "deck-undo-failed-reason" : undefined}
        title={saveFailed ? "Retry or discard the failed save first." : undefined}
        disabled={!canRedo || busy}
        onClick={onRedo}
      >
        <Icon name="redo" className="ui-icon--button" />
      </button>
    </div>
  );
}

export function useDeckOpenScroll(deckId: string | undefined) {
  useEffect(() => {
    if (deckId && window.scrollY !== 0) window.scrollTo({ top: 0, behavior: "instant" });
  }, [deckId]);
}

export function DecksScreen(route: DecksScreenRoute) {
  useEffect(() => {
    prefetchPreconList();
  }, []);
  const [barTarget, setBarTarget] = useState<HTMLElement | null>(null);
  const [presentationDeck, setPresentationDeck] = useState<DeckSummary | null>(null);
  const presentationStale = useRef(false);
  useDeckOpenScroll(route.deckId);
  const workspace = useDeckWorkspace(route);
  const { preconId } = route;
  const {
    activeDeckSummary,
    activeDocument,
    addConstructionCard,
    applyPrintingQuantity,
    backToDecks,
    bufferedPending,
    buffers,
    buildEditsAllowed,
    buildMode,
    buildReviewOpen,
    buildView,
    canImportInto,
    canRedo,
    canUndo,
    cancelCommanderAdd,
    cancelTitleEdit,
    catalogFacts,
    catalogFactsDeckId,
    changeEntryQuantity,
    closeContextMenu,
    closeDeckContextMenu,
    closeUndoWindow,
    collection,
    collectionSettings,
    commanderButton,
    commanderLabels,
    comparisonOpen,
    constructionBusy,
    constructionPending,
    constructionTarget,
    contextCommanderRefusal,
    contextCommanderEligible,
    contextCommanders,
    contextMenu,
    createDeckOpen,
    deckContextActions,
    deckContextMenu,
    deckEditsReady,
    deckId,
    deckStatus,
    decks,
    decksScreen,
    deletableActiveDeck,
    deleteDeckNow,
    deleteFlow,
    deletingDeckId,
    directoryReview,
    displayedDocument,
    draftUnsaved,
    duplicateDeck,
    earlierVersion,
    editorNotice,
    editsAllowed,
    entryArt,
    exportManaBoxText,
    exportOpen,
    expireUndoWindow,
    factsByEntry,
    guardLeave,
    historyActive,
    importer,
    isDetail,
    leftSaveFailures,
    loadDeck,
    message,
    moveFromContextMenu,
    onOpenCard,
    onOpenDeck,
    openImport,
    openPrintingFromContextMenu,
    permanentlyDeleteDeck,
    printingEntry,
    redoDeckEdit,
    registrationRequest,
    reloadDirectory,
    removeFromContextMenu,
    saveFailed,
    saveState,
    savedDocument,
    saveTitle,
    savedDisplayedDocument,
    savedNotice,
    setBuildMode,
    setBuildReviewOpen,
    setBuildView,
    setCollectionMode,
    setCollectionSettings,
    setComparisonOpen,
    setConstructionTarget,
    setContextMenu,
    setCreateDeckOpen,
    setDeleteFlow,
    setExportOpen,
    setLeftSaveFailures,
    setMessage,
    setPhysicalStatus,
    setPrintingEntry,
    setStatsPinned,
    setTitleDraft,
    setTitleEditing,
    setTitleError,
    showCreatedDeck,
    showDeckRefresh,
    showImportedDeck,
    showSavedPresentation,
    statsFactsStatus,
    statsPinned,
    titleDraft,
    titleEditing,
    titleError,
    titleInput,
    titlePencil,
    titleSaving,
    undoBusy,
    undoDeckEdit,
    undoLabel,
    undoWindowRestart,
    validationReloadSignal,
    validationReportTarget,
    versions,
    viewedVersionId,
    writeToken,
  } = workspace;
  // The dialog follows the live entry so its current-printing art and quantities
  // update after a ± edit, not the snapshot captured when the menu opened.
  const livePrintingEntry = printingEntry
    ? (displayedDocument?.version.entries.find((entry) => entry.entryId === printingEntry.entryId) ?? printingEntry)
    : null;
  const livePrintingReference = livePrintingEntry ? deckEntryReference(livePrintingEntry) : null;
  const livePrintingPreview = livePrintingEntry
    ? deckPreviewTarget(livePrintingEntry, factsByEntry.get(livePrintingEntry.entryId))
    : null;
  const printingCounts =
    livePrintingEntry?.identity.state === "known" && displayedDocument
      ? deckPrintingCounts(deckCardNavigationEntries(displayedDocument), livePrintingEntry.identity.oracleId)
      : undefined;
  const savedPlayableQuantity =
    savedDisplayedDocument &&
    displayedDocument &&
    savedDisplayedDocument.version.versionId === displayedDocument.version.versionId
      ? savedDisplayedDocument.version.entries
          .filter((entry) => entry.board === "commander" || entry.board === "mainboard")
          .reduce((sum, entry) => sum + entry.quantity, 0)
      : undefined;
  const leftFailure = leftSaveFailures.at(-1);
  const buildToggle = useRef<HTMLButtonElement>(null);
  const modern = displayedDocument?.version.format === "modern-paper";
  const canToggleBuild = Boolean(displayedDocument && !modern && !earlierVersion && !buildReviewOpen);
  const playtestDocument = buildMode || earlierVersion ? displayedDocument : savedDocument;
  const openDeckSummary =
    activeDocument && activeDeckSummary
      ? {
          ...activeDeckSummary,
          deckId: activeDocument.deckId,
          createdAt: activeDocument.createdAt,
          versionId: activeDocument.version.versionId,
          revision: activeDocument.version.revision,
          title: activeDocument.version.title,
          entryCount: activeDocument.version.entries.length,
          format: activeDocument.version.format,
        }
      : undefined;
  const editDisabled =
    !deckEditsReady ||
    bufferedPending ||
    constructionBusy ||
    Boolean(deletingDeckId) ||
    displayedDocument?.version.versionId !== activeDocument?.version.versionId;
  const closePresentationEdit = () => {
    const stale = presentationStale.current;
    presentationStale.current = false;
    setPresentationDeck(null);
    if (stale) {
      void loadDeck(deckId);
      void reloadDirectory();
    }
  };
  const toggleBuild = () => {
    if (!canToggleBuild || document.querySelector(modalSelector)) return;
    const toggle = () => {
      if (buildMode) {
        if (
          document.activeElement?.closest(
            ".build-workspace, .deck-entry-edit-controls, .deck-construction-search-field, .deck-choose-commander, .deck-context-menu, .deck-undo-toast",
          )
        )
          buildToggle.current?.focus();
        setConstructionTarget(null);
        setContextMenu(null);
        setPrintingEntry(null);
      } else setBuildView("stacks");
      setBuildMode(!buildMode);
    };
    // Leaving Build mode with unsaved edits asks first.
    if (buildMode) guardLeave(toggle);
    else toggle();
  };
  const viewBracketAnalysis = () => {
    if (!buildMode) {
      if (!canToggleBuild) return;
      toggleBuild();
    }
    showBracketAnalysis();
  };
  useEffect(() => {
    if (!canToggleBuild) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (
        !event.ctrlKey ||
        !event.shiftKey ||
        event.altKey ||
        event.metaKey ||
        (event.code !== "Comma" && event.key !== ",") ||
        event.isComposing ||
        event.repeat ||
        event.defaultPrevented
      )
        return;
      const focused = document.activeElement;
      if (!focused || decksScreen.current?.closest("[hidden]")) return;
      if (focused !== document.body && !decksScreen.current?.contains(focused)) return;
      if (focused.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      if (document.querySelector(modalSelector)) return;
      event.preventDefault();
      toggleBuild();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });
  return (
    <section
      ref={decksScreen}
      tabIndex={-1}
      className={`decks-screen${isDetail ? " decks-screen--detail" : ""}${isDetail && buildMode ? " decks-screen--build" : ""}`}
      aria-labelledby="decks-title"
    >
      <div id="build-review-back-slot" />
      <BuildLeaveGuard workspace={workspace} />
      {deleteFlow &&
        (() => {
          const { deck, step, copies, model } = deleteFlow;
          const target = { deckId: deck.deckId, versionId: deck.versionId, title: deck.title };
          const stop = () => setDeleteFlow(null);
          // Once the cards are out of the deck, the delete the user asked for finishes automatically.
          const finish = () => {
            setDeleteFlow(null);
            void deleteDeckNow(deck);
          };
          if (step === "confirm")
            return (
              <DeleteDeckSheet
                title={deck.title}
                busy={Boolean(deletingDeckId)}
                onDelete={() => {
                  setDeleteFlow(null);
                  void deleteDeckNow(deck);
                }}
                onClose={stop}
              />
            );
          if (step === "disassemble-first")
            return (
              <DisassembleFirstSheet
                title={deck.title}
                cards={copies}
                model={model}
                onDisassemble={() => setDeleteFlow({ ...deleteFlow, step: "options" })}
                onClose={stop}
              />
            );
          if (step === "options")
            return (
              <DisassembleOptionsSheet
                copies={copies}
                model={model}
                deckTitle={deck.title}
                deleteCardsAvailable
                onMove={() => setDeleteFlow({ ...deleteFlow, step: "move" })}
                onNewDeck={() => setDeleteFlow({ ...deleteFlow, step: "new-deck" })}
                onDeleteCards={() => setDeleteFlow({ ...deleteFlow, step: "delete-cards" })}
                onClose={stop}
              />
            );
          if (step === "delete-cards")
            return <DeleteRegisteredCardsSheet deck={target} writeToken={writeToken} onDone={finish} onClose={stop} />;
          if (step === "move")
            return <MoveCardsToBinderSheet deck={target} writeToken={writeToken} onDone={finish} onClose={stop} />;
          return (
            <NewDeckFromRegisteredCardsSheet deck={target} writeToken={writeToken} onDone={finish} onClose={stop} />
          );
        })()}
      {isDetail && !buildReviewOpen && !displayedDocument && backToDecks}
      {isDetail && saveState === "failed" && <SaveFailureBar workspace={workspace} />}
      <div className="decks-heading">
        {/* Hidden as a whole on the list, so the empty column leaves no flex gap. */}
        <div className={isDetail ? undefined : "visually-hidden"}>
          <div className="deck-title-row">
            <h1 id="decks-title" className="deck-page-title">
              {titleEditing && isDetail ? (
                <span className="deck-title-editor">
                  <input
                    ref={titleInput}
                    aria-label="Deck name"
                    maxLength={DECK_TITLE_MAX_LENGTH}
                    aria-invalid={Boolean(titleError)}
                    aria-describedby={titleError ? "deck-title-error" : undefined}
                    value={titleDraft}
                    disabled={titleSaving}
                    onChange={(event) => setTitleDraft(event.currentTarget.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        void saveTitle();
                      }
                      if (event.key === "Escape") {
                        event.preventDefault();
                        cancelTitleEdit();
                      }
                    }}
                  />
                  <button
                    type="button"
                    className="deck-title-edit"
                    aria-label="Save deck name"
                    title="Save deck name"
                    disabled={titleSaving}
                    onClick={() => void saveTitle()}
                  >
                    <span aria-hidden="true">
                      <Icon name="check" className="ui-icon--button" />
                    </span>
                  </button>
                  <button
                    type="button"
                    className="deck-title-edit"
                    aria-label="Cancel deck name edit"
                    title="Cancel"
                    disabled={titleSaving}
                    onClick={cancelTitleEdit}
                  >
                    <span aria-hidden="true">
                      <Icon name="close" className="ui-icon--button" />
                    </span>
                  </button>
                </span>
              ) : isDetail ? (
                (activeDocument?.version.title ?? activeDeckSummary?.title ?? "Deck")
              ) : (
                "Decks"
              )}
            </h1>
            {isDetail && activeDocument && !buildReviewOpen && !titleEditing && (
              <button
                ref={titlePencil}
                type="button"
                className="deck-title-edit"
                aria-label="Edit deck name"
                title="Edit deck name"
                disabled={
                  !deckEditsReady ||
                  bufferedPending ||
                  constructionBusy ||
                  Boolean(deletingDeckId) ||
                  displayedDocument?.version.versionId !== activeDocument.version.versionId
                }
                onClick={() => {
                  if (constructionPending.current || buffers.current.get(deckId)?.pending) return;
                  setTitleDraft(activeDocument.version.title);
                  setTitleError("");
                  setTitleEditing(true);
                }}
              >
                <span aria-hidden="true">
                  <Icon name="pencil" className="ui-icon--button" />
                </span>
              </button>
            )}
          </div>
          {titleError && titleEditing && (
            <p id="deck-title-error" role="alert">
              {titleError}
            </p>
          )}
        </div>
        <div className="decks-actions">
          {isDetail && (
            <div className="deck-header-actions">
              {!buildReviewOpen && !modern && (
                <button
                  ref={buildToggle}
                  type="button"
                  className="secondary-button deck-build-toggle"
                  aria-label="Build mode"
                  aria-pressed={buildMode}
                  aria-keyshortcuts="Control+Shift+,"
                  disabled={!canToggleBuild}
                  title={earlierVersion ? "Load the current deck to enter Build mode." : undefined}
                  onClick={toggleBuild}
                >
                  Build mode
                </button>
              )}
              {playtestDocument && !modern && !buildReviewOpen && (
                <DeckPlaytest
                  key={deckId}
                  deckName={playtestDocument.version.title}
                  entries={playtestDocument.version.entries}
                  tokens={playtestDocument.version.tokens}
                  imageSource={(entry, size) => deckCanvasImage(factsByEntry.get(entry.entryId), size === "small")}
                  manaCost={(entry) => factsByEntry.get(entry.entryId)?.manaCost}
                  factsByEntry={factsByEntry}
                />
              )}
              {displayedDocument &&
                !buildReviewOpen &&
                catalogFacts &&
                catalogFactsDeckId.current === displayedDocument.deckId && (
                  <DeckStatsPopover
                    entries={displayedDocument.version.entries}
                    facts={factsByEntry}
                    factsStatus={statsFactsStatus}
                    pinned={statsPinned}
                    onPinnedChange={setStatsPinned}
                  />
                )}
              {!buildReviewOpen && (
                <DeckActionsMenu
                  editAction={
                    openDeckSummary
                      ? {
                          label: "Edit",
                          disabled: editDisabled,
                          title: editDisabled && draftUnsaved ? "Save or discard your changes first." : undefined,
                          onSelect: () => {
                            presentationStale.current = false;
                            setPresentationDeck(openDeckSummary);
                          },
                        }
                      : undefined
                  }
                  importAction={{
                    label: "Import",
                    disabled: !buildEditsAllowed || bufferedPending || constructionBusy,
                    onSelect: () => openImport(deckId),
                  }}
                  duplicateAction={
                    deckId
                      ? {
                          label: "Duplicate",
                          disabled: editDisabled,
                          title: editDisabled && draftUnsaved ? "Save or discard your changes first." : undefined,
                          onSelect: () => void duplicateDeck(deckId),
                        }
                      : undefined
                  }
                  exportAction={
                    activeDocument ? { label: "Export", onSelect: () => void exportManaBoxText() } : undefined
                  }
                  deleteAction={
                    deletableActiveDeck
                      ? {
                          label: deletingDeckId ? "Deleting…" : "Delete",
                          danger: true,
                          disabled: !deckEditsReady || Boolean(deletingDeckId) || constructionBusy || bufferedPending,
                          onSelect: () => void permanentlyDeleteDeck(deletableActiveDeck),
                        }
                      : undefined
                  }
                />
              )}
            </div>
          )}
        </div>
      </div>
      {comparisonOpen && activeDocument && (
        <DeckVersionComparisonDialog
          key={activeDocument.deckId}
          deckId={activeDocument.deckId}
          versions={versions}
          beforeId={
            viewedVersionId !== activeDocument.version.versionId
              ? viewedVersionId
              : ([...versions]
                  .sort((a, b) => b.revision - a.revision)
                  .find((version) => version.versionId !== activeDocument.version.versionId)?.versionId ??
                activeDocument.version.versionId)
          }
          afterId={activeDocument.version.versionId}
          onClose={() => setComparisonOpen(false)}
        />
      )}
      {exportOpen && activeDocument && (
        <DeckTextExportDialog
          key={activeDocument.deckId}
          deckId={activeDocument.deckId}
          versionId={activeDocument.version.versionId}
          title={activeDocument.version.title}
          unsavedChanges={draftUnsaved}
          onClose={() => setExportOpen(false)}
        />
      )}
      {presentationDeck && (
        <DeckPresentationDialog
          deck={presentationDeck}
          writeToken={writeToken}
          onClose={closePresentationEdit}
          onSaved={(deck, body) => {
            showSavedPresentation(deck, body);
            presentationStale.current = false;
            setPresentationDeck(null);
            void loadDeck(deck.deckId);
          }}
          onStale={async () => {
            presentationStale.current = true;
          }}
        />
      )}
      {isDetail && displayedDocument && (
        <>
          {!buildReviewOpen && (
            // The draft keeps the saved versionId while entries change, so validation and price stay on the saved facts.
            <DeckValidationSummary
              barTarget={barTarget}
              format={displayedDocument.version.format}
              entries={displayedDocument.version.entries}
              reloadSignal={validationReloadSignal}
              deckId={displayedDocument.deckId}
              versionId={displayedDocument.version.versionId}
              storedBracket={displayedDocument.checks?.bracket}
              storedValidation={displayedDocument.checks?.validation}
              revision={displayedDocument.version.revision}
              reportTarget={validationReportTarget}
              savedNotice={savedNotice}
              saveState={saveState}
              loading={showDeckRefresh}
              opening={deckStatus === "loading"}
              onViewBracketAnalysis={viewBracketAnalysis}
              writeToken={writeToken}
              playableQuantity={displayedDocument.version.entries
                .filter((entry) => entry.board === "commander" || entry.board === "mainboard")
                .reduce((sum, entry) => sum + entry.quantity, 0)}
              savedPlayableQuantity={savedPlayableQuantity}
              draftUnsaved={saveState === "unsaved" || saveState === "failed"}
              flushPending={async (saveDraft) => {
                const buffer = buffers.current.get(displayedDocument.deckId);
                if (!buffer?.pending) return displayedDocument.version.versionId;
                // Only the user's consent (Save and validate) writes a Build draft; otherwise wait for a write already in flight (#1673).
                if (!(await (saveDraft ? workspace.saveDraft() : buffer.flush()))) return undefined;
                // Edits made meanwhile are a newer draft: the acknowledged revision no longer matches what is shown.
                return buffer.pending ? undefined : buffer.document.version.versionId;
              }}
              priceSummary={
                catalogFacts?.versionId === displayedDocument.version.versionId ? catalogFacts.priceSummary : undefined
              }
            />
          )}
          <div className="deck-physical-slot" aria-busy={bufferedPending} inert={bufferedPending}>
            <DeckPhysical
              registrationRequest={registrationRequest}
              collectionSettings={collectionSettings}
              onCollectionSettings={setCollectionSettings}
              onReviewOpen={setBuildReviewOpen}
              entryArt={entryArt}
              onStatus={setPhysicalStatus}
              editable={deckEditsReady && displayedDocument.version.versionId === activeDocument?.version.versionId}
              document={displayedDocument}
              writeToken={writeToken}
              onApplied={(newDeckId, built) => {
                // A completed Build returns to the plain decklist, as if the deck was just opened.
                if (built) setCollectionMode(false);
                collection.retry();
                void reloadDirectory();
                if (newDeckId && onOpenDeck) onOpenDeck(newDeckId);
                else void loadDeck(newDeckId ?? displayedDocument.deckId);
              }}
            />
          </div>
        </>
      )}
      <DeckLibraryView workspace={workspace} preconId={preconId} catalogRequired={route.catalogRequired} />
      {isDetail && !displayedDocument && deckStatus !== "offline" && <p role="status">Loading deck…</p>}
      {isDetail && !displayedDocument && deckStatus === "offline" && (
        <section className="empty-state">
          <h2>Deck is unavailable</h2>
          <p>This deck could not be opened. Try again, or go back to all decks.</p>
          <details className="error-details">
            <summary>Details</summary>
            <p>{message}</p>
          </details>
          <button type="button" className="secondary-button" onClick={() => void loadDeck(deckId)}>
            Try again
          </button>
        </section>
      )}
      {deckContextMenu && (
        <ContextMenu
          label="Deck actions"
          x={deckContextMenu.x}
          y={deckContextMenu.y}
          anchor={deckContextMenu.anchor}
          opener={deckContextMenu.opener}
          actions={deckContextActions}
          onClose={closeDeckContextMenu}
        />
      )}
      {isDetail && displayedDocument && !buildReviewOpen && (
        <DeckEditorView workspace={workspace} setBarTarget={setBarTarget} />
      )}
      {deckId && (
        // Mounted before its text changes so every Undo/Redo/Restore is announced, even after the window closed.
        <span className="deck-undo-live" aria-live="polite">
          {undoLabel}
        </span>
      )}
      {editsAllowed && (undoLabel || historyActive) && (
        <DeckUndoToast
          label={undoLabel}
          canUndo={canUndo}
          canRedo={canRedo}
          busy={constructionBusy || undoBusy}
          saveFailed={saveFailed}
          restartKey={undoWindowRestart}
          onUndo={() => void undoDeckEdit()}
          onRedo={() => void redoDeckEdit()}
          onTimeout={expireUndoWindow}
          onClose={closeUndoWindow}
        />
      )}
      {editorNotice && (
        <div className="deck-undo-toast deck-action-notice" role="status" aria-live="polite">
          {editorNotice}
        </div>
      )}
      {leftFailure &&
        // This screen is hidden on other tabs, so the notice lives on the page.
        createPortal(
          <div className="deck-message" role="alert">
            <span>
              Changes to “{leftFailure.title}” could not be saved.
              {leftFailure.kept && " They are kept in the deck. Open it to try again."}
            </span>
            <button type="button" onClick={() => showCreatedDeck(leftFailure.deckId)}>
              Open deck
            </button>
            <button type="button" onClick={() => setLeftSaveFailures((current) => current.slice(0, -1))}>
              Dismiss
            </button>
          </div>,
          document.body,
        )}
      {message && !leftFailure && (
        <div className="deck-message" role="alert">
          <span>{message}</span>
          <button type="button" onClick={() => setMessage("")}>
            Dismiss
          </button>
        </div>
      )}
      {editsAllowed && contextMenu?.replacing ? (
        <ContextMenu
          label="Choose commander to replace"
          x={contextMenu.x}
          y={contextMenu.y}
          actions={
            contextCommanders.length
              ? contextCommanders.map((entry) => ({
                  label: `Replace ${commanderLabels.get(entry.entryId)}`,
                  onSelect: () => moveFromContextMenu("commander", entry.entryId),
                }))
              : [{ label: "Cancel", onSelect: closeContextMenu }]
          }
          onClose={closeContextMenu}
        />
      ) : (
        editsAllowed &&
        contextMenu && (
          <DeckContextMenu
            entry={contextMenu.entry}
            x={contextMenu.x}
            y={contextMenu.y}
            onMove={moveFromContextMenu}
            buildMoves={buildMode && buildView === "stacks"}
            onRemove={removeFromContextMenu}
            onQuantity={
              buildMode && buildView !== "list"
                ? (delta) => {
                    const entryId = contextMenu.entry.entryId;
                    closeContextMenu(true);
                    void changeEntryQuantity(entryId, delta).then((result) => {
                      if (/^(Cannot |This card |Deck editing |Quantity must )/.test(result)) setMessage(result);
                    });
                  }
                : undefined
            }
            onReplaceCommander={
              editsAllowed && !modern && contextCommanderEligible && contextCommanders.length
                ? () => {
                    if (contextCommanders.length > 1) setContextMenu({ ...contextMenu, replacing: true });
                    else moveFromContextMenu("commander", contextCommanders[0]?.entryId);
                  }
                : undefined
            }
            onMoveToCommander={
              editsAllowed && !modern && contextCommanderEligible ? () => moveFromContextMenu("commander") : undefined
            }
            disabledBoards={contextCommanderRefusal ? { commander: contextCommanderRefusal } : undefined}
            onChangePrinting={
              editsAllowed && contextMenu.entry.identity.state === "known" ? openPrintingFromContextMenu : undefined
            }
            onClose={closeContextMenu}
          />
        )
      )}
      {editsAllowed && livePrintingEntry && (
        <DeckPrintingDialog
          entry={livePrintingEntry}
          currentPrintingId={livePrintingReference?.printingId ?? livePrintingPreview?.printingId}
          currentFinish={livePrintingReference?.finish}
          counts={printingCounts}
          unassignedQuantity={
            livePrintingEntry.printing.state === "printing" && livePrintingEntry.printing.finish.state === "exact"
              ? 0
              : livePrintingEntry.quantity
          }
          onSaveQuantity={(changes, current) => applyPrintingQuantity(livePrintingEntry.entryId, changes, current)}
          onClose={() => setPrintingEntry(null)}
        />
      )}
      {createDeckOpen && (
        <DeckCreateDialog
          deckCount={decks.length}
          directoryReview={directoryReview}
          writeToken={writeToken}
          onClose={() => setCreateDeckOpen(false)}
          onCreated={(body) => {
            route.onSaved?.();
            showCreatedDeck(body);
          }}
          onFailed={setMessage}
        />
      )}
      <DeckImport
        ref={importer}
        decks={decks}
        deckId={deckId ?? ""}
        writeToken={writeToken}
        canOpen={canImportInto}
        onImported={showImportedDeck}
        onOpenDeck={showCreatedDeck}
      />
      {editsAllowed && constructionTarget === "commander" && (
        <DeckCommanderSearchOverlay
          deckId={deckId}
          busy={constructionBusy}
          onClose={cancelCommanderAdd}
          onAdd={addConstructionCard}
          onError={setMessage}
          returnFocus={() => commanderButton.current}
        />
      )}
    </section>
  );
}
