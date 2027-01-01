import type { DeckEntry } from "@mtg-tool/shared";
import { type CSSProperties, type MouseEvent, type ReactNode, useRef } from "react";
import { localImageSource } from "../../image-source.js";
import type { Variant } from "../../shared/types.js";
import { CardStack, type StackImageSource } from "../card-stack.js";
import { deckBoardLabels } from "../deck-construction-search.js";
import type { DeckEntryFacts } from "../deck-facts.js";
import {
  compareDeckEntries,
  compareDeckGroups,
  type DeckGroup,
  type DeckGroupMode,
  type DeckOrganizationKey,
  deckGroupFor,
} from "../deck-organization.js";
import { useBuildGroupsFit } from "./build-groups-fit.js";
import "./build.css";

const allBoards = ["commander", "mainboard", "sideboard", "companion", "maybeboard"] as const;
const STACK_COLUMN_CARDS = 12;

type CanvasView = "stacks";

type CanvasEdits = {
  onActions: (entry: DeckEntry, trigger: HTMLElement, point?: { x: number; y: number }) => void;
  onQuantity?: (entry: DeckEntry, delta: 1 | -1) => void;
  commanderSlot?: ReactNode;
};

export function DeckCanvas({
  entries,
  facts,
  factsUnavailable = false,
  view,
  group,
  sort,
  direction,
  edits,
  onOpenCard,
  onReadonlyStackActions,
  onQuantity,
  imageSource,
  showEmptyBoards = false,
  flowBoards = false,
  flowLabel = "Mainboard",
  boards = allBoards,
  selection,
  dimmed,
  pinnedEntryId,
  previewVariants,
}: {
  entries: readonly DeckEntry[];
  facts: ReadonlyMap<string, DeckEntryFacts>;
  /** A failed facts read keeps missing-fact cards in one named group instead of "Unknown". */
  factsUnavailable?: boolean;
  view: CanvasView;
  group: DeckGroupMode;
  sort: DeckOrganizationKey;
  direction: "asc" | "desc";
  edits?: CanvasEdits;
  onOpenCard: (entry: DeckEntry, orderedEntries: readonly DeckEntry[]) => void;
  onReadonlyStackActions?: CanvasEdits["onActions"];
  /** Saved-deck Stacks: the open deck's quantity/remove path, shown only while edits are allowed. */
  onQuantity?: CanvasEdits["onQuantity"];
  imageSource: StackImageSource;
  onImageError: (entry: DeckEntry) => void;
  showEmptyBoards?: boolean;
  /** Build stacks: no per-board sections; Sideboard and Maybeboard follow the main groups as titled groups. */
  flowBoards?: boolean;
  flowLabel?: string;
  boards?: readonly DeckEntry["board"][];
  selection?: { selected: ReadonlySet<string>; onToggle: (entryId: string) => void };
  /** Chart focus: true dims the card without hiding it or changing its order. */
  dimmed?: (entry: DeckEntry) => boolean;
  /** Build stacks: the card held open while its menu, printing picker, or expanded view is open (#1244, #1315). */
  pinnedEntryId?: string;
  /** The preview payloads already loaded for this view; a stack card reads its exact printing's faces from here. */
  previewVariants?: ReadonlyMap<string, Variant>;
}) {
  const stackPoint = useRef<{ x: number; y: number } | undefined>(undefined);
  const groupsRef = useBuildGroupsFit(flowBoards);
  const sorted = [...entries].sort((left, right) => compareDeckEntries(left, right, sort, direction, facts));
  const selectBox = (entry: DeckEntry) =>
    selection && (
      <input
        type="checkbox"
        className="build-select-box"
        aria-label={`Select ${entry.name}`}
        checked={selection.selected.has(entry.entryId)}
        onChange={() => selection.onToggle(entry.entryId)}
      />
    );
  const actions = (entry: DeckEntry) =>
    edits && (
      <button
        type="button"
        className="build-card-actions"
        aria-label={`Card actions for ${entry.name}`}
        aria-haspopup="menu"
        onClick={(event) => edits.onActions(entry, event.currentTarget)}
      >
        Card actions
      </button>
    );
  const row = (entry: DeckEntry) => ({
    tabIndex: -1,
    "data-entry-id": entry.entryId,
    "data-selected": selection?.selected.has(entry.entryId) || undefined,
    "data-dimmed": dimmed?.(entry) || undefined,
    onContextMenu: edits
      ? (event: MouseEvent<HTMLElement>) => {
          event.preventDefault();
          edits.onActions(entry, event.currentTarget, { x: event.clientX, y: event.clientY });
        }
      : undefined,
  });
  const groupsOf = (boardEntries: DeckEntry[]) => {
    const groups = new Map<string, DeckGroup>();
    for (const entry of boardEntries) {
      const base = deckGroupFor(entry, group, facts.get(entry.entryId));
      const definition =
        factsUnavailable && base.label === "Unknown" ? { ...base, label: "Card details unavailable" } : base;
      const key = "group:" + definition.label;
      const existing = groups.get(key);
      if (existing) existing.entries.push(entry);
      else groups.set(key, { ...definition, entries: [entry] });
    }
    return [...groups.values()].sort((left, right) => compareDeckGroups(left, right, group, direction));
  };
  const flowing = flowBoards && view === "stacks";
  const on = (...names: DeckEntry["board"][]) => sorted.filter((entry) => names.includes(entry.board));
  const commanders = flowing ? on("commander") : [];
  const mainGroups = flowing ? groupsOf(on("mainboard")) : [];
  const boardGroups: (readonly [DeckEntry["board"], DeckEntry[]])[] = flowing
    ? (
        [
          ["companion", on("companion")],
          ["sideboard", on("sideboard")],
          ["maybeboard", on("maybeboard", "considering")],
        ] as const
      ).filter(([, boardEntries]) => boardEntries.length)
    : [];
  const boardSections: { board: DeckEntry["board"]; boardEntries: DeckEntry[]; orderedGroups: DeckGroup[] }[] = flowing
    ? []
    : boards.map((board) => {
        const boardEntries = sorted.filter(
          (entry) => entry.board === board || (board === "maybeboard" && entry.board === "considering"),
        );
        return { board, boardEntries, orderedGroups: groupsOf(boardEntries) };
      });
  const orderedEntries = flowing
    ? [
        ...commanders,
        ...mainGroups.flatMap((stack) => stack.entries),
        ...boardGroups.flatMap(([, boardEntries]) => boardEntries),
      ]
    : boardSections.flatMap((section) => section.orderedGroups.flatMap((stack) => stack.entries));
  // In selection mode a card's own button toggles it (Space included) instead of opening details.
  const open = selection
    ? (entry: DeckEntry) => selection.onToggle(entry.entryId)
    : (entry: DeckEntry) => onOpenCard(entry, orderedEntries);
  // The flow has no board heading above its groups, so their titles are the first level below the deck name.
  const TitleTag = flowing ? "h3" : "h4";
  const stackBlock = (stack: DeckGroup, board?: DeckEntry["board"]) => {
    const columns = Math.ceil(stack.entries.length / STACK_COLUMN_CARDS);
    const cells = Array.from({ length: columns }, (_, index) => (
      <div
        key={`group:${stack.label}:${index}`}
        className={index === columns - 1 ? "build-group build-group--end" : "build-group"}
        onContextMenuCapture={(event) => {
          stackPoint.current = { x: event.clientX, y: event.clientY };
          setTimeout(() => {
            stackPoint.current = undefined;
          }, 0);
        }}
      >
        <CardStack
          entries={stack.entries.slice(index * STACK_COLUMN_CARDS, (index + 1) * STACK_COLUMN_CARDS)}
          imageSource={imageSource}
          onOpenCard={open}
          onQuantity={edits?.onQuantity ?? onQuantity}
          selectBox={selectBox}
          dimmed={dimmed}
          actionsForEntry={(entry) => {
            const openMenu =
              edits?.onActions ?? (entry.identity.state === "known" ? onReadonlyStackActions : undefined);
            return (
              openMenu &&
              ((trigger) => {
                const point = stackPoint.current;
                stackPoint.current = undefined;
                openMenu(entry, trigger, point);
              })
            );
          }}
          openInPlace={flowBoards && view === "stacks"}
          pinnedEntryId={pinnedEntryId}
          variantForEntry={(entry) => {
            const art = facts.get(entry.entryId)?.art;
            return art?.state === "known" ? previewVariants?.get(art.printingId) : undefined;
          }}
        />
      </div>
    ));
    return (
      <div
        key={`type:${stack.label}`}
        className={board === "commander" ? "build-type build-type--commander" : "build-type"}
        style={{ "--columns": columns } as CSSProperties}
        {...(board && { role: "region", "aria-label": stack.label })}
      >
        {stack.label && (
          <TitleTag>
            {stack.label}
            {board && (
              <>
                {" "}
                <span>{stack.entries.reduce((sum, entry) => sum + entry.quantity, 0)}</span>
              </>
            )}
          </TitleTag>
        )}
        <div className="build-type-columns">{cells}</div>
      </div>
    );
  };
  if (flowing) {
    return (
      <div className="build-boards build-boards--stacks" data-build-view="stacks">
        {entries.length === 0 && showEmptyBoards && <p>No cards yet. Use Add cards in the bar above to start.</p>}
        <section className="build-board deck-board deck-board--flow" aria-label={flowLabel}>
          <div className="build-groups" ref={groupsRef}>
            {commanders.length > 0
              ? stackBlock(
                  { label: deckBoardLabels.commander!, rank: 0, value: null, entries: commanders },
                  "commander",
                )
              : edits?.commanderSlot && (
                  <div
                    className="build-type build-type--commander"
                    role="region"
                    aria-label={deckBoardLabels.commander}
                  >
                    <h3>
                      {deckBoardLabels.commander} <span>0</span>
                    </h3>
                    {edits.commanderSlot}
                  </div>
                )}
            {mainGroups.map((stack) => stackBlock(stack))}
            {boardGroups.map(([board, boardEntries]) =>
              stackBlock({ label: deckBoardLabels[board]!, rank: 0, value: null, entries: boardEntries }, board),
            )}
          </div>
        </section>
      </div>
    );
  }
  return (
    <div className={`build-boards build-boards--${view}`} data-build-view={view}>
      {entries.length === 0 && showEmptyBoards && <p>No cards yet. Use Add cards in the bar above to start.</p>}
      {boardSections.map(({ board, boardEntries, orderedGroups }) => {
        const commanderSlot = board === "commander" && !boardEntries.length ? edits?.commanderSlot : undefined;
        if (!showEmptyBoards && !boardEntries.length && !commanderSlot) return null;
        const groupCount = orderedGroups.length;
        return (
          <section
            key={board}
            className={`build-board deck-board deck-board--${board}`}
            aria-label={deckBoardLabels[board]}
          >
            <h3>
              {deckBoardLabels[board]} <span>{boardEntries.reduce((sum, entry) => sum + entry.quantity, 0)}</span>
            </h3>
            {commanderSlot}
            {view === "stacks" && groupCount > 0 && (
              <div className="build-groups" ref={groupsRef}>
                {orderedGroups.map((stack) => stackBlock(stack))}
              </div>
            )}
          </section>
        );
      })}
    </div>
  );
}

export function deckCanvasImage(fact: DeckEntryFacts | undefined, compact: boolean): string | undefined {
  const art = fact?.art;
  if (art?.state !== "known") return undefined;
  return localImageSource(art.printingId, art.faceIndex, compact && art.smallImage ? "small" : "normal");
}
