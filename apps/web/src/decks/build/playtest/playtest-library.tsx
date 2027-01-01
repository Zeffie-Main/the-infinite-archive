import type { DeckEntry as BuildEntry } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { ContextMenu } from "../../../shared/context-menu.js";
import { SheetActions, SheetDialog } from "../../../shared/sheet.js";
import type { StackImageSource } from "../../card-stack.js";
import type { DeckEntryFacts } from "../../deck-facts.js";
import { curveCap, deckStatTypes } from "../../deck-stats.js";
import type { PlayCard } from "./playtest-state.js";

export type CountAction = "draw" | "look" | "lookBottom" | "graveyard" | "exile";
export type LibraryCardMove = "hand" | "play" | "graveyard" | "exile" | "top" | "bottom";
export type LibraryViewMode =
  | { kind: "search" }
  | { kind: "top"; count: number; ids: string[] }
  | { kind: "bottom"; count: number; ids: string[] };

const countTitles: Record<CountAction, string> = {
  draw: "Draw cards",
  look: "Look at the top cards",
  lookBottom: "Look at the bottom cards",
  graveyard: "Put top cards into graveyard",
  exile: "Put top cards into exile",
};
const confirmLabels: Record<CountAction, string> = {
  draw: "Draw",
  look: "Look",
  lookBottom: "Look",
  graveyard: "Put into graveyard",
  exile: "Put into exile",
};

/** One whole-number field from 1 to the library size, for drawing, looking or moving top cards. */
export function PlaytestCountDialog({
  action,
  max,
  onConfirm,
  onClose,
}: {
  action: CountAction;
  max: number;
  onConfirm: (count: number) => void;
  onClose: () => void;
}) {
  const [value, setValue] = useState("1");
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, []);
  const count = Number(value);
  const valid = value.trim() !== "" && Number.isInteger(count) && count >= 1 && count <= max;
  return (
    <SheetDialog title={countTitles[action]} onClose={onClose}>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (valid) onConfirm(count);
        }}
      >
        <label className="sheet-field">
          <span>How many cards?</span>
          <input
            ref={input}
            type="number"
            min={1}
            max={max}
            step={1}
            value={value}
            onChange={(event) => setValue(event.currentTarget.value)}
            onFocus={(event) => event.currentTarget.select()}
          />
        </label>
        <SheetActions>
          <button type="button" className="secondary-button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary-button" disabled={!valid}>
            {confirmLabels[action]}
          </button>
        </SheetActions>
      </form>
    </SheetDialog>
  );
}

// The front face's card types before the subtype separator, never the back face.
function frontTypeWords(fact: DeckEntryFacts | undefined) {
  const typeLine = fact?.type.state === "known" && typeof fact.type.value === "string" ? fact.type.value : undefined;
  if (!typeLine) return undefined;
  const [front = ""] = typeLine.split(" // ");
  const [types = ""] = front.split(" — ");
  const words = types.trim().split(/\s+/).filter(Boolean);
  return words.length ? words : undefined;
}

function knownManaValue(fact: DeckEntryFacts | undefined) {
  return fact?.manaValue.state === "known" && typeof fact.manaValue.value === "number"
    ? fact.manaValue.value
    : undefined;
}

/** The library search view (all cards), top-cards view or bottom-cards view, with a card menu over the open dialog. */
export function PlaytestLibraryView({
  mode,
  library,
  imageSource,
  factsByEntry,
  onMove,
  onClose,
  onCloseShuffle,
}: {
  mode: LibraryViewMode;
  library: PlayCard[];
  imageSource: StackImageSource;
  factsByEntry?: ReadonlyMap<string, DeckEntryFacts>;
  onMove: (cardId: string, move: LibraryCardMove) => void;
  onClose: () => void;
  onCloseShuffle: () => void;
}) {
  const [ids, setIds] = useState<string[]>(() =>
    mode.kind === "search" ? library.map((card) => card.id) : [...mode.ids],
  );
  const nameInput = useRef<HTMLInputElement>(null);
  const [filter, setFilter] = useState("");
  const [typeFilter, setTypeFilter] = useState("");
  const [manaFilter, setManaFilter] = useState("");
  const [failedImages, setFailedImages] = useState<ReadonlySet<string>>(() => new Set());
  const [menu, setMenu] = useState<{ card: PlayCard; x: number; y: number }>();
  const cards = ids
    .map((id) => library.find((card) => card.id === id))
    .filter((card): card is PlayCard => Boolean(card));
  const needle = filter.trim().toLowerCase();
  const filtered = needle !== "" || typeFilter !== "" || manaFilter !== "";
  const visible = filtered
    ? cards.filter((card) => {
        if (needle && !card.name.toLowerCase().includes(needle)) return false;
        const fact = factsByEntry?.get(card.key);
        if (typeFilter && !frontTypeWords(fact)?.includes(typeFilter)) return false;
        if (manaFilter) {
          const manaValue = knownManaValue(fact);
          if (manaValue === undefined) return false;
          if (manaFilter === `${curveCap}+`) {
            if (manaValue < curveCap) return false;
          } else if (manaValue !== Number(manaFilter)) return false;
        }
        return true;
      })
    : cards;
  const empty = library.length === 0;
  const noCards = !empty && cards.length === 0;
  const noMatch = !empty && cards.length > 0 && visible.length === 0;

  function move(cardId: string, kind: LibraryCardMove) {
    if (mode.kind === "bottom") {
      setIds((current) =>
        kind === "bottom" ? [...current.filter((id) => id !== cardId), cardId] : current.filter((id) => id !== cardId),
      );
    } else if (kind === "top") setIds((current) => [cardId, ...current.filter((id) => id !== cardId)]);
    else setIds((current) => current.filter((id) => id !== cardId));
    onMove(cardId, kind);
  }

  function clearFilters() {
    setFilter("");
    setTypeFilter("");
    setManaFilter("");
    nameInput.current?.focus();
  }

  return (
    <SheetDialog
      title={
        mode.kind === "search"
          ? `Library (${library.length})`
          : mode.kind === "top"
            ? `Top ${mode.count} cards`
            : mode.count === 1
              ? "Bottom card"
              : `Bottom ${mode.count} cards`
      }
      className="playtest-library"
      onClose={onClose}
    >
      {!empty && (
        <div className="playtest-library-filters">
          <label className="sheet-field">
            <span>Filter by name</span>
            <input
              ref={nameInput}
              type="text"
              value={filter}
              onChange={(event) => setFilter(event.currentTarget.value)}
            />
          </label>
          <label className="sheet-field">
            <span>Card type</span>
            <select value={typeFilter} onChange={(event) => setTypeFilter(event.currentTarget.value)}>
              <option value="">Any card type</option>
              {deckStatTypes.map((type) => (
                <option key={type} value={type}>
                  {type}
                </option>
              ))}
            </select>
          </label>
          <label className="sheet-field">
            <span>Mana value</span>
            <select value={manaFilter} onChange={(event) => setManaFilter(event.currentTarget.value)}>
              <option value="">Any mana value</option>
              {Array.from({ length: curveCap }, (_, value) => (
                <option key={value} value={String(value)}>
                  {value}
                </option>
              ))}
              <option value={`${curveCap}+`}>{curveCap}+</option>
            </select>
          </label>
          <button type="button" className="secondary-button" disabled={!filtered} onClick={clearFilters}>
            Clear filters
          </button>
        </div>
      )}
      {!empty && cards.length > 0 && (
        <p className="playtest-library-count">
          Showing {visible.length} of {cards.length} {cards.length === 1 ? "card" : "cards"}
        </p>
      )}
      {empty ? (
        <p role="status">The library is empty.</p>
      ) : noCards ? (
        <p role="status">No cards remain in this view.</p>
      ) : noMatch ? (
        <p role="status">No card matches.</p>
      ) : (
        <div className="playtest-library-grid">
          {visible.map((card) => {
            const image = imageSource(card.card as BuildEntry, "normal");
            return (
              <button
                key={card.id}
                type="button"
                className="playtest-library-card"
                data-playtest-library-card={card.id}
                aria-label={card.name}
                onClick={(event) => {
                  const box = event.currentTarget.getBoundingClientRect();
                  setMenu({ card, x: box.left + box.width / 2, y: box.top + box.height / 2 });
                }}
                onContextMenu={(event) => {
                  event.preventDefault();
                  const box = event.currentTarget.getBoundingClientRect();
                  setMenu({
                    card,
                    x: event.clientX || box.left + box.width / 2,
                    y: event.clientY || box.top + box.height / 2,
                  });
                }}
              >
                {image && !failedImages.has(image) ? (
                  <img
                    src={image}
                    alt=""
                    draggable={false}
                    onError={() => setFailedImages((current) => new Set(current).add(image))}
                  />
                ) : (
                  <span>{card.name}</span>
                )}
              </button>
            );
          })}
        </div>
      )}
      <SheetActions>
        <button type="button" className="secondary-button" onClick={onClose}>
          Close
        </button>
        {mode.kind === "search" && (
          <button type="button" className="primary-button" onClick={onCloseShuffle}>
            Close and shuffle
          </button>
        )}
      </SheetActions>
      {menu && (
        <ContextMenu
          label={`${menu.card.name} actions`}
          x={menu.x}
          y={menu.y}
          onClose={() => setMenu(undefined)}
          actions={[
            { label: "Move to hand", onSelect: () => move(menu.card.id, "hand") },
            { label: "Play", onSelect: () => move(menu.card.id, "play") },
            { label: "Move to graveyard", onSelect: () => move(menu.card.id, "graveyard") },
            { label: "Move to exile", onSelect: () => move(menu.card.id, "exile") },
            { label: "Move to library top", onSelect: () => move(menu.card.id, "top") },
            { label: "Move to library bottom", onSelect: () => move(menu.card.id, "bottom") },
          ]}
        />
      )}
    </SheetDialog>
  );
}
