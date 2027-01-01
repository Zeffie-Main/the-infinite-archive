import { type DeckEntry, type DeckTokenCard, normalizeCatalogName } from "@mtg-tool/shared";
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { CardSizeSlider } from "../shared/card-size-slider.js";
import { placeViewportPanel } from "../shared/floating-panel-placement.js";
import { Icon } from "../shared/icons.js";
import { TokenCardOpenContext } from "./build/build-tokens-section.js";
import { DeckCanvas, deckCanvasImage } from "./build/deck-canvas.js";
import { cardStackPin, type StackImageSource } from "./card-stack.js";
import { type DeckCardView, readDeckCardView, writeDeckCardView } from "./deck-card-view.js";
import { deckBoardLabels } from "./deck-construction-search.js";
import { type CardListEdits, DeckEntryRows } from "./deck-entry-rows.js";
import type { DeckEntryFacts } from "./deck-facts.js";
import { DeckListHoverPreview, type DeckHoverPreviewState } from "./deck-hover-preview.js";
import { type DeckCardNavigation, deckEntryNavigationEntries, deckEntryReference } from "./deck-navigation.js";
import {
  compareDeckEntries,
  compareDeckGroups,
  type DeckGroup,
  type DeckGroupMode,
  type DeckOrganizationKey,
  deckFactLabel,
  deckGroupFor,
} from "./deck-organization.js";
import type { DecksScreenProps } from "./deck-screen-types.js";
import { DeckSelectBar, type SelectionAction, type SelectionTarget } from "./deck-select-bar.js";
import { DeckTokensBlock, TokensAndExtrasBlock } from "./deck-tokens-block.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";
import type { Variant } from "../shared/types.js";

/** An entry with no printing opens the printing its row icon shows: deck facts' default art. */
export function withDefaultPrintings(
  items: DeckCardNavigation[],
  facts: ReadonlyMap<string, Pick<DeckEntryFacts, "art">>,
): DeckCardNavigation[] {
  return items.map((item) => {
    const art = facts.get(item.entryId)?.art;
    return item.printingId || art?.state !== "known" ? item : { ...item, printingId: art.printingId };
  });
}

export function isOrganizationDefault(
  sort: DeckOrganizationKey,
  direction: "asc" | "desc",
  field: DeckOrganizationKey,
  value: string,
  group: DeckGroupMode,
): boolean {
  return sort === "name" && direction === "asc" && field === "name" && value === "" && group === "none";
}

const emptySelection: ReadonlySet<string> = new Set();

const organizationLabels: Record<DeckOrganizationKey | DeckGroupMode, string> = {
  name: "Name",
  manaValue: "Mana Value",
  type: "Type",
  role: "Role",
  colors: "Color",
  rarity: "Rarity",
  set: "Set",
  none: "None",
};

/**
 * The deck's card list, its view/filter/organize toolbar and its tokens.
 * A saved deck passes its workspace; a read-only view passes facts and callbacks only.
 */
export function DeckCardList({
  workspace,
  edits,
  entries,
  factsByEntry,
  readOnly = false,
  preview,
  onHoverCard,
  onOpenCard,
  previewVariants,
  productTokens,
  tokens,
}: {
  workspace?: DeckWorkspace;
  /** A list that is not a deck, such as a wishlist: one plain group of cards with its own edits. */
  edits?: CardListEdits;
  entries: readonly DeckEntry[];
  factsByEntry: ReadonlyMap<string, DeckEntryFacts>;
  readOnly?: boolean;
  preview?: DeckHoverPreviewState | null;
  onHoverCard?: (entry: DeckEntry, facts?: DeckEntryFacts) => void;
  onOpenCard?: DecksScreenProps["onOpenCard"];
  /** A read-only view's own loaded printings; a saved deck reads the workspace's shared preview cache. */
  previewVariants?: ReadonlyMap<string, Variant>;
  productTokens?: readonly DeckTokenCard[];
  /** The active saved revision's stored tokens. */
  tokens?: readonly DeckTokenCard[];
}) {
  const viewOwner = edits ? "wishlist" : "deck";
  const [localView, setLocalView] = useState<DeckCardView>(() => readDeckCardView(viewOwner));
  const [localSort, setLocalSort] = useState<DeckOrganizationKey>("name");
  const [localDirection, setLocalDirection] = useState<"asc" | "desc">("asc");
  const [localFilterField, setLocalFilterField] = useState<DeckOrganizationKey>("name");
  const [localFilterValue, setLocalFilterValue] = useState("");
  const [localGroup, setLocalGroup] = useState<DeckGroupMode | null>(null);
  const [localOrganizationOpen, setLocalOrganizationOpen] = useState(false);
  const [localUnavailableArt, setLocalUnavailableArt] = useState<Record<string, boolean>>({});
  const [tokenPreview, setTokenPreview] = useState<DeckTokenCard | null>(null);
  const [selectionAction, setSelectionAction] = useState<SelectionAction>("move");
  const [selectionTarget, setSelectionTarget] = useState<SelectionTarget>("mainboard");

  const buildMode = workspace?.buildMode ?? false;
  const buildView = buildMode && workspace ? workspace.buildView : undefined;
  // Build's List and Columns render this same component; Build's Stacks renders its own canvas.
  const buildList = buildView === "list" || buildView === "columns";
  const deckCardView: DeckCardView =
    buildView === "list" || buildView === "columns" ? buildView : (workspace?.deckCardView ?? localView);
  const visibleCardView = deckCardView;
  const deckSort = buildList && workspace ? workspace.buildSort : (workspace?.deckSort ?? localSort);
  const deckDirection = buildList ? "asc" : (workspace?.deckDirection ?? localDirection);
  const deckFilterField = buildList ? "name" : (workspace?.deckFilterField ?? localFilterField);
  const deckFilterValue = buildList ? "" : (workspace?.deckFilterValue ?? localFilterValue);
  const deckGroup = buildList
    ? workspace?.buildGroup === "role"
      ? "role"
      : "none"
    : (workspace?.deckGroup ?? localGroup ?? (visibleCardView === "stacks" ? "type" : "none"));
  const organizationOpen = workspace?.organizationOpen ?? localOrganizationOpen;
  const unavailableEntryArt = workspace?.unavailableEntryArt ?? localUnavailableArt;
  const setUnavailableEntryArt = workspace?.setUnavailableEntryArt ?? setLocalUnavailableArt;
  const hoverPreview = preview !== undefined ? preview : (workspace?.deckHoverPreview ?? null);
  const stackVariants = previewVariants ?? workspace?.deckPreviewVariants;
  const showDeckHoverPreview = onHoverCard ?? workspace?.showDeckHoverPreview ?? (() => {});
  const previewCard = (entry: DeckEntry, facts?: DeckEntryFacts) => {
    setTokenPreview(null);
    showDeckHoverPreview(entry, facts);
  };
  const openCard = onOpenCard ?? workspace?.onOpenCard;
  const setDeckCardView = workspace?.setDeckCardView ?? setLocalView;
  const setDeckSort = workspace?.setDeckSort ?? setLocalSort;
  const setDeckDirection = workspace?.setDeckDirection ?? setLocalDirection;
  const setDeckFilterField = workspace?.setDeckFilterField ?? setLocalFilterField;
  const setDeckFilterValue = workspace?.setDeckFilterValue ?? setLocalFilterValue;
  const setDeckGroup = workspace?.setDeckGroup ?? setLocalGroup;
  const setOrganizationOpen = workspace?.setOrganizationOpen ?? setLocalOrganizationOpen;
  const editsAllowed = workspace?.editsAllowed ?? false;
  const selecting = workspace?.selecting ?? false;
  const selectedIds = workspace?.selectedIds ?? emptySelection;
  const selectionAvailable = Boolean(workspace && !buildMode && !readOnly && !edits && editsAllowed);
  const searchInput = useRef<HTMLInputElement>(null);
  const organizationTrigger = useRef<HTMLButtonElement>(null);
  const organizationPanel = useRef<HTMLDivElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const selectToggle = useRef<HTMLButtonElement>(null);
  const leaveSelection = () => {
    workspace?.setSelecting(false);
    workspace?.setSelectedIds(new Set());
    selectToggle.current?.focus();
  };
  const applySelection = async () => {
    if (!workspace) return;
    const result = await workspace.bulkEditEntries(
      [...selectedIds],
      selectionAction === "remove" ? { kind: "remove" } : { kind: "move", board: selectionTarget },
    );
    if (!result.includes("Saving…") && !result.includes("Not saved yet.")) return workspace.showEditorNotice(result);
    workspace.setSelectedIds(new Set());
    selectToggle.current?.focus();
  };
  // A stuck toolbar must push the preview rail below it. Build mode's toolbar stays in flow.
  useLayoutEffect(() => {
    const element = toolbar.current;
    const root = document.documentElement;
    if (!element || buildMode) {
      root.style.removeProperty("--deck-toolbar-height");
      return;
    }
    // A tab that stays mounted while hidden must not set the visible tab's height.
    const sync = () => {
      if (element.offsetHeight) root.style.setProperty("--deck-toolbar-height", `${element.offsetHeight}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--deck-toolbar-height");
    };
  }, [buildMode]);
  useLayoutEffect(() => {
    if (!organizationOpen || !organizationTrigger.current || !organizationPanel.current) return;
    const panel = organizationPanel.current;
    const place = () => {
      if (!organizationTrigger.current) return;
      const anchor = organizationTrigger.current.getBoundingClientRect();
      panel.style.maxWidth = `${Math.max(0, anchor.right / (panel.currentCSSZoom ?? 1) - 16)}px`;
      const position = placeViewportPanel(panel, anchor, panel.getBoundingClientRect());
      panel.style.left = `${position.left}px`;
      panel.style.top = `${position.top}px`;
    };
    place();
    const close = () => {
      setOrganizationOpen(false);
      organizationTrigger.current?.focus();
    };
    const outside = (event: PointerEvent) => {
      if (
        event.target instanceof Node &&
        !panel.contains(event.target) &&
        !organizationTrigger.current?.contains(event.target)
      ) {
        close();
        requestAnimationFrame(() => organizationTrigger.current?.focus());
      }
    };
    const keydown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        close();
      }
    };
    document.addEventListener("pointerdown", outside);
    document.addEventListener("keydown", keydown);
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      document.removeEventListener("pointerdown", outside);
      document.removeEventListener("keydown", keydown);
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [organizationOpen, setOrganizationOpen]);
  useEffect(() => {
    if (!selecting || !selectionAvailable) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Element | null;
      // Menus, dialogs and text fields keep their own Escape.
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        target?.closest?.('[role="menu"],[role="dialog"],dialog,input:not([type="checkbox"])')
      )
        return;
      leaveSelection();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });

  const query = normalizeCatalogName(deckFilterValue);
  const filteredEntries = entries.filter((entry) => {
    if (!query) return true;
    const value =
      deckFilterField === "name" ? entry.name : deckFactLabel(factsByEntry.get(entry.entryId)?.[deckFilterField]);
    return value !== "Unknown" && normalizeCatalogName(value).includes(query);
  });
  const organized = (shown: DeckEntry[]) =>
    [...shown].sort((left, right) => compareDeckEntries(left, right, deckSort, deckDirection, factsByEntry));
  const groupsOf = (shown: DeckEntry[]) => {
    const groups = new Map<string, DeckGroup>();
    for (const entry of shown) {
      const group = deckGroupFor(entry, deckGroup, factsByEntry.get(entry.entryId));
      const existing = groups.get(group.label);
      if (existing) existing.entries.push(entry);
      else groups.set(group.label, { ...group, entries: [entry] });
    }
    return [...groups.values()].sort((left, right) => compareDeckGroups(left, right, deckGroup, deckDirection));
  };
  const deckSections = (["commander", "mainboard", "sideboard", "companion", "maybeboard"] as const).map((board) => {
    const boardEntries = organized(
      filteredEntries.filter(
        (entry) => entry.board === board || (board === "maybeboard" && entry.board === "considering"),
      ),
    );
    return { board, entries: boardEntries, groups: groupsOf(boardEntries) };
  });
  const shownEntries = deckSections.flatMap((section) => section.groups.flatMap((group) => group.entries));
  // A wishlist keeps its shown order; a deck or read-only view follows the rows on screen.
  const listed = edits ? groupsOf(organized(filteredEntries)).flatMap((group) => group.entries) : shownEntries;
  const navigationFor = (ordered: readonly DeckEntry[]): DeckCardNavigation[] => {
    if (readOnly) return deckEntryNavigationEntries(ordered, false);
    if (edits) return withDefaultPrintings(deckEntryNavigationEntries(ordered, false), factsByEntry);
    return withDefaultPrintings(deckEntryNavigationEntries(ordered), factsByEntry).map((item) => ({
      ...item,
      editable: editsAllowed,
    }));
  };
  const navigation = navigationFor(listed);
  const openEntry = (entry: DeckEntry, ordered?: readonly DeckEntry[]) => {
    const reference = deckEntryReference(entry);
    if (!reference) return;
    const items = ordered ? navigationFor(ordered) : navigation;
    const index = items.findIndex((item) => item.entryId === entry.entryId);
    openCard?.({ ...reference, printingId: items[index]?.printingId }, items, index);
  };
  const imageSource: StackImageSource = (entry, size) =>
    readOnly
      ? deckCanvasImage(factsByEntry.get(entry.entryId), size === "small")
      : !size && unavailableEntryArt[entry.entryId]
        ? undefined
        : deckCanvasImage(
            factsByEntry.get(entry.entryId),
            size ? size === "small" : deckCardView !== "columns" && entry.board !== "commander",
          );
  const openCanvasActions = (entry: DeckEntry, trigger: HTMLElement, point?: { x: number; y: number }) => {
    const setContextMenu = workspace?.setContextMenu ?? edits?.setContextMenu;
    if (!setContextMenu) return;
    const rect = trigger.getBoundingClientRect();
    setContextMenu({
      entry,
      x: point?.x ?? rect.left + 12 * (trigger.currentCSSZoom ?? 1),
      y: point?.y ?? rect.bottom,
    });
  };
  const onImageError = readOnly
    ? () => {}
    : (entry: DeckEntry) => setUnavailableEntryArt((current) => ({ ...current, [entry.entryId]: true }));

  return (
    <div
      className={`deck-card-list deck-content--${visibleCardView}`}
      // A read-only card opens no deck menu; stop the deck library's empty-space
      // menu from listening on the document, and leave the browser menu alone.
      onContextMenu={readOnly ? (event) => event.stopPropagation() : undefined}
    >
      {!readOnly && <h2 className="deck-visually-hidden">{edits ? "Cards" : "Deck card list"}</h2>}
      <div className="deck-list-workspace">
        <DeckListHoverPreview
          entry={entries.find((entry) => entry.entryId === hoverPreview?.entryId)}
          preview={hoverPreview}
          token={tokenPreview}
        />
        <div className="deck-list-card-column">
          {/* Build's bar owns View and Sort by, so the saved deck's toolbar stays out of Build. */}
          {!buildMode && (
            <div ref={toolbar} className="deck-list-toolbar deck-list-toolbar--end">
              <div className="deck-list-actions">
                <label className="deck-browse-search">
                  <span className="deck-visually-hidden">Search cards</span>
                  <input
                    ref={searchInput}
                    type="search"
                    placeholder="Search cards"
                    value={deckFilterValue}
                    onChange={(event) => setDeckFilterValue(event.currentTarget.value)}
                  />
                </label>
                {!buildList && (
                  <fieldset className="view-switch">
                    <legend className="deck-visually-hidden">{edits ? "Card view" : "Deck card view"}</legend>
                    {(["list", "columns", "stacks"] as const).map((view) => (
                      <button
                        key={view}
                        type="button"
                        aria-pressed={deckCardView === view}
                        onClick={() => {
                          setDeckCardView(view);
                          writeDeckCardView(view, viewOwner);
                        }}
                      >
                        {view === "list" ? "List" : view === "columns" ? "Columns" : "Stacks"}
                      </button>
                    ))}
                  </fieldset>
                )}
                {selectionAvailable && (
                  <button
                    ref={selectToggle}
                    className="secondary-button"
                    type="button"
                    aria-pressed={selecting}
                    onClick={() => (selecting ? leaveSelection() : workspace?.setSelecting(true))}
                  >
                    Select
                  </button>
                )}
                {visibleCardView !== "list" && <CardSizeSlider />}
                <div className="deck-organization-dock">
                  <button
                    type="button"
                    ref={organizationTrigger}
                    className="deck-organization-trigger"
                    aria-label="Sort, filter, and group cards"
                    aria-expanded={organizationOpen}
                    aria-controls="deck-factual-controls"
                    onClick={() => setOrganizationOpen((open) => !open)}
                  >
                    Organize
                  </button>
                </div>
              </div>
            </div>
          )}
          {!buildMode && organizationOpen && (
            <div
              ref={organizationPanel}
              id="deck-factual-controls"
              role="group"
              className="deck-factual-controls"
              aria-label={edits ? "Card organization" : "Deck card organization"}
            >
              <button
                type="button"
                className="deck-organization-close"
                onClick={() => {
                  setOrganizationOpen(false);
                  organizationTrigger.current?.focus();
                }}
              >
                Close
              </button>
              <label>
                Sort by
                <select
                  value={deckSort}
                  onChange={(event) => setDeckSort(event.currentTarget.value as DeckOrganizationKey)}
                >
                  {(["name", "manaValue", "type", "colors", "rarity", "set"] as const).map((field) => (
                    <option key={field} value={field}>
                      {organizationLabels[field]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Direction
                <select
                  value={deckDirection}
                  onChange={(event) => setDeckDirection(event.currentTarget.value as "asc" | "desc")}
                >
                  <option value="asc">Ascending</option>
                  <option value="desc">Descending</option>
                </select>
              </label>
              <label>
                Filter by
                <select
                  value={deckFilterField}
                  onChange={(event) => setDeckFilterField(event.currentTarget.value as DeckOrganizationKey)}
                >
                  {(["name", "manaValue", "type", "colors", "rarity", "set"] as const).map((field) => (
                    <option key={field} value={field}>
                      {organizationLabels[field]}
                    </option>
                  ))}
                </select>
              </label>
              <label>
                Contains
                <input
                  type="search"
                  value={deckFilterValue}
                  onChange={(event) => setDeckFilterValue(event.currentTarget.value)}
                  placeholder="Filter cards"
                />
              </label>
              <label>
                Group by
                <select
                  value={deckGroup}
                  onChange={(event) => setDeckGroup(event.currentTarget.value as DeckGroupMode)}
                >
                  {(["none", "manaValue", "type", "role", "colors", "rarity", "set"] as const)
                    .filter((field) => !edits || field !== "role")
                    .map((field) => (
                      <option key={field} value={field}>
                        {organizationLabels[field]}
                      </option>
                    ))}
                </select>
              </label>
              <button
                type="button"
                className="deck-organization-reset"
                disabled={isOrganizationDefault(deckSort, deckDirection, deckFilterField, deckFilterValue, deckGroup)}
                onClick={() => {
                  setDeckSort("name");
                  setDeckDirection("asc");
                  setDeckFilterField("name");
                  setDeckFilterValue("");
                  setDeckGroup("none");
                }}
              >
                Reset
              </button>
            </div>
          )}
          {buildList && entries.length === 0 && <p>No cards yet. Use Add cards in the bar above to start.</p>}
          {query && !filteredEntries.length && (
            <div className="deck-search-empty">
              <p>No cards match your search.</p>
              <button
                type="button"
                className="secondary-button"
                onClick={() => {
                  setDeckFilterValue("");
                  searchInput.current?.focus();
                }}
              >
                Clear search
              </button>
            </div>
          )}
          {(() => {
            if (query && !filteredEntries.length) return null;
            // The document already carries names, quantities and boards; facts only
            // fill art, type and set, so the rows never wait behind a facts read.
            if (visibleCardView === "stacks")
              return (
                <DeckCanvas
                  entries={filteredEntries}
                  facts={factsByEntry}
                  view="stacks"
                  group={deckGroup}
                  sort={deckSort}
                  direction={deckDirection}
                  // Saved-deck Stacks renders as Build's, but without Build's edits (#1408).
                  flowBoards
                  flowLabel={edits && "Cards"}
                  pinnedEntryId={
                    workspace
                      ? cardStackPin({
                          menu: workspace.contextMenu?.entry.entryId,
                          printing: workspace.printingEntry?.entryId,
                          expanded: workspace.openCardEntryId,
                        })
                      : edits?.pinnedEntryId
                  }
                  onReadonlyStackActions={editsAllowed || edits ? openCanvasActions : undefined}
                  onQuantity={
                    editsAllowed || edits
                      ? (entry: DeckEntry, delta: 1 | -1) => {
                          void (workspace ?? edits)?.changeEntryQuantity(entry.entryId, delta);
                        }
                      : undefined
                  }
                  onOpenCard={openEntry}
                  imageSource={imageSource}
                  onImageError={onImageError}
                  previewVariants={stackVariants}
                  selection={
                    selectionAvailable && selecting
                      ? { selected: selectedIds, onToggle: workspace?.toggleSelected ?? (() => {}) }
                      : undefined
                  }
                />
              );
            const hasCommander = entries.some((entry) => entry.board === "commander");
            return deckSections.map(({ board, entries: boardEntries, groups: orderedGroups }) => {
              const commanderSlot =
                board === "commander" &&
                !hasCommander &&
                editsAllowed &&
                workspace?.displayedDocument?.version.format !== "modern-paper";
              if (!boardEntries.length && !commanderSlot) return null;
              const boardLabel = edits ? "Cards" : deckBoardLabels[board];
              return (
                <section className={`deck-board deck-board--${board}`} key={board} aria-label={boardLabel}>
                  <h3>
                    {boardLabel} <span>{boardEntries.reduce((sum, entry) => sum + entry.quantity, 0)}</span>
                  </h3>
                  <ul>
                    {commanderSlot ? (
                      <li className="deck-commander-slot">
                        <button
                          ref={workspace?.commanderButton}
                          type="button"
                          className="deck-choose-commander"
                          aria-label="Choose commander"
                          title="Choose commander"
                          disabled={!editsAllowed || workspace?.constructionBusy || workspace?.editBlocked}
                          onClick={workspace?.beginCommanderAdd}
                        >
                          <Icon name="plus" className="ui-icon--label" /> Commander
                        </button>
                      </li>
                    ) : (
                      orderedGroups.map((group) => (
                        <Fragment key={group.label || "all"}>
                          {deckGroup !== "none" && board !== "commander" && (
                            <li className="deck-group-label">
                              <h4>
                                <span className="deck-group-label-value">{group.label}</span>
                              </h4>
                            </li>
                          )}
                          <DeckEntryRows
                            entries={group.entries}
                            factsByEntry={factsByEntry}
                            deckCardView={visibleCardView}
                            unavailableEntryArt={unavailableEntryArt}
                            setUnavailableEntryArt={setUnavailableEntryArt}
                            showDeckHoverPreview={previewCard}
                            openEntryPreview={openEntry}
                            workspace={workspace}
                            edits={edits}
                            readOnly={readOnly}
                          />
                        </Fragment>
                      ))
                    )}
                  </ul>
                </section>
              );
            });
          })()}
          {!buildMode && entries.length > 0 && (
            <TokenCardOpenContext.Provider value={openCard}>
              {productTokens ? (
                <TokensAndExtrasBlock tokens={productTokens} onPreviewToken={setTokenPreview} />
              ) : (
                <DeckTokensBlock
                  entries={entries}
                  tokens={tokens}
                  onSaveToken={workspace?.editsAllowed ? workspace.saveTokenPrinting : undefined}
                  onPreviewToken={setTokenPreview}
                />
              )}
            </TokenCardOpenContext.Provider>
          )}
          {selectionAvailable && selecting && (
            <DeckSelectBar
              selectedCount={selectedIds.size}
              action={selectionAction}
              target={selectionTarget}
              onActionChange={setSelectionAction}
              onTargetChange={setSelectionTarget}
              applyDisabled={
                !editsAllowed || (workspace?.constructionBusy ?? false) || (workspace?.editBlocked ?? false)
              }
              onApply={() => void applySelection()}
              onClear={() => workspace?.setSelectedIds(new Set())}
            />
          )}
        </div>
      </div>
    </div>
  );
}
