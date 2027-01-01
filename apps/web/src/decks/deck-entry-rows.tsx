import type { DeckEntry } from "@mtg-tool/shared";
import type { Dispatch, ReactNode, SetStateAction } from "react";
import { localImageSource } from "../image-source.js";
import { cardCropClass } from "../shared/card-crop.js";
import { Icon } from "../shared/icons.js";
import { MissingPicture } from "../shared/missing-picture.js";
import { CollectionPill } from "./collection-mode.js";
import type { DeckCardView } from "./deck-card-view.js";
import type { DeckEntryFacts } from "./deck-facts.js";
import { DeckManaCost } from "./deck-mana-cost.js";
import { deckEntryReference } from "./deck-navigation.js";
import { DeckSetIcon } from "./deck-set-icon.js";
import { FoilMarker, FoilSheen } from "./foil.js";
import { DeckEntryQuantity } from "./entry-quantity.js";
import { showsRegisteredMarker } from "./physical.js";
import type { DeckWorkspace } from "./use-deck-workspace.js";

/** The edits another list gives these rows in place of a deck workspace. */
export type CardListEdits = {
  /** What the list is called, as in "remove it from the wishlist". */
  listName: string;
  /** Stacks: the card held open while its menu or a dialog is open. */
  pinnedEntryId?: string;
  setContextMenu: (target: { entry: DeckEntry; x: number; y: number }) => void;
  changeEntryQuantity: (entryId: string, delta: number) => Promise<string>;
  /** Saves a typed quantity, 0 to remove; resolves with "" or why it was not saved. */
  setQuantity: (entry: DeckEntry, quantity: number) => Promise<string>;
  /** Content under the card's own line. */
  details: (entry: DeckEntry) => ReactNode;
};

export function DeckEntryRows({
  entries,
  factsByEntry,
  deckCardView,
  unavailableEntryArt,
  setUnavailableEntryArt,
  showDeckHoverPreview,
  openEntryPreview,
  workspace,
  edits,
  readOnly = false,
}: {
  entries: readonly DeckEntry[];
  factsByEntry: ReadonlyMap<string, DeckEntryFacts>;
  deckCardView: DeckCardView;
  unavailableEntryArt: Record<string, boolean>;
  setUnavailableEntryArt: Dispatch<SetStateAction<Record<string, boolean>>>;
  showDeckHoverPreview: (entry: DeckEntry, facts?: DeckEntryFacts) => void;
  openEntryPreview: (entry: DeckEntry) => void;
  workspace?: DeckWorkspace;
  edits?: CardListEdits;
  readOnly?: boolean;
}) {
  const {
    commanderLabels = new Map(),
    collectionActive = false,
    collection,
    physicalStatus,
    setContextMenu,
    editsAllowed = false,
    earlierVersion = false,
    constructionBusy = false,
    changeEntryQuantity,
    getConstructionDocument,
    removeConstructionEntry,
    selecting = false,
    selectedIds,
    toggleSelected,
  } = workspace ?? ({ editsAllowed: Boolean(edits), ...edits } as Partial<DeckWorkspace> as DeckWorkspace);
  return (
    <>
      {entries.map((entry) => {
        const entryFacts = factsByEntry.get(entry.entryId);
        const entryLabel = commanderLabels.get(entry.entryId) ?? entry.name;
        const shownEntryName = entryFacts?.displayName ?? entryLabel;
        const art = entryFacts?.art.state === "known" ? entryFacts.art : undefined;
        const typeLine =
          entryFacts?.type.state === "known" && typeof entryFacts.type.value === "string"
            ? entryFacts.type.value
            : null;
        const crop = art && deckCardView !== "columns" ? cardCropClass(typeLine, art.faceIndex) : "";
        const zoomedCrop = crop === "card-crop card-crop--saga" || crop === "card-crop card-crop--class";
        const useSmallArt = art?.smallImage && deckCardView !== "columns" && entry.board !== "commander" && !zoomedCrop;
        const alternateArt = art && useSmallArt ? localImageSource(art.printingId, art.faceIndex, "normal") : undefined;
        const setValue = entryFacts?.set.state === "known" ? entryFacts.set.value : undefined;
        const setCode = art?.setCode ?? (typeof setValue === "string" ? setValue : undefined);
        const reference = deckEntryReference(entry);
        const pick = selecting && !readOnly;
        // An earlier revision and a precon show a plain count; the open deck's newest revision is editable (#1152).
        const editable = !readOnly && !earlierVersion && Boolean(workspace ?? edits);
        const wantedBadge = edits && deckCardView === "columns" && entry.quantity > 1 && (
          <span className="card-stack-quantity" aria-hidden="true">
            {entry.quantity}
          </span>
        );
        const previewEntry = () => showDeckHoverPreview(entry, entryFacts);
        return (
          <li
            className={`deck-entry-row${entry.board === "commander" ? " deck-entry-row--commander" : ""}`}
            key={entry.entryId}
            data-entry-id={entry.entryId}
            tabIndex={-1}
            onContextMenu={
              !readOnly && editsAllowed
                ? (event) => {
                    event.preventDefault();
                    setContextMenu({ entry, x: event.clientX, y: event.clientY });
                  }
                : undefined
            }
            onKeyDown={
              !readOnly && editsAllowed
                ? (event) => {
                    if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) return;
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
                    setContextMenu({ entry, x: rect.left + inset, y: rect.top + inset });
                  }
                : undefined
            }
          >
            {pick && (
              <input
                type="checkbox"
                className="build-select-box"
                aria-label={`Select ${entry.name}`}
                checked={selectedIds?.has(entry.entryId) ?? false}
                onChange={() => toggleSelected?.(entry.entryId)}
              />
            )}
            {reference ? (
              <button
                type="button"
                className="deck-entry-thumbnail deck-entry-thumbnail-button"
                onMouseEnter={previewEntry}
                onFocus={previewEntry}
                onClick={() => (pick ? toggleSelected?.(entry.entryId) : openEntryPreview(entry))}
                aria-label={`View ${entryLabel} card details`}
              >
                {art && !unavailableEntryArt[entry.entryId] ? (
                  <img
                    className={crop || undefined}
                    src={localImageSource(art.printingId, art.faceIndex, useSmallArt ? "small" : "normal")}
                    data-deck-alternate={alternateArt}
                    alt=""
                    loading="lazy"
                    draggable={false}
                    onError={() =>
                      setUnavailableEntryArt((current) => ({
                        ...current,
                        [entry.entryId]: true,
                      }))
                    }
                  />
                ) : (
                  <span role="img" aria-label={art ? "Artwork unavailable" : "No sourced artwork"}>
                    {deckCardView !== "columns" ? (
                      <MissingPicture reason={art ? "not-downloaded" : "none"} />
                    ) : readOnly || edits ? (
                      entry.name
                    ) : null}
                  </span>
                )}
                <FoilSheen entry={entry} />
                {wantedBadge}
              </button>
            ) : (
              <div className="deck-entry-thumbnail">
                {art && !unavailableEntryArt[entry.entryId] ? (
                  <img
                    className={crop || undefined}
                    src={localImageSource(art.printingId, art.faceIndex, useSmallArt ? "small" : "normal")}
                    data-deck-alternate={alternateArt}
                    alt={`${entryLabel} artwork`}
                    loading="lazy"
                    draggable={false}
                    onError={() =>
                      setUnavailableEntryArt((current) => ({
                        ...current,
                        [entry.entryId]: true,
                      }))
                    }
                  />
                ) : (
                  <span role="img" aria-label={art ? "Artwork unavailable" : "No sourced artwork"}>
                    {deckCardView !== "columns" ? (
                      <MissingPicture reason={art ? "not-downloaded" : "none"} />
                    ) : readOnly || edits ? (
                      entry.name
                    ) : null}
                  </span>
                )}
                <FoilSheen entry={entry} />
                {wantedBadge}
              </div>
            )}
            <div className="deck-entry-summary">
              <div className="deck-entry-title">
                <DeckSetIcon setCode={setCode} rarity={art?.rarity ?? entryFacts?.rarity} />
                <span className="card-name-stack">
                  {reference ? (
                    <button
                      type="button"
                      className="deck-entry-name deck-entry-name--button"
                      onMouseEnter={previewEntry}
                      onFocus={previewEntry}
                      onClick={() => (pick ? toggleSelected?.(entry.entryId) : openEntryPreview(entry))}
                      aria-label={`View ${entryLabel} card details`}
                    >
                      {shownEntryName}
                    </button>
                  ) : (
                    <span className="deck-entry-name">{shownEntryName}</span>
                  )}
                  {entryFacts?.displayName && <small className="secondary-card-name">{entry.name}</small>}
                </span>
                {deckCardView !== "columns" && <FoilMarker entry={entry} />}
              </div>
              <DeckManaCost fact={entryFacts?.manaCost} />
            </div>
            <div className={`deck-entry-right${collectionActive ? " deck-entry-right--collection" : ""}`}>
              {collectionActive && (
                <CollectionPill
                  entry={entry}
                  row={collection.display?.rows.find((row) => row.entryId === entry.entryId)}
                  error={collection.error}
                  registered={showsRegisteredMarker(physicalStatus)}
                />
              )}
              {entry.board !== "commander" && !editable && !collectionActive && (
                <span className="deck-entry-quantity" role="img" aria-label={`Quantity ${entry.quantity}`}>
                  {entry.quantity}
                </span>
              )}
              {entry.board !== "commander" && editable && (
                <span
                  className={`deck-entry-edit-controls${collectionActive ? " deck-collection-edit-hidden" : ""}`}
                  inert={Boolean(collectionActive)}
                >
                  <button
                    type="button"
                    aria-label={`Decrease ${entry.name} quantity${entry.quantity === 1 ? ` and remove it from the ${edits?.listName ?? "deck"}` : ""}`}
                    title={entry.quantity === 1 ? "Remove last copy" : "Decrease quantity"}
                    disabled={!editsAllowed || constructionBusy}
                    onClick={() => void changeEntryQuantity(entry.entryId, -1)}
                  >
                    <Icon name="minus" className="ui-icon--button" />
                  </button>
                  <DeckEntryQuantity
                    name={entry.name}
                    quantity={entry.quantity}
                    disabled={!editsAllowed || constructionBusy}
                    onSave={(quantity) => {
                      if (edits) return edits.setQuantity(entry, quantity);
                      const current = getConstructionDocument()?.version.entries.find(
                        (item) => item.entryId === entry.entryId,
                      );
                      if (!current) return Promise.resolve("This card is no longer in the active deck.");
                      return quantity === 0
                        ? removeConstructionEntry(entry.entryId)
                        : changeEntryQuantity(entry.entryId, quantity - current.quantity);
                    }}
                  />
                  <button
                    type="button"
                    aria-label={`Increase ${entry.name} quantity`}
                    title="Increase quantity"
                    disabled={!editsAllowed || constructionBusy || entry.quantity >= 10_000}
                    onClick={() => void changeEntryQuantity(entry.entryId, 1)}
                  >
                    <Icon name="plus" className="ui-icon--button" />
                  </button>
                </span>
              )}
            </div>
            {edits?.details(entry)}
          </li>
        );
      })}
    </>
  );
}
