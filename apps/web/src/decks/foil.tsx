import type { DeckEntry } from "@mtg-tool/shared";
import { FinishOverlay } from "../shared/finish-overlay.js";
import { Icon } from "../shared/icons.js";

/** Exact foil/etched only; finish "any" and unlocked entries stay unmarked (allocation is not on the deck workspace). */
export function entryIsFoil(entry: DeckEntry): boolean {
  return (
    entry.printing.state === "printing" &&
    entry.printing.finish.state === "exact" &&
    entry.printing.finish.value !== "nonfoil"
  );
}

export function FoilSheen({ entry }: { entry: DeckEntry }) {
  if (!entryIsFoil(entry) || entry.printing.state !== "printing" || entry.printing.finish.state !== "exact")
    return null;
  return <FinishOverlay finish={entry.printing.finish.value} />;
}

export function FoilMarker({ entry }: { entry: DeckEntry }) {
  return entryIsFoil(entry) ? (
    <span className="deck-foil-marker" role="img" aria-label="Foil">
      <Icon name="foil" className="ui-icon--label" />
    </span>
  ) : null;
}
