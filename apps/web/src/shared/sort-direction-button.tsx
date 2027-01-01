import { Icon } from "./icons.js";

/** The pinned sort toggle: the back arrow's drawing turned up or down. */
export function SortDirectionButton({ direction, onToggle }: { direction: "asc" | "desc"; onToggle: () => void }) {
  const label = direction === "asc" ? "Sort ascending" : "Sort descending";
  return (
    <button
      type="button"
      className={`directory-direction directory-direction--${direction}`}
      aria-label={label}
      title={label}
      onClick={onToggle}
    >
      <Icon name="back" className="back-arrow-icon" />
    </button>
  );
}
