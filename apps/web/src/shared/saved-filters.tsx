import type { SavedFilter } from "./filter-presets.js";

export type SavedFilterOption = SavedFilter & { fits: boolean };

/** Shared save, apply and delete controls for saved filter combinations. */
export function SavedFilters({
  open,
  message,
  presets,
  presetName,
  onPresetNameChange,
  selectedPreset,
  onSelectedPresetChange,
  disabledLabel,
  onSave,
  onApply,
  onDelete,
}: {
  open: boolean;
  message: string;
  presets: SavedFilterOption[];
  presetName: string;
  onPresetNameChange: (value: string) => void;
  selectedPreset: string;
  onSelectedPresetChange: (value: string) => void;
  disabledLabel: (preset: SavedFilterOption) => string;
  onSave: () => void;
  onApply: () => void;
  onDelete: () => void;
}) {
  if (!open && !message) return null;
  return (
    <div className="search-filter-saved">
      {open && (
        <div className="filter-presets" role="group" aria-label="Saved filter combinations">
          <label>
            Save this combination
            <span className="filter-input-line">
              <input
                aria-label="Save this combination"
                value={presetName}
                placeholder="My favorite filters"
                onChange={(event) => onPresetNameChange(event.target.value)}
              />
              <button type="button" aria-label="Save filter combination" onClick={onSave}>
                Save
              </button>
            </span>
          </label>
          <label>
            Use a saved combination
            <span className="filter-input-line">
              <select
                aria-label="Use a saved combination"
                value={selectedPreset}
                onChange={(event) => onSelectedPresetChange(event.target.value)}
              >
                <option value="">Choose a preset</option>
                {presets.map((preset) => (
                  <option value={preset.name} key={preset.name} disabled={!preset.fits}>
                    {preset.fits ? preset.name : disabledLabel(preset)}
                  </option>
                ))}
              </select>
              <button
                type="button"
                aria-label="Apply saved filter combination"
                disabled={!selectedPreset}
                onClick={onApply}
              >
                Apply
              </button>
              <button
                type="button"
                aria-label="Delete saved filter combination"
                disabled={!selectedPreset}
                onClick={onDelete}
              >
                Delete
              </button>
            </span>
          </label>
        </div>
      )}
      {message && (
        <p className="filter-message" role="status">
          {message}
        </p>
      )}
    </div>
  );
}
