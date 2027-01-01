import type { DeckEntry } from "@mtg-tool/shared";
import { type PointerEvent, useEffect, useEffectEvent, useRef, useState } from "react";
import { ManaCost } from "../../../mana-symbols.js";
import type { StackImageSource } from "../../card-stack.js";
import type { PlayCard, TokenColor, TokenFace, Zone } from "./playtest-state.js";

export type DropPoint = { x: number; y: number; width: number };
export type CardDrag = {
  offset: { x: number; y: number };
  point: DropPoint;
  client: { x: number; y: number };
};

// Wizards of the Coast card back, via Scryfall (https://backs.scryfall.io/large/2/2/222b7a3b-2321-4d4c-af19-19338b134971.jpg), private personal use.
const CARD_BACK = "/assets/playtest/card-back.jpg";

/** The official Magic card back, for the library and for face-down cards. */
export function PlaytestCardBack({ className = "" }: { className?: string }) {
  return <img className={`playtest-card-back ${className}`.trim()} src={CARD_BACK} alt="" draggable={false} />;
}

const tokenColorClass: Partial<Record<TokenColor, string>> = {
  white: "color-filter-option--W",
  blue: "color-filter-option--U",
  black: "color-filter-option--B",
  red: "color-filter-option--R",
  green: "color-filter-option--G",
};

/** A token's own face when it has no picture: name, type line, power/toughness, and a frame colour. */
export function PlaytestTokenFace({
  name,
  face,
  className = "",
}: {
  name: string;
  face: TokenFace;
  className?: string;
}) {
  const color = face.color ?? "colorless";
  const manaClass = tokenColorClass[color];
  const stats = face.power && face.toughness ? `${face.power}/${face.toughness}` : undefined;
  return (
    <span
      className={`playtest-token-face playtest-token-face--${color}${manaClass ? ` ${manaClass}` : ""}${className ? ` ${className}` : ""}`}
    >
      <span className="playtest-token-name">{name}</span>
      {face.typeLine && <span className="playtest-token-type">{face.typeLine}</span>}
      {stats && <span className="playtest-token-stats">{stats}</span>}
    </span>
  );
}

/** The drop zone under a point: the battlefield is the whole screen, so any zone below it wins. */
export function playtestDropZone(x: number, y: number): Zone {
  const targets = document
    .elementsFromPoint(x, y)
    .map((element) => element.closest<HTMLElement>("[data-playtest-drop]")?.dataset.playtestDrop);
  // The battlefield layer lets the pointer through to the zones below it, so no zone under the pointer means the table.
  const target = targets.find((zone) => zone && zone !== "battlefield") ?? "battlefield";
  return target as Zone;
}

function previewSide(element: HTMLElement) {
  const box = element.getBoundingClientRect();
  return box.left + box.width / 2 < window.innerWidth / 2 ? "right" : "left";
}

export function PlaytestCard({
  card,
  zone,
  cost,
  selected,
  marked,
  follow,
  stackedBehind,
  stackTarget,
  stackHint,
  disabled,
  imageSource,
  onSelect,
  onToggleSelect,
  onPreview,
  onDrag,
  onDragMove,
  onMenu,
  onMove,
  onDrop,
  onTap,
  onPick,
}: {
  card: PlayCard;
  imageSource: StackImageSource;
  zone: Zone;
  /** Mana cost, drawn as pips above the card's top-left corner (hand only). */
  cost?: string;
  selected?: boolean;
  /** Part of the hand or battlefield selection (not the mulligan picker's `selected`). */
  marked?: boolean;
  /** Another selected card is being dragged: move with it by this much. */
  follow?: { x: number; y: number };
  /** Battlefield: the host this card is stacked behind, for the accessible name. */
  stackedBehind?: string;
  /** Battlefield: the card the dragged card would stack behind. */
  stackTarget?: boolean;
  /** The dragged card dims while another card is a stack target. */
  stackHint?: boolean;
  disabled: boolean;
  onSelect?: () => void;
  /** Shift-click, Ctrl-click or Shift+Enter toggles this card in the selection. */
  onToggleSelect?: () => void;
  /** The side of the screen to show the large preview on: opposite the card, so it never covers it. */
  onPreview?: (card?: PlayCard, side?: "left" | "right") => void;
  /** A drag began or ended (the library shows the next card's back while its top card is out). */
  onDrag?: (active: boolean) => void;
  /** The live drag offset, point and pointer (a selected card drags its group along). */
  onDragMove?: (drag?: CardDrag) => void;
  /** Where to open the menu, in screen pixels. */
  onMenu: (at: { x: number; y: number }) => void;
  /** Keyboard: Enter plays a hand card. */
  onMove: (zone: Zone) => void;
  /** Pointer: the card was dropped on a zone; the point is where its centre ended up. */
  onDrop: (zone: Zone, point: DropPoint) => void;
  onTap: () => void;
  /** Stack-behind pick mode: the next click or Enter on a battlefield card picks it. */
  onPick?: () => void;
}) {
  const entry = card.card as DeckEntry;
  const [failedImage, setFailedImage] = useState<string>();
  const [offset, setOffset] = useState<{ x: number; y: number }>();
  // The top of the library is a hidden card: a click draws it, a drag pulls it out face-up.
  const secret = zone === "library";
  const hidden = card.faceDown || (secret && !offset);
  // The same large image the hover preview uses: a small thumbnail upscaled to a field card is blurry.
  const image = hidden ? undefined : card.token ? card.token.image : imageSource(entry, "normal");
  const name = secret ? "Draw a card" : card.faceDown ? "Face-down card" : card.name;
  const gesture = useRef<{
    x: number;
    y: number;
    grabX: number;
    grabY: number;
    width: number;
    moved: boolean;
  } | null>(null);
  const suppressClick = useRef(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);

  function start(event: PointerEvent<HTMLButtonElement>) {
    if (disabled || onSelect || event.button !== 0 || !event.isPrimary) return;
    const trigger = event.currentTarget;
    // A fan card is tilted and drags upright, so measure from its untilted slot.
    const rect = (zone === "hand" ? trigger.parentElement! : trigger).getBoundingClientRect();
    gesture.current = {
      x: event.clientX,
      y: event.clientY,
      grabX: event.clientX - (rect.left + rect.width / 2),
      grabY: event.clientY - (rect.top + rect.height / 2),
      width: rect.width,
      moved: false,
    };
    trigger.setPointerCapture(event.pointerId);
    clearTimeout(timer.current);
    if (secret) return;
    timer.current = setTimeout(() => {
      gesture.current = null;
      suppressClick.current = true;
      trigger.focus();
      onMenu({ x: event.clientX, y: event.clientY });
    }, 500);
  }

  function move(event: PointerEvent<HTMLButtonElement>) {
    const origin = gesture.current;
    if (!origin || !event.isPrimary) return;
    const x = event.clientX - origin.x;
    const y = event.clientY - origin.y;
    if (!origin.moved && Math.hypot(x, y) < 8) return;
    clearTimeout(timer.current);
    if (!origin.moved) {
      onPreview?.();
      onDrag?.(true);
    }
    origin.moved = true;
    setOffset({ x, y });
    onDragMove?.({
      offset: { x, y },
      point: { x: event.clientX - origin.grabX, y: event.clientY - origin.grabY, width: origin.width },
      client: { x: event.clientX, y: event.clientY },
    });
  }

  /** Ends the drag and puts the card back; returns the drag that was running. */
  function endDrag() {
    const origin = gesture.current;
    clearTimeout(timer.current);
    gesture.current = null;
    setOffset(undefined);
    if (!origin?.moved) return undefined;
    onDrag?.(false);
    onDragMove?.();
    return origin;
  }

  // Another window can take the focus mid-drag; the release then never arrives here.
  const cancelOnBlur = useEffectEvent(() => void endDrag());
  useEffect(() => {
    window.addEventListener("blur", cancelOnBlur);
    return () => window.removeEventListener("blur", cancelOnBlur);
  }, []);

  function finish(event: PointerEvent<HTMLButtonElement>, drop: boolean) {
    if (!event.isPrimary) return;
    const origin = endDrag();
    if (!origin) return;
    // A drag ends in a click on the captured card; it must not tap it.
    suppressClick.current = true;
    setTimeout(() => (suppressClick.current = false));
    if (!drop) return;
    onDrop(playtestDropZone(event.clientX, event.clientY), {
      x: event.clientX - origin.grabX,
      y: event.clientY - origin.grabY,
      width: origin.width,
    });
  }

  return (
    <button
      type="button"
      className={`playtest-card${offset ? " playtest-card--dragging" : follow ? " playtest-card--following" : ""}`}
      style={offset || follow ? { translate: `${(offset ?? follow)!.x}px ${(offset ?? follow)!.y}px` } : undefined}
      data-playtest-card={card.id}
      data-marked={marked || undefined}
      data-stack-target={stackTarget ? "true" : undefined}
      data-stack-hint={stackHint ? "true" : undefined}
      aria-label={`${name}${card.isToken ? ", token" : ""}${card.tapped ? ", tapped" : ""}${stackedBehind ? `, stacked behind ${stackedBehind}` : ""}${marked ? ", selected" : ""}`}
      aria-haspopup={disabled || onSelect ? undefined : "menu"}
      aria-pressed={selected}
      aria-disabled={disabled || undefined}
      disabled={secret && disabled}
      title={name}
      onClick={(event) => {
        if (suppressClick.current) {
          suppressClick.current = false;
          return;
        }
        if (onSelect) onSelect();
        else if (!disabled) {
          if (onPick && zone === "battlefield") onPick();
          else if ((zone === "hand" || zone === "battlefield") && (event.shiftKey || event.ctrlKey) && onToggleSelect)
            onToggleSelect();
          else if (zone === "battlefield" || secret) onTap();
        }
      }}
      onPointerEnter={(event) => onPreview?.(card, previewSide(event.currentTarget))}
      onPointerLeave={() => onPreview?.()}
      onFocus={(event) => onPreview?.(card, previewSide(event.currentTarget))}
      onBlur={() => onPreview?.()}
      onContextMenu={(event) => {
        if (disabled || onSelect) return;
        event.preventDefault();
        event.currentTarget.focus();
        onMenu({ x: event.clientX, y: event.clientY });
      }}
      onPointerDown={start}
      onPointerMove={move}
      onPointerUp={(event) => finish(event, true)}
      onPointerCancel={(event) => finish(event, false)}
      onLostPointerCapture={(event) => finish(event, false)}
      onKeyDown={(event) => {
        if (disabled || onSelect || event.ctrlKey || event.metaKey || event.altKey) return;
        const menu = event.key === "ContextMenu" || (event.shiftKey && event.key === "F10") || event.key === " ";
        if (secret) {
          if (menu) {
            event.preventDefault();
            if (event.repeat) return;
            const box = event.currentTarget.getBoundingClientRect();
            onMenu({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
          } else if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            if (!event.repeat) onTap();
          }
          return;
        }
        if (event.key === "Enter" && event.shiftKey && onToggleSelect) {
          event.preventDefault();
          if (!event.repeat) onToggleSelect();
          return;
        }
        if (menu || event.key === "Enter") {
          event.preventDefault();
          if (event.repeat) return;
          if (event.key === "Enter" && onPick && zone === "battlefield") onPick();
          else if (event.key === "Enter" && !menu && zone === "hand") onMove("battlefield");
          else {
            const box = event.currentTarget.getBoundingClientRect();
            onMenu({ x: box.left + box.width / 2, y: box.top + box.height / 2 });
          }
        }
      }}
    >
      {cost?.includes("{") && !offset && !hidden && (
        <span className="playtest-pips" aria-hidden="true">
          <ManaCost cost={cost} />
        </span>
      )}
      <span className="playtest-card-face" data-tapped={card.tapped}>
        {hidden ? (
          <PlaytestCardBack />
        ) : image && failedImage !== image ? (
          <img src={image} alt="" draggable={false} decoding="async" onError={() => setFailedImage(image)} />
        ) : card.token ? (
          <PlaytestTokenFace name={card.name} face={card.token} />
        ) : (
          <span>{name}</span>
        )}
        {card.isToken && !card.token && !hidden && (
          <span className="playtest-token-tag" aria-hidden="true">
            Token
          </span>
        )}
        <span className="playtest-counters">
          {Object.entries(card.counters).map(([kind, count]) => (
            <span key={kind}>
              {count} × {kind}
            </span>
          ))}
        </span>
      </span>
    </button>
  );
}
