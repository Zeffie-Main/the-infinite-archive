import { deckBoardLabels } from "./deck-construction-search.js";

const moveTargets = ["mainboard", "sideboard", "companion", "maybeboard"] as const;
export type SelectionAction = "move" | "remove";
export type SelectionTarget = (typeof moveTargets)[number];

export function DeckSelectBar({
  selectedCount,
  action,
  target,
  onActionChange,
  onTargetChange,
  applyDisabled,
  onApply,
  onClear,
}: {
  selectedCount: number;
  action: SelectionAction;
  target: SelectionTarget;
  onActionChange: (action: SelectionAction) => void;
  onTargetChange: (target: SelectionTarget) => void;
  applyDisabled: boolean;
  onApply: () => void;
  onClear: () => void;
}) {
  return (
    <div className="build-select-bar" role="region" aria-label="Selection actions">
      <span role="status">{selectedCount === 1 ? "1 card selected" : `${selectedCount} cards selected`}</span>
      <label>
        Action
        <select value={action} onChange={(event) => onActionChange(event.currentTarget.value as SelectionAction)}>
          <option value="move">Move to board</option>
          <option value="remove">Remove</option>
        </select>
      </label>
      {action === "move" && (
        <label>
          Board
          <select value={target} onChange={(event) => onTargetChange(event.currentTarget.value as SelectionTarget)}>
            {moveTargets.map((board) => (
              <option key={board} value={board}>
                {deckBoardLabels[board]}
              </option>
            ))}
          </select>
        </label>
      )}
      <button type="button" className="primary-button" disabled={!selectedCount || applyDisabled} onClick={onApply}>
        Apply
      </button>
      <button type="button" className="secondary-button" disabled={!selectedCount} onClick={onClear}>
        Clear
      </button>
      <small>Esc to leave selection</small>
    </div>
  );
}
