import {
  type CommanderExplorerFilter,
  catalogExplorerFilterSchema,
  collectionExplorerFilterSchema,
  describeSearchFilter,
} from "@mtg-tool/shared";
import { useState } from "react";
import { CommanderContextFilters } from "../commander-context-filters.js";
import { colorIdentityLabel } from "../mana-symbols.js";
import { collectionLanguageLabels } from "../shared/filter-options.js";
import { type SavedFilter, useFilterPresets } from "../shared/filter-presets.js";
import { Icon } from "../shared/icons.js";
import { SavedFilters } from "../shared/saved-filters.js";
import {
  BOOSTER_OPTIONS,
  CARD_VERSION_LABELS,
  choiceFiltersForToggle,
  ColorFilterRow,
  colorIdentityFilters,
  FINISH_OPTIONS,
  RARITY_OPTIONS,
  isChoiceRowFilter,
  isColorIdentityRowFilter,
  isNegatedFilter,
  plainFilterChipLabel,
  readChoiceValues,
  readColorState,
  readPriceRange,
  replaceFilterGroup,
  SET_ERROR,
  toggleColorSelection,
  validatePriceRange,
  type ChoiceKind,
  type ColorMode,
  type ColorValue,
} from "../shared/search-filter-helpers.js";
import { SearchFilterPanel, SearchFilterPills, SearchFilterRow } from "../shared/search-filter-panel.js";
import type { CatalogFilter } from "../shared/types.js";

type LanguageValue = Extract<CatalogFilter, { kind: "language" }>["value"];
const PRICE_OPERATOR_SYMBOLS: Record<Extract<CatalogFilter, { kind: "price" }>["operator"], string> = {
  eq: "=",
  lt: "<",
  lte: "≤",
  gt: ">",
  gte: "≥",
};
const LANGUAGE_OPTIONS = Object.entries(collectionLanguageLabels).map(([value, label]) => ({
  value: value as LanguageValue,
  label,
}));

export function CatalogFilterPanel({
  filters,
  onChange,
  groupPrintings,
  onGroupPrintingsChange,
  digitalPlatforms = [],
  resultCount,
  loading,
  onClose,
}: {
  filters: CatalogFilter[];
  onChange: (filters: CatalogFilter[]) => void;
  groupPrintings: boolean;
  onGroupPrintingsChange: (value: boolean) => void;
  digitalPlatforms?: Array<"arena" | "mtgo">;
  resultCount: number;
  loading: boolean;
  onClose: () => void;
}) {
  const initialColor = readColorState(filters);
  const colors = initialColor.colors;
  const [mode, setMode] = useState<ColorMode>(initialColor.mode);
  const rarities = readChoiceValues(filters, "rarity");
  const finishes = readChoiceValues(filters, "finish");
  const boosters = readChoiceValues(filters, "booster");
  const language = readLanguage(filters);
  const initialPrice = readPriceRange(filters, "price", "gte", "lte");
  const [priceFrom, setPriceFrom] = useState(initialPrice.from);
  const [priceTo, setPriceTo] = useState(initialPrice.to);
  const [priceMessage, setPriceMessage] = useState("");
  const [setCodeMessage, setSetCodeMessage] = useState("");
  const [typeLine, setTypeLine] = useState("");
  const [oracleText, setOracleText] = useState("");
  const [manaCost, setManaCost] = useState("");
  const [setCode, setSetCode] = useState("");
  const [savedOpen, setSavedOpen] = useState(false);
  const [message, setMessage] = useState("");
  const { presets, presetName, setPresetName, selectedPreset, setSelectedPreset, ...presetActions } = useFilterPresets(
    (preset) => preset.filters.every(isCatalogFilter),
    setMessage,
  );
  const cardVersion = filters.find((filter) => filter.kind === "card-version")?.value;
  const cardVersions = [
    undefined,
    ...(["arena", "mtgo"] as const).filter((value) => digitalPlatforms.includes(value) || value === cardVersion),
    "all" as const,
  ];
  const commanderFilters = filters.filter(
    (filter): filter is CommanderExplorerFilter =>
      filter.kind === "commander-color" || filter.kind === "commander-legality",
  );
  const replaceFilters = (shouldReplace: (filter: CatalogFilter) => boolean, next: Array<Record<string, unknown>>) => {
    onChange(replaceFilterGroup(filters, shouldReplace, next));
  };
  const syncFromFilters = (next: CatalogFilter[]) => {
    const color = readColorState(next);
    setMode(color.mode);
    const price = readPriceRange(next, "price", "gte", "lte");
    setPriceFrom(price.from);
    setPriceTo(price.to);
    setPriceMessage("");
    setSetCodeMessage("");
    setTypeLine("");
    setOracleText("");
    setManaCost("");
    setSetCode("");
  };
  const clearAll = () => {
    onChange([]);
    setMode("including");
    setPriceFrom("");
    setPriceTo("");
    setPriceMessage("");
    setSetCodeMessage("");
    setTypeLine("");
    setOracleText("");
    setManaCost("");
    setSetCode("");
    setMessage("");
  };
  const toggleColor = (color: ColorValue) => {
    const nextColors = toggleColorSelection(colors, color);
    replaceFilters(isColorIdentityRowFilter, colorIdentityFilters(nextColors, mode));
  };
  const changeMode = (nextMode: ColorMode) => {
    setMode(nextMode);
    if (colors.length > 0) {
      replaceFilters(isColorIdentityRowFilter, colorIdentityFilters(colors, nextMode));
    }
  };
  const toggleChoice = (kind: ChoiceKind, value: string) => {
    const current = { rarity: rarities, finish: finishes, booster: boosters }[kind];
    replaceFilters((filter) => isChoiceRowFilter(filter, kind), choiceFiltersForToggle(kind, value, current));
  };
  const changeLanguage = (value: LanguageValue | "") => {
    replaceFilters(
      (filter) => filter.kind === "language" && !isNegatedFilter(filter),
      value ? [{ kind: "language", value }] : [],
    );
  };
  const applyPrice = (nextFrom: string, nextTo: string) => {
    const checked = validatePriceRange(nextFrom, nextTo);
    setPriceMessage(checked.message);
    const nextFilters = filters.filter(
      (filter) => !(filter.kind === "price" && (filter.operator === "gte" || filter.operator === "lte")),
    );
    if (checked.from && checked.fromValid) nextFilters.push({ kind: "price", operator: "gte", value: checked.from });
    if (checked.to && checked.toValid) nextFilters.push({ kind: "price", operator: "lte", value: checked.to });
    if (JSON.stringify(nextFilters) !== JSON.stringify(filters)) onChange(nextFilters);
  };
  const changePriceFrom = (value: string) => {
    setPriceFrom(value);
    applyPrice(value, priceTo);
  };
  const changePriceTo = (value: string) => {
    setPriceTo(value);
    applyPrice(priceFrom, value);
  };
  const clearTextDraft = (kind: "type-line" | "oracle-text" | "mana-cost" | "set") => {
    if (kind === "type-line") setTypeLine("");
    else if (kind === "oracle-text") setOracleText("");
    else if (kind === "mana-cost") setManaCost("");
    else setSetCode("");
  };
  const draftFor = (kind: "type-line" | "oracle-text" | "mana-cost" | "set") =>
    kind === "type-line" ? typeLine : kind === "oracle-text" ? oracleText : kind === "mana-cost" ? manaCost : setCode;
  const textFilterFor = (kind: "type-line" | "oracle-text" | "mana-cost", value: string): CatalogFilter =>
    kind === "type-line" ? { kind, value } : kind === "oracle-text" ? { kind, value } : { kind: "mana-cost", value };
  const commitTextFields = (kinds: Array<"type-line" | "oracle-text" | "mana-cost" | "set">) => {
    let next = filters;
    let changed = false;
    let valid = true;
    for (const kind of kinds) {
      const value = draftFor(kind).trim();
      if (!value) continue;
      const filter: CatalogFilter = kind === "set" ? { kind: "set", value } : textFilterFor(kind, value);
      if (kind === "set" && !isCatalogFilter(filter)) {
        setSetCodeMessage(SET_ERROR);
        valid = false;
        continue;
      }
      if (kind === "set") setSetCodeMessage("");
      clearTextDraft(kind);
      if (next.some((current) => JSON.stringify(current) === JSON.stringify(filter))) continue;
      next = [...next, filter];
      changed = true;
    }
    if (changed) {
      setMessage("");
      onChange(next);
    }
    return valid;
  };
  const showPanel = () => {
    if (!commitTextFields(["type-line", "oracle-text", "mana-cost", "set"])) return;
    onClose();
  };
  const savePreset = () => presetActions.savePreset((name) => ({ version: 3, name, filters, groupPrintings }));
  const applyPreset = () =>
    presetActions.applyPreset((preset) => {
      const next = preset.filters.filter(isCatalogFilter);
      onChange(next);
      if (preset.groupPrintings !== undefined) onGroupPrintingsChange(preset.groupPrintings);
      syncFromFilters(next);
    });
  const deletePreset = presetActions.deletePreset;
  const applyCommanderFilter = (filter: CommanderExplorerFilter) => {
    const contextKey = JSON.stringify(filter.context.commanderOracleIds);
    onChange([
      ...filters.filter((current) => {
        if (current.kind !== "commander-color" && current.kind !== "commander-legality") return true;
        if (current.kind === filter.kind) return false;
        return JSON.stringify(current.context.commanderOracleIds) === contextKey;
      }),
      filter,
    ]);
  };
  const showLabel = loading
    ? "Show cards"
    : resultCount === 0
      ? "No cards"
      : `Show ${resultCount.toLocaleString()} ${resultCount === 1 ? "card" : "cards"}`;
  return (
    <SearchFilterPanel
      titleId="catalog-filters-title"
      title="Filters"
      className="catalog-filter-panel"
      beforeFooter={
        <SavedFilters
          open={savedOpen}
          message={message}
          presets={presets}
          presetName={presetName}
          onPresetNameChange={setPresetName}
          selectedPreset={selectedPreset}
          onSelectedPresetChange={setSelectedPreset}
          disabledLabel={(preset) => `${preset.name} (${fitsCollection(preset) ? "binders only" : "can't be used"})`}
          onSave={savePreset}
          onApply={applyPreset}
          onDelete={deletePreset}
        />
      }
      footer={
        <>
          <div className="search-filter-footer-actions">
            <button type="button" className="secondary-button" onClick={clearAll}>
              Clear all
            </button>
            <button
              type="button"
              className="secondary-button"
              aria-expanded={savedOpen}
              onClick={() => setSavedOpen((open) => !open)}
            >
              Saved filters <Icon name={savedOpen ? "chevron-up" : "chevron-down"} className="ui-icon--label" />
            </button>
          </div>
          <button type="button" className="primary-button" onClick={showPanel}>
            {showLabel}
          </button>
        </>
      }
    >
      <ColorFilterRow colors={colors} mode={mode} onToggleColor={toggleColor} onModeChange={changeMode} />
      <SearchFilterRow label="Rarity">
        <SearchFilterPills label="Rarity">
          {RARITY_OPTIONS.map((option) => (
            <button
              type="button"
              key={option.value}
              aria-pressed={rarities.includes(option.value)}
              onClick={() => toggleChoice("rarity", option.value)}
            >
              {option.label}
            </button>
          ))}
        </SearchFilterPills>
      </SearchFilterRow>
      <SearchFilterRow label="Finish">
        <SearchFilterPills label="Finish">
          {FINISH_OPTIONS.map((option) => (
            <button
              type="button"
              key={option.value}
              aria-pressed={finishes.includes(option.value)}
              onClick={() => toggleChoice("finish", option.value)}
            >
              {option.label}
            </button>
          ))}
        </SearchFilterPills>
      </SearchFilterRow>
      <SearchFilterRow label="Booster">
        <SearchFilterPills label="Booster">
          {BOOSTER_OPTIONS.map((option) => (
            <button
              type="button"
              key={option.value}
              aria-pressed={boosters.includes(option.value)}
              onClick={() => toggleChoice("booster", option.value)}
            >
              {option.label}
            </button>
          ))}
        </SearchFilterPills>
      </SearchFilterRow>
      <SearchFilterRow label="Price" message={priceMessage}>
        <div className="search-filter-price">
          <input
            aria-label="$ from"
            placeholder="$ from"
            inputMode="decimal"
            value={priceFrom}
            onChange={(event) => changePriceFrom(event.target.value)}
          />
          <span aria-hidden="true">–</span>
          <input
            aria-label="$ to"
            placeholder="$ to"
            inputMode="decimal"
            value={priceTo}
            onChange={(event) => changePriceTo(event.target.value)}
          />
        </div>
      </SearchFilterRow>
      <SearchFilterRow label="Type" htmlFor="catalog-type-line">
        <input
          id="catalog-type-line"
          value={typeLine}
          placeholder="Creature, Dragon..."
          maxLength={200}
          onChange={(event) => setTypeLine(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitTextFields(["type-line"]);
            }
          }}
          onBlur={() => commitTextFields(["type-line"])}
        />
      </SearchFilterRow>
      <SearchFilterRow label="Card text" htmlFor="catalog-oracle-text">
        <input
          id="catalog-oracle-text"
          value={oracleText}
          placeholder="draw a card"
          maxLength={200}
          onChange={(event) => setOracleText(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitTextFields(["oracle-text"]);
            }
          }}
          onBlur={() => commitTextFields(["oracle-text"])}
        />
      </SearchFilterRow>
      <SearchFilterRow label="Mana cost" htmlFor="catalog-mana-cost">
        <input
          id="catalog-mana-cost"
          value={manaCost}
          placeholder="{2}{R}"
          maxLength={200}
          onChange={(event) => setManaCost(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitTextFields(["mana-cost"]);
            }
          }}
          onBlur={() => commitTextFields(["mana-cost"])}
        />
      </SearchFilterRow>
      <SearchFilterRow label="Set" htmlFor="catalog-set" message={setCodeMessage}>
        <input
          id="catalog-set"
          value={setCode}
          placeholder="Set code"
          maxLength={20}
          onChange={(event) => setSetCode(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              commitTextFields(["set"]);
            }
          }}
          onBlur={() => commitTextFields(["set"])}
        />
      </SearchFilterRow>
      <SearchFilterRow label="Commander" className="search-filter-row--commander">
        <CommanderContextFilters activeFilters={commanderFilters} onApply={applyCommanderFilter} />
      </SearchFilterRow>
      <SearchFilterRow label="Language" htmlFor="catalog-language">
        <select
          id="catalog-language"
          value={language}
          onChange={(event) => changeLanguage(event.target.value as LanguageValue | "")}
        >
          <option value="">Any language</option>
          {LANGUAGE_OPTIONS.map((option) => (
            <option value={option.value} key={option.value}>
              {option.label}
            </option>
          ))}
        </select>
      </SearchFilterRow>
      <SearchFilterRow label="Printings">
        <div className="view-switch" role="group" aria-label="Printings">
          <button type="button" aria-pressed={groupPrintings} onClick={() => onGroupPrintingsChange(true)}>
            One per card
          </button>
          <button type="button" aria-pressed={!groupPrintings} onClick={() => onGroupPrintingsChange(false)}>
            Every printing
          </button>
        </div>
      </SearchFilterRow>
      {(digitalPlatforms.length > 0 || cardVersion) && (
        <SearchFilterRow label="Card versions">
          <SearchFilterPills label="Card versions">
            {cardVersions.map((value) => (
              <button
                type="button"
                key={value ?? "paper"}
                aria-pressed={cardVersion === value}
                onClick={() =>
                  replaceFilters(
                    (filter) => filter.kind === "card-version",
                    value ? [{ kind: "card-version", value }] : [],
                  )
                }
              >
                {value ? CARD_VERSION_LABELS[value] : "Paper"}
              </button>
            ))}
          </SearchFilterPills>
        </SearchFilterRow>
      )}
    </SearchFilterPanel>
  );
}

function readLanguage(filters: CatalogFilter[]): LanguageValue | "" {
  const active = [...filters]
    .reverse()
    .find(
      (filter): filter is Extract<CatalogFilter, { kind: "language" }> =>
        filter.kind === "language" && !isNegatedFilter(filter),
    );
  return active?.value ?? "";
}
export function catalogFilterChipLabel(filter: CatalogFilter): string {
  return plainFilterChipLabel(filter) ?? catalogFilterPresentLabel(filter);
}
function catalogFilterPresentLabel(filter: CatalogFilter): string {
  if (filter.kind === "commander-color") return `commander colors:any ${filter.outcomes.join("/")}`;
  if (filter.kind === "commander-legality") return `commander status:any ${filter.outcomes.join("/")}`;
  if (filter.kind === "color-identity") return colorIdentityLabel(filter.mode, filter.colors);
  if (filter.kind === "color") {
    const identity = colorIdentityLabel(filter.mode, filter.colors);
    return filter.maxColors < 5 ? `${identity}, at most ${filter.maxColors} colors` : identity;
  }
  if (filter.kind === "color-count") return `colors:≤${filter.value}`;
  if (filter.kind === "price") return `price:${PRICE_OPERATOR_SYMBOLS[filter.operator]}$${filter.value}`;
  if (filter.kind === "any-of" || filter.kind === "mana-value" || filter.kind === "card-color") {
    return describeSearchFilter(filter);
  }
  if ("negated" in filter && filter.negated) return describeSearchFilter(filter);
  if (filter.kind === "set") return `set=${filter.value.toUpperCase()}`;
  return `${filter.kind}:${filter.value}`;
}
function fitsCollection(preset: SavedFilter): boolean {
  return preset.filters.every((filter) => collectionExplorerFilterSchema.safeParse(filter).success);
}
function isCatalogFilter(value: unknown): value is CatalogFilter {
  return catalogExplorerFilterSchema.safeParse(value).success;
}
