import type { SearchChip, SearchSpan } from "@mtg-tool/shared";
import { Icon } from "./icons.js";
import "./search-chips.css";

/**
 * What the Scryfall-style search box understood. Applied chips narrow the
 * results; unsupported chips are loud on purpose — their terms are NOT applied,
 * and the banner says so, so results are never silently broader than asked.
 */
export function SearchChipWarning({ chips }: { chips: SearchChip[] }) {
  const unsupported = chips.filter((chip) => chip.status === "unsupported");
  if (unsupported.length === 0) return null;
  return (
    <p className="search-chip-warning" role="status">
      {unsupported.length === 1 ? "1 term is" : `${unsupported.length} terms are`} not applied, so these results are
      broader than you asked for.{" "}
      {unsupported.map((chip) => (
        <span key={chip.id} className="search-chip-reason">
          <strong>{chip.source}</strong>: {chip.reason}.{" "}
        </span>
      ))}
    </p>
  );
}

export function SearchChips({
  chips,
  onRemove,
  idPrefix,
  showWarning = true,
}: {
  chips: SearchChip[];
  onRemove: (span: SearchSpan) => void;
  idPrefix: string;
  showWarning?: boolean;
}) {
  if (chips.length === 0) return null;
  return (
    <section className="search-chips" aria-label="Search terms understood">
      <ul className="search-chip-list">
        {chips.map((chip) => (
          <li
            key={chip.id}
            className={`search-chip search-chip--${chip.status}`}
            id={`${idPrefix}-search-chip-${chip.id}`}
          >
            {chip.status === "unsupported" ? (
              <>
                <span className="search-chip-source">{chip.source}</span>
                <span className="search-chip-note">Not supported yet</span>
              </>
            ) : (
              <span className="search-chip-source">{chip.label}</span>
            )}
            <button
              type="button"
              aria-label={`Remove ${chip.source} from the search`}
              onClick={() => onRemove(chip.span)}
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
          </li>
        ))}
      </ul>
      {showWarning && <SearchChipWarning chips={chips} />}
    </section>
  );
}
