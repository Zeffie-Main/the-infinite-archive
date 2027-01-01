import { type KeyboardEvent as ReactKeyboardEvent, useEffect, useRef, useState } from "react";

import { binderColor } from "./binder-color.js";
import { Icon } from "./icons.js";

export type BinderPickerOption = {
  id: string;
  displayName: string;
  accentColor?: string | null;
  /** Current copies; absent is unknown, never zero. */
  totalQuantity?: number;
};

/** The ManaBox-style picker shared by deck Disassemble and collection import. */
export function BinderPicker({
  binders,
  selected = "",
  disabled = false,
  onSelect,
  onNew,
  newExpanded,
  newControls,
  emptyMessage = "No binders yet.",
}: {
  binders: readonly BinderPickerOption[];
  selected?: string;
  disabled?: boolean;
  onSelect: (id: string) => void;
  /** Shows the New binder control when supplied. */
  onNew?: () => void;
  /** Import keeps its inline name field; the button reports that state. */
  newExpanded?: boolean;
  /** The id of the field the New binder control reveals. */
  newControls?: string;
  emptyMessage?: string;
}) {
  const [query, setQuery] = useState("");
  const search = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => search.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const shown = binders.filter((binder) => binder.displayName.toLowerCase().includes(query.trim().toLowerCase()));
  // One tab stop; arrow keys move focus inside the radiogroup without importing.
  const tabbableId = shown.some((binder) => binder.id === selected) ? selected : shown[0]?.id;
  const moveFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const buttons = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="radio"]:not(:disabled)'),
    );
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    if (current < 0) return;
    const step =
      event.key === "ArrowRight" || event.key === "ArrowDown"
        ? 1
        : event.key === "ArrowLeft" || event.key === "ArrowUp"
          ? -1
          : 0;
    if (!step && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const next =
      event.key === "Home"
        ? 0
        : event.key === "End"
          ? buttons.length - 1
          : (current + step + buttons.length) % buttons.length;
    buttons[next]?.focus();
  };
  return (
    <div className="binder-picker">
      <div className="binder-picker-toolbar">
        <label className="binder-picker-search">
          <Icon name="search" />
          <input
            ref={search}
            type="search"
            aria-label="Search binders"
            placeholder="Search"
            value={query}
            disabled={disabled}
            onKeyDown={(event) => {
              if (event.key === "Enter") event.preventDefault();
            }}
            onChange={(event) => setQuery(event.target.value)}
          />
        </label>
        {onNew && (
          <button
            type="button"
            className="binder-picker-new"
            aria-label="New binder"
            aria-expanded={newExpanded}
            aria-controls={newExpanded ? newControls : undefined}
            disabled={disabled}
            onClick={onNew}
          >
            <Icon name="plus" className="ui-icon--button" />
          </button>
        )}
      </div>
      <span className="binder-picker-tab">Binders</span>
      {binders.length === 0 ? (
        <p className="sheet-body">{emptyMessage}</p>
      ) : shown.length === 0 ? (
        <p className="sheet-body">No binder matches that search.</p>
      ) : (
        <div className="binder-picker-grid" role="radiogroup" aria-label="Binders" onKeyDown={moveFocus}>
          {shown.map((binder) => {
            const count = binder.totalQuantity;
            return (
              <button
                key={binder.id}
                type="button"
                role="radio"
                aria-checked={binder.id === selected}
                tabIndex={binder.id === tabbableId ? 0 : -1}
                aria-label={
                  count === undefined
                    ? binder.displayName
                    : `${binder.displayName}, ${count.toLocaleString()} ${count === 1 ? "card" : "cards"}`
                }
                data-collection-id={binder.id}
                className="binder-picker-card"
                style={{ ["--binder-color" as string]: binderColor(binder.id, binder.accentColor) }}
                disabled={disabled}
                onClick={() => onSelect(binder.id)}
              >
                <strong>{binder.displayName}</strong>
                {count !== undefined && (
                  <span className="binder-picker-count">
                    {count.toLocaleString()} {count === 1 ? "card" : "cards"}
                  </span>
                )}
                <span className="binder-picker-badge">Binder</span>
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
}
