import type { DeckEntry } from "@mtg-tool/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { placeContextMenu } from "../shared/floating-panel-placement.js";
import { deckBoardLabels } from "./deck-construction-search.js";

const boards = ["mainboard", "sideboard", "companion", "maybeboard"] as const;
/** Build mode's short list: Automatic category sends a card back to the normal type groups (the mainboard). */
const buildMoves: readonly (readonly [DeckEntry["board"], string])[] = [
  ["mainboard", "Automatic category"],
  ["maybeboard", "Maybeboard"],
  ["sideboard", "Sideboard"],
];

/**
 * A small deck-row context menu. It only opens from a deck row or token tile, so
 * the browser menu keeps working everywhere else. The caller owns focus restoration.
 */
export type DeckContextMenuTarget = { entryId: string; name: string; board?: DeckEntry["board"] };

export function DeckContextMenu({
  entry,
  x,
  y,
  rowSelector: rowSelectorProp,
  disabledBoards,
  buildMoves: useBuildMoves,
  onChangePrinting,
  onGotIt,
  onEditNote,
  onClose,
  onQuantity,
  onMove,
  onMoveToCommander,
  onRemove,
  onReplaceCommander,
}: {
  entry: DeckContextMenuTarget;
  x: number;
  y: number;
  /** The row's focusable anchor; defaults to a card row. */
  rowSelector?: string;
  disabledBoards?: Partial<Record<DeckEntry["board"], string>>;
  /** Build mode: offer only Automatic category, Maybeboard and Sideboard. */
  buildMoves?: boolean;
  onChangePrinting?: () => void;
  onGotIt?: () => void;
  onEditNote?: () => void;
  onClose: (restoreFocus?: boolean) => void;
  onMove?: (board: DeckEntry["board"]) => void;
  /** Present only for a source-backed card outside the Commander slot that may become a Commander. */
  onMoveToCommander?: () => void;
  onQuantity?: (delta: number) => void;
  /** Removes this whole entry, including every copy and a Commander slot. */
  onRemove?: () => void;
  /** Present only when another card already holds the Commander slot. */
  onReplaceCommander?: () => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const submenu = useRef<HTMLDivElement>(null);
  const moveButton = useRef<HTMLButtonElement>(null);
  const [moveOpen, setMoveOpen] = useState(false);
  const close = useRef(onClose);
  close.current = onClose;
  const rowSelector = rowSelectorProp ?? `[data-entry-id="${entry.entryId}"]`;
  const [position, setPosition] = useState({ left: x, top: y });

  // Measure once so the menu stays inside the viewport on phone heights.
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    setPosition(placeContextMenu(element, x, y));
  }, [x, y, moveOpen]);

  useEffect(() => {
    const items = menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    items?.[0]?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      if (!menu.current?.contains(event.target as Node)) close.current(false);
    };
    const dismiss = () => close.current(false);
    const openedAt = { x: window.scrollX, y: window.scrollY };
    const row = document.querySelector<HTMLElement>(rowSelector);
    const rowPosition = row?.getBoundingClientRect();
    const onScroll = (event: Event) => {
      const documentScroll = event.target === document || event.target === document.documentElement;
      if (documentScroll && row && rowPosition) {
        // A removed row can clamp page scroll before a stale action reports the removal.
        if (!row.isConnected) return;
        // The compact bar can change page scroll while scroll anchoring keeps the row in place.
        const { left, top } = row.getBoundingClientRect();
        if (Math.abs(top - rowPosition.top) < 1 && Math.abs(left - rowPosition.left) < 1) return;
      } else if (documentScroll && window.scrollX === openedAt.x && window.scrollY === openedAt.y) return;
      dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [entry.entryId, rowSelector]);

  const closeAndFocus = () => {
    document.querySelector<HTMLElement>(rowSelector)?.focus({ preventScroll: true });
    onClose(false);
  };
  const items = () => [
    ...((moveOpen && submenu.current ? submenu.current : menu.current)?.querySelectorAll<HTMLButtonElement>(
      moveOpen ? '[role="menuitem"]' : ':scope > [role="menuitem"]',
    ) ?? []),
  ];
  useLayoutEffect(() => {
    if (moveOpen)
      submenu.current?.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus({ preventScroll: true });
  }, [moveOpen]);
  const moveFocus = (offset: number) => {
    const buttons = items();
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(current + offset + buttons.length) % buttons.length]?.focus({ preventScroll: true });
  };
  const tabbables = (root: ParentNode) =>
    [...root.querySelectorAll<HTMLElement>("button, input, select, textarea, a[href], summary, [tabindex]")].filter(
      (element) =>
        element.tabIndex >= 0 &&
        !element.matches(":disabled") &&
        !element.closest("[inert]") &&
        !menu.current?.contains(element) &&
        element.getClientRects().length > 0,
    );
  const tabOutOfRow = (direction: -1 | 1) => {
    const row = document.querySelector<HTMLElement>(rowSelector);
    const all = tabbables(document);
    const rowItems = row ? tabbables(row) : [];
    const anchor = direction === 1 ? rowItems.at(-1) : rowItems[0];
    const index = anchor ? all.indexOf(anchor) : direction === 1 ? -1 : 0;
    all[(index + direction + all.length) % all.length]?.focus({ preventScroll: true });
  };

  return (
    <div
      ref={menu}
      className="deck-context-menu"
      role="menu"
      aria-label={`${entry.name} actions`}
      style={{ left: position.left, top: position.top }}
      onContextMenu={(event) => {
        event.preventDefault();
        closeAndFocus();
      }}
      onKeyDown={(event) => {
        if (moveOpen && (event.key === "Escape" || event.key === "ArrowLeft")) {
          event.preventDefault();
          setMoveOpen(false);
          moveButton.current?.focus({ preventScroll: true });
        } else if (event.key === "ArrowRight" && event.target === moveButton.current) {
          event.preventDefault();
          setMoveOpen(true);
        } else if (event.key === "Escape") {
          event.preventDefault();
          closeAndFocus();
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          moveFocus(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveFocus(-1);
        } else if (event.key === "Home") {
          event.preventDefault();
          items()[0]?.focus({ preventScroll: true });
        } else if (event.key === "End") {
          event.preventDefault();
          items().at(-1)?.focus({ preventScroll: true });
        } else if (event.key === "Tab") {
          event.preventDefault();
          tabOutOfRow(event.shiftKey ? -1 : 1);
          onClose(false);
        }
      }}
    >
      {onQuantity && (
        <>
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => onQuantity(-1)}>
            − Quantity
          </button>
          <button type="button" role="menuitem" tabIndex={-1} onClick={() => onQuantity(1)}>
            + Quantity
          </button>
        </>
      )}
      {onChangePrinting && (
        <button type="button" role="menuitem" tabIndex={-1} onClick={onChangePrinting}>
          Change printing…
        </button>
      )}
      {onGotIt && (
        <button type="button" role="menuitem" tabIndex={-1} onClick={onGotIt}>
          Got it
        </button>
      )}
      {onEditNote && (
        <button type="button" role="menuitem" tabIndex={-1} onClick={onEditNote}>
          Edit note…
        </button>
      )}
      {onMoveToCommander && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={disabledBoards?.commander ? "true" : undefined}
          title={disabledBoards?.commander}
          onClick={disabledBoards?.commander ? undefined : onMoveToCommander}
        >
          Move to commander{disabledBoards?.commander ? ` (${disabledBoards.commander})` : ""}
        </button>
      )}
      {onReplaceCommander && (
        <button
          type="button"
          role="menuitem"
          tabIndex={-1}
          aria-disabled={disabledBoards?.commander ? "true" : undefined}
          title={disabledBoards?.commander}
          onClick={disabledBoards?.commander ? undefined : onReplaceCommander}
        >
          Replace as Commander{disabledBoards?.commander ? ` (${disabledBoards.commander})` : ""}
        </button>
      )}
      {onMove && (
        <>
          <button
            ref={moveButton}
            type="button"
            role="menuitem"
            tabIndex={-1}
            aria-haspopup="menu"
            aria-expanded={moveOpen}
            onClick={() => setMoveOpen(!moveOpen)}
          >
            Move to…
          </button>
          {moveOpen && (
            <div ref={submenu} role="menu" aria-label="Move to" className="deck-context-submenu">
              {(useBuildMoves ? buildMoves : boards.map((board) => [board, deckBoardLabels[board]] as const))
                .filter(([board]) => board !== (entry.board === "considering" ? "maybeboard" : entry.board))
                .map(([board, label]) => {
                  const reason = disabledBoards?.[board];
                  return (
                    <button
                      key={board}
                      type="button"
                      role="menuitem"
                      tabIndex={-1}
                      aria-disabled={reason ? "true" : undefined}
                      title={reason}
                      onClick={reason ? undefined : () => onMove(board)}
                    >
                      {label}
                      {reason ? ` (${reason})` : ""}
                    </button>
                  );
                })}
            </div>
          )}
        </>
      )}
      {onRemove && (
        <>
          <div className="deck-context-menu-separator" role="separator" />
          <button type="button" role="menuitem" tabIndex={-1} className="deck-context-menu-remove" onClick={onRemove}>
            Remove card
          </button>
        </>
      )}
    </div>
  );
}
