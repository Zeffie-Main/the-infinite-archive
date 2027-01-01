import type { DeckEntry } from "@mtg-tool/shared";
import { type ComponentProps, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { cardStackPin } from "../card-stack.js";
import { indexDeckFacts } from "../deck-facts.js";
import { DeckSelectBar, type SelectionAction, type SelectionTarget } from "../deck-select-bar.js";
import {
  computeDeckStats,
  curveCap,
  deckEntryMatchesStatFocus,
  isDeckStatsEntry,
  type StatFocus,
  statFocusCount,
} from "../deck-stats.js";
import { colorNames } from "../deck-stats-strip.js";
import type { DeckWorkspace } from "../use-deck-workspace.js";
import { BuildChecks } from "./build-checks.js";
import { BuildDeck } from "./build-deck.js";
import { BuildKeyHelp, cardKeyCommand } from "./build-key-help.js";
import { BuildProposals } from "./build-proposals.js";
import { BuildSaveButton } from "./build-save.js";
import { BuildStatsSection } from "./build-stats-section.js";
import { BuildTabs, CARDS_SECTION_ID } from "./build-tabs.js";
import { useBuildTutorial } from "./build-tutorial.js";
import { CardSizeSlider } from "../../shared/card-size-slider.js";
import { BuildTokensSection } from "./build-tokens-section.js";
import { DeckCanvas } from "./deck-canvas.js";

type CanvasProps = Pick<ComponentProps<typeof DeckCanvas>, "edits" | "onOpenCard" | "imageSource" | "onImageError">;

export function BuildWorkspace({
  setBarTarget,
  workspace,
  search,
  canvas,
  cards,
  back,
  collectionToggle,
  showCanvas,
}: {
  workspace: DeckWorkspace;
  setBarTarget: (target: HTMLElement | null) => void;
  search: ReactNode;
  canvas: CanvasProps;
  /** Build's List and Columns render the saved deck's shared card list under the tabs. */
  cards?: ReactNode;
  back: ReactNode;
  /** The default view's Collection panel trigger, shown last in the row. */
  collectionToggle: ReactNode;
  showCanvas: boolean;
}) {
  const {
    buildGroup,
    buildSort,
    buildView,
    displayedDocument,
    factsByEntry,
    organizationLabels,
    savedDocument,
    setBuildGroup,
    setBuildSort,
  } = workspace;

  const current = useRef(workspace);
  current.current = workspace;
  const entries = displayedDocument?.version.entries ?? [];
  const tutorial = useBuildTutorial({
    commanderFormat: displayedDocument?.version.format === "commander-paper-multiplayer",
    hasCommander: entries.some((entry) => entry.board === "commander"),
    hasMainboardCard: entries.some((entry) => entry.board === "mainboard"),
    saved: workspace.saveState === "idle",
    deckSize: entries
      .filter((entry) => entry.board === "commander" || entry.board === "mainboard")
      .reduce((total, entry) => total + entry.quantity, 0),
  });
  const { selecting, setSelecting, selectedIds: selected, setSelectedIds: setSelected } = workspace;
  // Chart focus only dims cards; it is separate from selection and never edits the deck.
  const [statFocus, setStatFocus] = useState<StatFocus>();
  const focusName =
    statFocus &&
    (statFocus.kind === "curve"
      ? `Mana value ${statFocus.value}${statFocus.value === curveCap ? " or more" : ""}`
      : statFocus.kind === "color"
        ? `${colorNames[statFocus.value]} cards`
        : `${statFocus.value} cards`);
  const focusCount = useMemo(
    () => statFocus && statFocusCount(computeDeckStats(entries, factsByEntry), statFocus),
    [statFocus, entries, factsByEntry],
  );
  const [focusNotice, setFocusNotice] = useState("");
  useEffect(() => setStatFocus(undefined), [workspace.deckId]);
  useEffect(() => {
    if (statFocus) setFocusNotice("");
  }, [statFocus]);
  // An edit that empties the focused bucket clears it, but only once the facts are current so loading never clears it.
  useEffect(() => {
    if (focusCount !== 0 || workspace.statsFactsStatus !== "current") return;
    setStatFocus(undefined);
    setFocusNotice(`Chart focus cleared: no ${focusName?.toLowerCase()} left.`);
  }, [focusCount, focusName, workspace]);
  const [action, setAction] = useState<SelectionAction>("move");
  const [target, setTarget] = useState<SelectionTarget>("mainboard");
  const selectToggle = useRef<HTMLButtonElement>(null);
  const leaveSelection = () => {
    setSelecting(false);
    setSelected(new Set());
    selectToggle.current?.focus();
  };
  useEffect(() => {
    if (!selecting && !statFocus) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Element | null;
      // Menus, dialogs and text fields keep their own Escape.
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        target?.closest?.('[role="menu"],[role="dialog"],dialog,input:not([type="checkbox"])')
      )
        return;
      // Escape clears the chart focus first, then leaves selection on the next press.
      if (statFocus) setStatFocus(undefined);
      else leaveSelection();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });
  const [keysOpen, setKeysOpen] = useState(false);
  // Focused-card keys: + and - change the quantity, R removes, ? opens the shortcut sheet. Columns rows count too.
  useEffect(() => {
    const onKey = (event: globalThis.KeyboardEvent) => {
      const hit = cardKeyCommand(event);
      if (!hit) return;
      const { command, entryId } = hit;
      if (command === "help") return void (event.preventDefault(), setKeysOpen(true));
      const w = current.current;
      const entry = w.displayedDocument?.version.entries.find((item) => item.entryId === entryId);
      if (!entry || !w.editsAllowed || w.constructionBusy) return;
      // Plain edit controls hide quantity for the commander; at 1 copy "-" never removes (R does).
      if (command !== "remove" && (entry.board === "commander" || (command === "decrease" && entry.quantity === 1)))
        return;
      event.preventDefault();
      const done =
        command === "remove"
          ? w.removeConstructionEntry(entryId)
          : w.changeEntryQuantity(entryId, command === "increase" ? 1 : -1);
      void done.then((result) => {
        if (/^(Cannot |This card |Deck editing |Quantity must )/.test(result)) w.showEditorNotice(result);
        if (command === "remove") window.requestAnimationFrame(() => w.focusAfterEntryRemoval(entryId));
      });
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);
  const apply = async () => {
    const result = await workspace.bulkEditEntries(
      [...selected],
      action === "remove" ? { kind: "remove" } : { kind: "move", board: target },
    );
    if (!result.includes("Not saved yet.")) return workspace.showEditorNotice(result);
    setSelected(new Set());
    selectToggle.current?.focus();
  };
  // Proposals and Fill deck read the saved revision, so they wait for a clean draft; selection edits work on the draft.
  const canApply = workspace.editsAllowed && !workspace.constructionBusy && !workspace.bufferedPending;
  const canApplySelection = workspace.editsAllowed && !workspace.constructionBusy && !workspace.editBlocked;
  const canvasProps = {
    entries,
    facts: factsByEntry,
    factsUnavailable: workspace.catalogFactsFailed || workspace.draftFactsFailed,
    view: "stacks",
    group: buildGroup,
    sort: buildSort,
    direction: "asc",
    showEmptyBoards: true,
    flowBoards: true,
    // The right-click menu, its printing picker, and the expanded card view keep their card open (#1244, #1315).
    pinnedEntryId: cardStackPin({
      menu: workspace.contextMenu?.entry.entryId,
      printing: workspace.printingEntry?.entryId,
      expanded: workspace.openCardEntryId,
    }),
    dimmed: statFocus
      ? (entry: DeckEntry) =>
          isDeckStatsEntry(entry) && !deckEntryMatchesStatFocus(entry, factsByEntry.get(entry.entryId), statFocus)
      : undefined,
    selection:
      selecting && canvas.edits
        ? {
            selected,
            onToggle: workspace.toggleSelected,
          }
        : undefined,
    ...canvas,
  } satisfies ComponentProps<typeof DeckCanvas>;

  const control = { focus: statFocus, onFocus: setStatFocus };

  return (
    <div className="build-page">
      <div className="build-bar" role="toolbar" aria-label="Build controls">
        <div className="build-bar-group build-bar-search">
          {back}
          {search}
        </div>
        <div className="build-bar-group">
          <div className="build-toolbar build-bar-view">
            <BuildViewPicker workspace={workspace} />
          </div>
          {workspace.buildView !== "list" && <CardSizeSlider />}
          <label>
            Sort by
            <select value={buildSort} onChange={(event) => setBuildSort(event.currentTarget.value as typeof buildSort)}>
              {(["name", "manaValue", "type", "colors", "rarity", "set"] as const).map((field) => (
                <option key={field} value={field}>
                  {organizationLabels[field]}
                </option>
              ))}
            </select>
          </label>
          <label>
            Group by
            <select
              value={buildGroup}
              onChange={(event) => setBuildGroup(event.currentTarget.value as typeof buildGroup)}
            >
              {/* As in the saved deck, only Stacks groups by type on its own. */}
              <option value="type">{showCanvas ? "Type" : "None"}</option>
              <option value="role">Role</option>
            </select>
          </label>
        </div>
        <div className="build-bar-group">
          {canvas.edits && (
            <button
              ref={selectToggle}
              className="secondary-button"
              type="button"
              aria-pressed={selecting}
              onClick={() => (selecting ? leaveSelection() : setSelecting(true))}
            >
              Select
            </button>
          )}
          {workspace.savedDocument && workspace.writeToken && (
            <BuildDeck
              key={workspace.deckId}
              deckId={workspace.deckId}
              versionId={workspace.savedDocument.version.versionId}
              writeToken={workspace.writeToken}
              fill={entries.some(({ board }) => board === "mainboard")}
              ready={canApply}
              onResult={async (result, signal) => {
                if (signal.aborted) return;
                if (
                  current.current.bufferedPending ||
                  current.current.constructionBusy ||
                  current.current.savedDocument?.version.versionId !== workspace.savedDocument?.version.versionId
                )
                  throw new Error("The deck changed. Generate again.");
                current.current.deckFactsIndex.current = indexDeckFacts(
                  workspace.deckId,
                  result.entries,
                  result.facts,
                  current.current.deckFactsIndex.current,
                );
                const success = "Generated deck.";
                const message = await current.current.applyGeneratedDeck(result.entries);
                if (!message.startsWith(success)) throw new Error(message);
                if (result.takes[0]?.open.length) current.current.showEditorNotice(result.takes[0].open.join(" "));
              }}
            />
          )}
        </div>
        <div className="build-bar-group build-bar-tail">
          <BuildSaveButton workspace={workspace} />
          {collectionToggle}
          {tutorial.button}
          <button
            type="button"
            className="deck-keys-trigger"
            aria-label="Keyboard shortcuts"
            title="Keyboard shortcuts"
            aria-haspopup="dialog"
            onClick={() => setKeysOpen(true)}
          >
            ?
          </button>
        </div>
      </div>
      {tutorial.reminder}
      <BuildTabs deckName={displayedDocument?.version.title} setBarTarget={setBarTarget} />
      {(workspace.catalogFactsFailed || workspace.draftFactsFailed) && (
        <p className="deck-content-note build-facts-unavailable" role="status">
          Card details are unavailable. Cards keep their names; type groups and images may be missing.
        </p>
      )}
      <div id={CARDS_SECTION_ID} className="build-workspace" role="region" aria-label="Cards" tabIndex={-1}>
        {cards && <div className="build-slot--cards">{cards}</div>}
        {selecting && canvas.edits && (
          <DeckSelectBar
            selectedCount={selected.size}
            action={action}
            target={target}
            onActionChange={setAction}
            onTargetChange={setTarget}
            applyDisabled={!canApplySelection}
            onApply={() => void apply()}
            onClear={() => setSelected(new Set())}
          />
        )}
        {showCanvas && (
          <div className="build-slot--canvas">
            <h2 className="deck-visually-hidden">Deck cards</h2>
            <p role="status" className={focusNotice ? undefined : "deck-visually-hidden"}>
              {focusNotice}
            </p>
            {statFocus && (
              <div className="build-focus-bar" role="region" aria-label="Chart focus">
                <span>
                  Focus: {focusName} ({focusCount})
                </span>
                <button type="button" className="secondary-button" onClick={() => setStatFocus(undefined)}>
                  Clear
                </button>
                <small>Esc to clear</small>
              </div>
            )}
            <DeckCanvas {...canvasProps} />
          </div>
        )}
        {workspace.savedDocument && (
          <BuildProposals
            key={workspace.deckId}
            deckId={workspace.deckId}
            versionId={workspace.savedDocument.version.versionId}
            entries={workspace.savedDocument.version.entries}
            canApply={canApply}
            appendConstructionRevision={workspace.appendConstructionRevision}
            reloadDeck={() => workspace.loadDeck(workspace.deckId)}
          />
        )}
        {keysOpen && <BuildKeyHelp onClose={() => setKeysOpen(false)} />}
      </div>
      <BuildStatsSection
        workspace={workspace}
        control={control}
        checks={
          // Dev-server only (#1103): the installed app has no UI path to Checks, precon tuning or table fit.
          import.meta.env.DEV &&
          savedDocument && (
            <BuildChecks
              key={`${savedDocument.deckId}:${savedDocument.version.versionId}`}
              deckId={savedDocument.deckId}
              versionId={savedDocument.version.versionId}
              entries={savedDocument.version.entries}
              policy={savedDocument.version.preferences.socialPolicy}
              legacy={
                savedDocument.version.preferences.legacySocialPreferences?.state === "known"
                  ? savedDocument.version.preferences.legacySocialPreferences.value
                  : undefined
              }
              onSavePolicy={workspace.saveSocialPolicy}
            />
          )
        }
      />
      <BuildTokensSection
        entries={entries}
        tokens={displayedDocument?.version.tokens}
        onSaveToken={workspace.editsAllowed ? workspace.saveTokenPrinting : undefined}
      />
      {tutorial.overlay}
    </div>
  );
}

function BuildViewPicker({ workspace }: { workspace: DeckWorkspace }) {
  return (
    <label>
      View
      <select
        value={workspace.buildView}
        onChange={(event) => {
          workspace.setBuildView(event.currentTarget.value as DeckWorkspace["buildView"]);
        }}
      >
        <option value="list">List</option>
        <option value="columns">Columns</option>
        <option value="stacks">Stacks</option>
      </select>
    </label>
  );
}
