import type { DeckEntry } from "@mtg-tool/shared";
import { type ReactNode, useEffect, useRef, useState } from "react";
import "./card-stack.css";
import { Icon } from "../shared/icons.js";
import type { Variant } from "../shared/types.js";
import { CardFlipButton, cardFlipSurfaceClass } from "./card-face-flip.js";
import { FoilSheen } from "./foil.js";
import { preferredDeckBackSource } from "./image-preload.js";

export type StackImageSource = (entry: DeckEntry, size?: "normal" | "small") => string | undefined;

/** Leaving the column keeps the open card briefly so a pointer grazing the edge does not make the column jump. */
const CLOSE_DELAY_MS = 150;

/** The stack card held revealed while a card-anchored menu or overlay from it is open (#1244, #1315). */
export function cardStackPin({
  menu,
  printing,
  expanded,
}: {
  menu?: string;
  printing?: string;
  expanded?: string;
}): string | undefined {
  return menu ?? printing ?? expanded;
}

export function CardStack({
  entries,
  imageSource,
  onOpenCard,
  actionsForEntry,
  selectBox,
  dimmed,
  openInPlace,
  pinnedEntryId,
  variantForEntry,
  onQuantity,
}: {
  entries: readonly DeckEntry[];
  imageSource: StackImageSource;
  onOpenCard: (entry: DeckEntry) => void;
  actionsForEntry: (entry: DeckEntry) => ((trigger: HTMLElement) => void) | undefined;
  /** Editable Stacks: add or remove one copy through the view's existing quantity/remove path. */
  onQuantity?: (entry: DeckEntry, delta: 1 | -1) => void;
  selectBox?: (entry: DeckEntry) => ReactNode;
  dimmed?: (entry: DeckEntry) => boolean;
  /** Build stacks: the hovered or focused strip opens in place to its full face instead of floating over its neighbours. */
  openInPlace?: boolean;
  /** Build stacks: the card held open while its menu, printing picker, or expanded view is open (#1244, #1315). */
  pinnedEntryId?: string;
  /** The exact printing payload already loaded for the preview, so a stack card can flip without a request. */
  variantForEntry?: (entry: DeckEntry) => Variant | undefined;
}) {
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
  /** entryId -> the printing and flip state; a new printing drops the flip by itself. */
  type StackFlip = { printingId: string; flipped: boolean; turns: number };
  const [flips, setFlips] = useState<ReadonlyMap<string, StackFlip>>(() => new Map());
  const toggleFlip = (entry: DeckEntry, variant: Variant) =>
    setFlips((current) => {
      const next = new Map(current);
      const shown = next.get(entry.entryId);
      const samePrinting = shown?.printingId === variant.printingId;
      next.set(entry.entryId, {
        printingId: variant.printingId,
        flipped: !(samePrinting && shown?.flipped),
        turns: (samePrinting ? (shown?.turns ?? 0) : 0) + 1,
      });
      return next;
    });
  const [openId, setOpenId] = useState<string | null>(null);
  const openIdRef = useRef<string | null>(null);
  const hoveredIdRef = useRef<string | null>(null);
  const focusedIdRef = useRef<string | null>(null);
  const closeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(
    () => () => {
      clearTimeout(closeTimer.current);
    },
    [],
  );
  const open = (id: string) => {
    clearTimeout(closeTimer.current);
    if (openIdRef.current === id) return;
    openIdRef.current = id;
    setOpenId(id);
  };
  const close = (id?: string) => {
    if (id !== undefined && openIdRef.current !== id) return;
    clearTimeout(closeTimer.current);
    openIdRef.current = null;
    setOpenId(null);
  };
  // Hover and focus still govern after the menu closes, but only once the pin is gone (#1244).
  useEffect(() => {
    if (pinnedEntryId) {
      open(pinnedEntryId);
      return;
    }
    const next = hoveredIdRef.current ?? focusedIdRef.current;
    if (next) open(next);
    else close();
  }, [pinnedEntryId]);
  return (
    <ul
      className="card-stack"
      data-open-in-place={openInPlace || undefined}
      onPointerLeave={
        openInPlace
          ? () => {
              hoveredIdRef.current = null;
              if (pinnedEntryId) return;
              clearTimeout(closeTimer.current);
              closeTimer.current = setTimeout(() => close(), CLOSE_DELAY_MS);
            }
          : undefined
      }
    >
      {entries.map((entry, index) => {
        const normal = imageSource(entry, "normal");
        const candidate = normal && failedImages.has(normal) ? imageSource(entry, "small") : normal;
        const frontSource = candidate && !failedImages.has(candidate) ? candidate : undefined;
        const variant = variantForEntry?.(entry);
        const flippedForEntry = flips.get(entry.entryId);
        const stackFlip = variant && flippedForEntry?.printingId === variant.printingId ? flippedForEntry : undefined;
        const flipped = stackFlip?.flipped ?? false;
        const turns = stackFlip?.turns ?? 0;
        const backSource = preferredDeckBackSource(variant);
        const source = flipped && backSource && !failedImages.has(backSource) ? backSource : frontSource;
        const openMenu = actionsForEntry(entry);
        return (
          <li
            key={entry.entryId}
            className="card-stack-item deck-entry-row"
            data-entry-id={entry.entryId}
            tabIndex={-1}
            data-dimmed={dimmed?.(entry) || undefined}
            data-open={(openInPlace && openId === entry.entryId) || undefined}
            // Build stacks: a fixed z-index per card keeps the slide under the card in front (#1304).
            style={openInPlace ? { zIndex: index + 1 } : undefined}
            // Touch keeps the tap behaviour: only a mouse or pen hover opens a strip.
            onPointerEnter={
              openInPlace
                ? (event) => {
                    if (event.pointerType === "touch") return;
                    // The add/remove boxes are their own targets: pointing at them neither opens nor closes the card.
                    if (event.target instanceof Element && event.target.closest(".card-stack-quantity-controls"))
                      return;
                    hoveredIdRef.current = entry.entryId;
                    if (!pinnedEntryId) open(entry.entryId);
                  }
                : undefined
            }
            onFocus={(event) => {
              if (event.target === event.currentTarget) {
                event.currentTarget.querySelector("button")?.focus({ preventScroll: true });
              }
            }}
            onContextMenu={
              openMenu &&
              ((event) => {
                event.preventDefault();
                openMenu(event.currentTarget);
              })
            }
          >
            {selectBox?.(entry)}
            <button
              type="button"
              className="card-stack-card"
              aria-label={`View ${entry.name} card details, quantity ${entry.quantity}`}
              aria-haspopup={openMenu ? "menu" : undefined}
              onClick={() => onOpenCard(entry)}
              onFocus={
                openInPlace
                  ? (event) => {
                      if (!event.currentTarget.matches(":focus-visible")) return;
                      focusedIdRef.current = entry.entryId;
                      if (!pinnedEntryId) open(entry.entryId);
                    }
                  : undefined
              }
              onBlur={
                openInPlace
                  ? () => {
                      focusedIdRef.current = null;
                      if (!pinnedEntryId) close(entry.entryId);
                    }
                  : undefined
              }
              onKeyDown={
                openMenu &&
                ((event) => {
                  if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                  event.preventDefault();
                  openMenu(event.currentTarget);
                })
              }
            >
              {source ? (
                <img
                  className={`card-stack-face ${cardFlipSurfaceClass(flipped, turns)}`}
                  src={source}
                  alt=""
                  loading={flipped && source === backSource ? "eager" : "lazy"}
                  fetchPriority={flipped && source === backSource ? "high" : undefined}
                  draggable={false}
                  onError={() => setFailedImages((failed) => new Set(failed).add(source))}
                />
              ) : (
                <span className="card-stack-face card-stack-placeholder">{entry.name}</span>
              )}
              <FoilSheen entry={entry} />
              {entry.quantity > 1 && (
                <span className="card-stack-quantity" aria-hidden="true">
                  {entry.quantity}
                </span>
              )}
            </button>
            {onQuantity && entry.board !== "commander" && (
              <span
                className="card-stack-quantity-controls"
                onPointerOver={(event) => event.stopPropagation()}
                onContextMenu={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                }}
              >
                <button
                  type="button"
                  className="card-flip-button"
                  draggable={false}
                  aria-label={`Add one ${entry.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onQuantity(entry, 1);
                  }}
                >
                  <span className="card-flip-glyph" aria-hidden="true">
                    <Icon name="plus" className="ui-icon--label" />
                  </span>
                </button>
                <button
                  type="button"
                  className="card-flip-button"
                  draggable={false}
                  aria-label={`Remove one ${entry.name}`}
                  onClick={(event) => {
                    event.stopPropagation();
                    onQuantity(entry, -1);
                  }}
                >
                  <span className="card-flip-glyph" aria-hidden="true">
                    <Icon name="minus" className="ui-icon--label" />
                  </span>
                </button>
              </span>
            )}
            {variant && backSource && frontSource && (
              <CardFlipButton
                className="card-flip-button--stack"
                flipped={flipped}
                onFlip={() => toggleFlip(entry, variant)}
              />
            )}
          </li>
        );
      })}
    </ul>
  );
}
