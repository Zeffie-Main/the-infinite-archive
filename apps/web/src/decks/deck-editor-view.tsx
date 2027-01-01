import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Icon } from "../shared/icons.js";
import { BuildWorkspace } from "./build/build-workspace.js";
import { TokenCardOpenContext } from "./build/build-tokens-section.js";
import { deckCanvasImage } from "./build/deck-canvas.js";
import type { StackImageSource } from "./card-stack.js";
import { CollectionPanel } from "./collection-mode.js";
import { DeckBarSummary, publishDeckBar, useDeckTitleVisible } from "./deck-compact-bar.js";
import { DeckChangeLog } from "./deck-change-log.js";
import { DeckCardList, withDefaultPrintings } from "./deck-card-list.js";
import { DeckConstructionSearch } from "./deck-construction-search.js";
import { deckEntryNavigationEntries, deckEntryReference } from "./deck-navigation.js";
import { DeckStatsPinned, DeckStatsPopover } from "./deck-stats-strip.js";
import { DeckTokensReadyContext } from "./deck-tokens-block.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";

export function DeckEditorView({
  workspace,
  setBarTarget,
}: {
  workspace: DeckWorkspace;
  setBarTarget: (target: HTMLElement | null) => void;
}) {
  const {
    activeDocument,
    addConstructionCard,
    backToDecks,
    beginCommanderAdd,
    bufferedPending,
    editBlocked,
    buildMode,
    buildView,
    catalogFacts,
    catalogFactsDeckId,
    changeEntryQuantity,
    collection,
    collectionActive,
    collectionSettings,
    commanderButton,
    constructionBusy,
    constructionCollectionOnly,
    constructionCollectionToggle,
    deckCardView,
    deckEditsReady,
    deckId,
    deckPreviewVariants,
    deckStatus,
    displayedDocument,
    earlierVersion,
    editsAllowed,
    factsByEntry,
    onOpenCard,
    physicalStatus,
    readVersion,
    restoreSelectedVersion,
    setCollectionSettings,
    setComparisonOpen,
    setConstructionCollectionOnly,
    setContextMenu,
    setMessage,
    setRegistrationRequest,
    setSelectedIds,
    setSelecting,
    setUnavailableEntryArt,
    setValidationReportTarget,
    setStatsPinned,
    statsFactsStatus,
    statsPinned,
    topPanels,
    topPanelsScrollable,
    unavailableEntryArt,
    versions,
    historyState,
    loadHistory,
    viewedVersionId,
  } = workspace;
  const controls = useRef<HTMLDivElement>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const titleVisible = useDeckTitleVisible(!buildMode && !earlierVersion);
  useEffect(() => {
    if (!statsPinned || buildMode) return;
    setSelecting(false);
    setSelectedIds(new Set());
  }, [statsPinned, buildMode, setSelecting, setSelectedIds]);
  useLayoutEffect(() => {
    const root = document.documentElement;
    // Build mode has no pinned search row; its sticky Cards/Stats tab row is the compact bar.
    const element = controls.current ?? document.querySelector<HTMLElement>(".decks-screen .build-tabs");
    if (!element) {
      root.style.removeProperty("--deck-bar-height");
      root.style.removeProperty("--deck-bar-tail");
      return;
    }
    if (element.matches(".build-tabs")) {
      const publish = () => {
        if (element.offsetHeight) root.style.setProperty("--deck-bar-height", `${element.offsetHeight}px`);
      };
      publish();
      const observer = new ResizeObserver(publish);
      observer.observe(element);
      return () => {
        observer.disconnect();
        root.style.removeProperty("--deck-bar-height");
      };
    }
    return publishDeckBar(element);
  }, [displayedDocument?.deckId, buildMode, earlierVersion]);
  if (!displayedDocument) return null;
  const openEntryPreview = (
    entry: (typeof displayedDocument.version.entries)[number],
    ordered: readonly (typeof displayedDocument.version.entries)[number][],
  ) => {
    const reference = deckEntryReference(entry);
    if (!reference) return;
    const sequence = withDefaultPrintings(deckEntryNavigationEntries(ordered), factsByEntry).map((item) => ({
      ...item,
      editable: editsAllowed,
    }));
    const index = sequence.findIndex((item) => item.entryId === entry.entryId);
    onOpenCard?.({ ...reference, printingId: sequence[index]?.printingId }, sequence, index);
  };
  // Build's List and Columns are the saved deck's shared views; only Stacks keeps the canvas.
  const buildList = buildMode && buildView !== "stacks";
  const canvasMode = buildMode && buildView === "stacks";
  const visibleCardView = buildList ? buildView : deckCardView;
  // Build canvas views get their own class so the default deck view's width rules (e.g. List's 720px boards) never reach them.
  const contentView = canvasMode ? "build" : visibleCardView;
  const imageSource: StackImageSource = (entry, size) =>
    !size && unavailableEntryArt[entry.entryId]
      ? undefined
      : deckCanvasImage(
          factsByEntry.get(entry.entryId),
          size ? size === "small" : deckCardView !== "columns" && entry.board !== "commander",
        );
  const openCanvasActions = (
    entry: (typeof displayedDocument.version.entries)[number],
    trigger: HTMLElement,
    point?: { x: number; y: number },
  ) => {
    // Focusing the stack card can start a smooth scroll that dismisses its menu.
    window.scrollTo({ left: window.scrollX, top: window.scrollY, behavior: "instant" });
    const rect = trigger.getBoundingClientRect();
    setContextMenu({
      entry,
      x: point?.x ?? rect.left + 12 * (trigger.currentCSSZoom ?? 1),
      y: point?.y ?? rect.bottom,
    });
  };
  const onImageError = (entry: (typeof displayedDocument.version.entries)[number]) =>
    setUnavailableEntryArt((current) => ({ ...current, [entry.entryId]: true }));
  const canvas = { onOpenCard: openEntryPreview, imageSource, onImageError, previewVariants: deckPreviewVariants };
  const cardList = (
    <DeckTokensReadyContext.Provider value={deckStatus !== "loading"}>
      <DeckCardList
        workspace={workspace}
        entries={displayedDocument.version.entries}
        factsByEntry={factsByEntry}
        tokens={displayedDocument.version.tokens}
      />
    </DeckTokensReadyContext.Provider>
  );
  return (
    <div className="deck-detail-layout">
      <div className="deck-editor">
        {displayedDocument && (
          <div className={`deck-content deck-content--${contentView}`}>
            {/* biome-ignore lint/a11y/noNoninteractiveTabindex: a scrollable
                    region must be keyboard-scrollable (WCAG 2.1.1). */}
            <div ref={topPanels} className="deck-top-panels" tabIndex={topPanelsScrollable ? 0 : undefined}>
              {collectionActive && (
                <div id="deck-collection-panel">
                  <CollectionPanel
                    data={collection.display}
                    error={collection.error}
                    loading={!collection.data && !collection.error}
                    pending={bufferedPending}
                    registered={physicalStatus.registered}
                    registrationAvailable={physicalStatus.supported}
                    retry={collection.retry}
                    onRegister={() => setRegistrationRequest((value) => value + 1)}
                    settings={collectionSettings}
                    onSettings={setCollectionSettings}
                  />
                </div>
              )}
              {statsPinned && catalogFacts && catalogFactsDeckId.current === displayedDocument.deckId && (
                <DeckStatsPinned
                  entries={displayedDocument.version.entries}
                  facts={factsByEntry}
                  factsStatus={statsFactsStatus}
                />
              )}
            </div>
            {!buildMode &&
              (earlierVersion ? (
                <div ref={controls} className="deck-construction-controls">
                  {backToDecks}
                  {constructionCollectionToggle}
                </div>
              ) : (
                // The newest revision pins the add-a-card search, as before Build mode (#1152).
                <DeckConstructionSearch
                  barRef={controls}
                  back={backToDecks}
                  deckId={deckId}
                  busy={!deckEditsReady || constructionBusy}
                  collectionOnly={constructionCollectionOnly}
                  onCollectionOnlyChange={setConstructionCollectionOnly}
                  onAdd={addConstructionCard}
                  onError={setMessage}
                  collectionToggle={constructionCollectionToggle}
                  statsToggle={
                    catalogFacts && catalogFactsDeckId.current === displayedDocument.deckId ? (
                      <span className="deck-bar-stats-slot" hidden={titleVisible}>
                        <DeckStatsPopover
                          entries={displayedDocument.version.entries}
                          facts={factsByEntry}
                          factsStatus={statsFactsStatus}
                          pinned={statsPinned}
                          onPinnedChange={setStatsPinned}
                          hidden={titleVisible}
                        />
                      </span>
                    ) : undefined
                  }
                  above={<DeckBarSummary deckName={displayedDocument.version.title} onDetails={setBarTarget} />}
                />
              ))}
            {earlierVersion && (
              <p className="deck-content-note">
                This is an earlier saved version. Load the current deck to make changes.
              </p>
            )}
            {buildMode && (
              <TokenCardOpenContext.Provider value={onOpenCard}>
                <BuildWorkspace
                  setBarTarget={setBarTarget}
                  workspace={workspace}
                  back={backToDecks}
                  collectionToggle={constructionCollectionToggle}
                  cards={buildList ? cardList : undefined}
                  showCanvas={canvasMode}
                  search={
                    editsAllowed && (
                      <DeckConstructionSearch
                        buildMode
                        deckId={deckId}
                        busy={constructionBusy}
                        collectionOnly={constructionCollectionOnly}
                        onCollectionOnlyChange={setConstructionCollectionOnly}
                        onAdd={addConstructionCard}
                        onError={setMessage}
                        collectionToggle={null}
                      />
                    )
                  }
                  canvas={{
                    ...canvas,
                    edits:
                      editsAllowed && !constructionBusy
                        ? {
                            onActions: openCanvasActions,
                            onQuantity: (entry, delta) => {
                              void changeEntryQuantity(entry.entryId, delta).then((result) => {
                                if (/^(Cannot |This card |Deck editing |Quantity must )/.test(result))
                                  setMessage(result);
                              });
                            },
                            commanderSlot: (
                              <button
                                ref={commanderButton}
                                type="button"
                                className="secondary-button deck-choose-commander"
                                aria-label="Choose commander"
                                disabled={editBlocked}
                                onClick={beginCommanderAdd}
                              >
                                <Icon name="plus" className="ui-icon--label" /> Commander
                              </button>
                            ),
                          }
                        : undefined,
                  }}
                />
              </TokenCardOpenContext.Provider>
            )}
            {!buildMode && cardList}
            <div className="deck-secondary-actions">
              <details
                className="deck-history-disclosure"
                onToggle={(event) => setHistoryOpen(event.currentTarget.open)}
              >
                <summary>
                  Version history <Icon name="chevron-down" className="ui-icon--label deck-history-chevron" />
                </summary>
                {historyState === "loading" && <p role="status">Loading version history…</p>}
                {historyState === "failed" && (
                  <p role="alert">
                    Version history could not be loaded.{" "}
                    <button className="secondary-button" type="button" onClick={() => void loadHistory(deckId)}>
                      Retry
                    </button>
                  </p>
                )}
                <label className="deck-history-select-label" htmlFor="deck-version-history">
                  Choose a saved deck state
                </label>
                <select
                  id="deck-version-history"
                  value={viewedVersionId}
                  onChange={(event) => void readVersion(event.target.value)}
                  disabled={
                    !deckEditsReady ||
                    historyState !== "ready" ||
                    !versions.length ||
                    bufferedPending ||
                    constructionBusy
                  }
                >
                  {versions.map((version) => (
                    <option key={version.versionId} value={version.versionId}>
                      Change {version.revision}
                      {version.active ? " · current" : ""} · {new Date(version.createdAt).toLocaleString()}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={
                    !deckEditsReady ||
                    historyState !== "ready" ||
                    versions.length < 2 ||
                    bufferedPending ||
                    constructionBusy
                  }
                  onClick={() => setComparisonOpen(true)}
                >
                  Compare saved versions
                </button>
                {historyState === "ready" && versions.length < 2 && <p>Save another change to compare versions.</p>}
                {activeDocument &&
                  displayedDocument &&
                  displayedDocument.version.versionId !== activeDocument.version.versionId && (
                    <button
                      type="button"
                      className="deck-history-restore"
                      disabled={!deckEditsReady || constructionBusy}
                      onClick={() => void restoreSelectedVersion()}
                    >
                      Restore this version
                    </button>
                  )}
                {historyState === "ready" && <DeckChangeLog deckId={deckId} versions={versions} open={historyOpen} />}
              </details>
              <div ref={setValidationReportTarget} />
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
