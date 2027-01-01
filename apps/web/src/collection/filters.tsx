import {
  type CommanderExplorerFilter,
  catalogExplorerFilterSchema,
  collectionExplorerFilterSchema,
  describeSearchFilter,
} from "@mtg-tool/shared";
import { useState } from "react";
import { CommanderContextFilters } from "../commander-context-filters.js";
import { collectionConditionLabels, collectionLanguageLabels } from "../shared/filter-options.js";
import { type SavedFilter, useFilterPresets } from "../shared/filter-presets.js";
import { Icon } from "../shared/icons.js";
import { SavedFilters } from "../shared/saved-filters.js";
import {
  BOOSTER_LABELS,
  BOOSTER_OPTIONS,
  choiceFiltersForToggle,
  ColorFilterRow,
  colorIdentityFilters,
  colorPlainLabel,
  FINISH_LABELS,
  FINISH_OPTIONS,
  isChoiceRowFilter,
  isColorIdentityRowFilter,
  isNegatedFilter,
  plainFilterChipLabel,
  PRICE_PATTERN,
  RARITY_LABELS,
  RARITY_OPTIONS,
  readChoiceValues,
  readColorState,
  replaceFilterGroup,
  SET_ERROR,
  toggleColorSelection,
  validatePriceRange,
  type BoosterValue,
  type ChoiceKind,
  type ColorMode,
  type ColorValue,
  type FinishValue,
  type RarityValue,
} from "../shared/search-filter-helpers.js";
import { SearchFilterPanel, SearchFilterPills, SearchFilterRow } from "../shared/search-filter-panel.js";
import type { CollectionFilter, CollectionSort } from "../shared/types.js";

type ConditionValue = Extract<CollectionFilter, { kind: "condition" }>["value"];
type LanguageValue = Extract<CollectionFilter, { kind: "language" }>["value"];
type TextFieldKind = "type-line" | "oracle-text" | "set";

const QUANTITY_ERROR = "Quantity must be a whole number from 0 to 1,000,000.";
const QUANTITY_ORDER_MESSAGE = "The from quantity is greater than the to quantity.";
const MANA_VALUE_ERROR = "Mana value must be zero or a positive number.";
const MANA_VALUE_ORDER_MESSAGE = "The from mana value is greater than the to mana value.";
const MAX_QUANTITY = 1_000_000;
const PRICE_SCALE = 100_000_000n;
const MANAGED_PRICE_VALUE = /^(0|[1-9]\d{0,17})\.\d{8}$/;
const CONDITION_OPTIONS = Object.entries(collectionConditionLabels) as ReadonlyArray<[ConditionValue, string]>;
const LANGUAGE_OPTIONS = Object.entries(collectionLanguageLabels) as ReadonlyArray<[LanguageValue, string]>;

function priceScaled(value: string): bigint {
  const [whole, fraction = ""] = value.split(".");
  return BigInt(whole || "0") * PRICE_SCALE + BigInt((fraction + "00000000").slice(0, 8));
}
function priceFixed(scaled: bigint): string {
  const whole = scaled / PRICE_SCALE;
  const fraction = (scaled % PRICE_SCALE).toString().padStart(8, "0");
  return `${whole}.${fraction}`;
}
function priceTrimmed(scaled: bigint): string {
  const whole = scaled / PRICE_SCALE;
  const fraction = (scaled % PRICE_SCALE).toString().padStart(8, "0").replace(/0+$/, "");
  return fraction ? `${whole}.${fraction}` : `${whole}`;
}
// The collection contract's purchase-price operator set is eq/lt/gt only, so
// inclusive dollars use the next representable 8-decimal boundary (X - 1e-8
// for From, Y + 1e-8 for To). Every value the decimal schema accepts is covered.
function encodePriceFrom(value: string): string | null {
  const scaled = priceScaled(value);
  if (scaled === 0n) return null;
  const stored = priceFixed(scaled - 1n);
  return MANAGED_PRICE_VALUE.test(stored) && PRICE_PATTERN.test(stored) ? stored : null;
}
function encodePriceTo(value: string): string | null {
  const stored = priceFixed(priceScaled(value) + 1n);
  return MANAGED_PRICE_VALUE.test(stored) && PRICE_PATTERN.test(stored) ? stored : null;
}
function decodeManagedPriceFilter(filter: CollectionFilter): { bound: "from" | "to"; value: string } | null {
  if (filter.kind !== "purchase-price" || (filter.operator !== "gt" && filter.operator !== "lt")) return null;
  if (!MANAGED_PRICE_VALUE.test(filter.value)) return null;
  const scaled = priceScaled(filter.value);
  if (filter.operator === "gt") return { bound: "from", value: priceTrimmed(scaled + 1n) };
  if (scaled <= 0n) return null;
  return { bound: "to", value: priceTrimmed(scaled - 1n) };
}
function readQuantityRange(filters: readonly CollectionFilter[]) {
  let from = "";
  let to = "";
  for (const filter of filters) {
    if (filter.kind !== "quantity") continue;
    if (filter.operator === "gt" && filter.value < MAX_QUANTITY) from = String(filter.value + 1);
    if (filter.operator === "lt" && filter.value > 0) to = String(Math.min(MAX_QUANTITY, filter.value - 1));
  }
  return { from, to };
}
function isQuantityRangeFilter(filter: CollectionFilter): boolean {
  return filter.kind === "quantity" && (filter.operator === "gt" || filter.operator === "lt");
}
function readManagedPriceRange(filters: readonly CollectionFilter[]) {
  let from = "";
  let to = "";
  for (const filter of filters) {
    const decoded = decodeManagedPriceFilter(filter);
    if (!decoded) continue;
    if (decoded.bound === "from") from = decoded.value;
    else to = decoded.value;
  }
  return { from, to };
}
function isManaValueRangeFilter(filter: CollectionFilter): boolean {
  return (
    filter.kind === "mana-value" && !isNegatedFilter(filter) && (filter.operator === "gte" || filter.operator === "lte")
  );
}
function readManaValueRange(filters: readonly CollectionFilter[]) {
  let from = "";
  let to = "";
  for (const filter of filters) {
    if (filter.kind !== "mana-value" || isNegatedFilter(filter)) continue;
    if (filter.operator === "gte") from = String(filter.value);
    if (filter.operator === "lte") to = String(filter.value);
  }
  return { from, to };
}
function readCondition(filters: readonly CollectionFilter[]): ConditionValue | "" {
  const active = [...filters]
    .reverse()
    .find((filter): filter is Extract<CollectionFilter, { kind: "condition" }> => filter.kind === "condition");
  return active?.value ?? "";
}
function readLanguage(filters: readonly CollectionFilter[]): LanguageValue | "" {
  const active = [...filters]
    .reverse()
    .find(
      (filter): filter is Extract<CollectionFilter, { kind: "language" }> =>
        filter.kind === "language" && !isNegatedFilter(filter),
    );
  return active?.value ?? "";
}

export function CollectionFilterPanel({
  filters,
  sort,
  direction,
  onChange,
  onApplySort,
  idPrefix = "collection-filters",
  resultCount,
  loading = false,
  onClose,
}: {
  filters: CollectionFilter[];
  sort: CollectionSort;
  direction: "asc" | "desc";
  onChange: (filters: CollectionFilter[]) => void;
  onApplySort: (sort: CollectionSort, direction: "asc" | "desc") => void;
  /** Scopes element ids so several retained collection screens cannot collide. */
  idPrefix?: string;
  resultCount?: number;
  loading?: boolean;
  onClose?: () => void;
}) {
  const initialColor = readColorState(filters);
  const colors = initialColor.colors;
  const [mode, setMode] = useState<ColorMode>(initialColor.mode);
  const finishes = readChoiceValues(filters, "finish");
  const boosters = readChoiceValues(filters, "booster");
  const rarities = readChoiceValues(filters, "rarity");
  const condition = readCondition(filters);
  const language = readLanguage(filters);
  const initialQuantity = readQuantityRange(filters);
  const [copiesFrom, setCopiesFrom] = useState(initialQuantity.from);
  const [copiesTo, setCopiesTo] = useState(initialQuantity.to);
  const [quantityMessage, setQuantityMessage] = useState("");
  const initialPrice = readManagedPriceRange(filters);
  const [priceFrom, setPriceFrom] = useState(initialPrice.from);
  const [priceTo, setPriceTo] = useState(initialPrice.to);
  const [priceMessage, setPriceMessage] = useState("");
  const initialManaValue = readManaValueRange(filters);
  const [manaFrom, setManaFrom] = useState(initialManaValue.from);
  const [manaTo, setManaTo] = useState(initialManaValue.to);
  const [manaMessage, setManaMessage] = useState("");
  const [typeLine, setTypeLine] = useState("");
  const [oracleText, setOracleText] = useState("");
  const [setCode, setSetCode] = useState("");
  const [setCodeMessage, setSetCodeMessage] = useState("");
  const [savedOpen, setSavedOpen] = useState(false);
  const [message, setMessage] = useState("");
  const { presets, presetName, setPresetName, selectedPreset, setSelectedPreset, ...presetActions } = useFilterPresets(
    (preset) => preset.filters.every(isCollectionFilter),
    setMessage,
  );
  const replaceFilters = (
    shouldReplace: (filter: CollectionFilter) => boolean,
    next: Array<Record<string, unknown>>,
  ) => {
    onChange(replaceFilterGroup(filters, shouldReplace, next));
  };
  const syncFromFilters = (next: CollectionFilter[]) => {
    const color = readColorState(next);
    setMode(color.mode);
    const quantity = readQuantityRange(next);
    setCopiesFrom(quantity.from);
    setCopiesTo(quantity.to);
    setQuantityMessage("");
    const price = readManagedPriceRange(next);
    setPriceFrom(price.from);
    setPriceTo(price.to);
    setPriceMessage("");
    const manaValue = readManaValueRange(next);
    setManaFrom(manaValue.from);
    setManaTo(manaValue.to);
    setManaMessage("");
    setSetCodeMessage("");
    setTypeLine("");
    setOracleText("");
    setSetCode("");
  };
  const clearAll = () => {
    onChange([]);
    setMode("including");
    setCopiesFrom("");
    setCopiesTo("");
    setQuantityMessage("");
    setPriceFrom("");
    setPriceTo("");
    setPriceMessage("");
    setManaFrom("");
    setManaTo("");
    setManaMessage("");
    setSetCodeMessage("");
    setTypeLine("");
    setOracleText("");
    setSetCode("");
    setMessage("");
  };
  const toggleColor = (color: ColorValue) => {
    replaceFilters(isColorIdentityRowFilter, colorIdentityFilters(toggleColorSelection(colors, color), mode));
  };
  const changeMode = (nextMode: ColorMode) => {
    setMode(nextMode);
    if (colors.length > 0) replaceFilters(isColorIdentityRowFilter, colorIdentityFilters(colors, nextMode));
  };
  const toggleChoice = (kind: ChoiceKind, value: string) => {
    const current = { rarity: rarities, finish: finishes, booster: boosters }[kind];
    replaceFilters((filter) => isChoiceRowFilter(filter, kind), choiceFiltersForToggle(kind, value, current));
  };
  const toggleCondition = (value: ConditionValue) => {
    replaceFilters((filter) => filter.kind === "condition", condition === value ? [] : [{ kind: "condition", value }]);
  };
  const changeLanguage = (value: LanguageValue | "") => {
    replaceFilters(
      (filter) => filter.kind === "language" && !isNegatedFilter(filter),
      value ? [{ kind: "language", value }] : [],
    );
  };
  const applyQuantity = (nextFromInput: string, nextToInput: string) => {
    const from = nextFromInput.trim();
    const to = nextToInput.trim();
    const fromValid = from === "" || (/^\d+$/.test(from) && Number(from) <= MAX_QUANTITY);
    const toValid = to === "" || (/^\d+$/.test(to) && Number(to) <= MAX_QUANTITY);
    let nextMessage = "";
    if (!fromValid || !toValid) nextMessage = QUANTITY_ERROR;
    else if (from && to && Number(from) > Number(to)) nextMessage = QUANTITY_ORDER_MESSAGE;
    setQuantityMessage(nextMessage);
    const nextFilters = filters.filter((filter) => !isQuantityRangeFilter(filter));
    if (!nextMessage) {
      if (from && Number(from) > 0) {
        nextFilters.push({ kind: "quantity", operator: "gt", value: Number(from) - 1 });
      }
      if (to && Number(to) < MAX_QUANTITY) {
        nextFilters.push({ kind: "quantity", operator: "lt", value: Number(to) + 1 });
      }
    }
    if (JSON.stringify(nextFilters) !== JSON.stringify(filters)) onChange(nextFilters);
  };
  const changeCopiesFrom = (value: string) => {
    setCopiesFrom(value);
    applyQuantity(value, copiesTo);
  };
  const changeCopiesTo = (value: string) => {
    setCopiesTo(value);
    applyQuantity(copiesFrom, value);
  };
  const applyPrice = (nextFromInput: string, nextToInput: string) => {
    const checked = validatePriceRange(nextFromInput, nextToInput);
    setPriceMessage(checked.message);
    const nextFilters = filters.filter((filter) => decodeManagedPriceFilter(filter) === null);
    if (!checked.message) {
      if (checked.from) {
        const stored = encodePriceFrom(checked.from);
        if (stored) nextFilters.push({ kind: "purchase-price", operator: "gt", value: stored });
      }
      if (checked.to) {
        const stored = encodePriceTo(checked.to);
        if (stored) nextFilters.push({ kind: "purchase-price", operator: "lt", value: stored });
      }
    }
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
  const applyManaValue = (nextFromInput: string, nextToInput: string) => {
    const from = nextFromInput.trim();
    const to = nextToInput.trim();
    const fromValid = from === "" || (PRICE_PATTERN.test(from) && Number(from) <= 1_000_000);
    const toValid = to === "" || (PRICE_PATTERN.test(to) && Number(to) <= 1_000_000);
    let nextMessage = "";
    if (!fromValid || !toValid) nextMessage = MANA_VALUE_ERROR;
    else if (from && to && Number(from) > Number(to)) nextMessage = MANA_VALUE_ORDER_MESSAGE;
    setManaMessage(nextMessage);
    const nextFilters = filters.filter((filter) => !isManaValueRangeFilter(filter));
    if (!nextMessage) {
      if (from) nextFilters.push({ kind: "mana-value", operator: "gte", value: Number(from) });
      if (to) nextFilters.push({ kind: "mana-value", operator: "lte", value: Number(to) });
    }
    if (JSON.stringify(nextFilters) !== JSON.stringify(filters)) onChange(nextFilters);
  };
  const changeManaFrom = (value: string) => {
    setManaFrom(value);
    applyManaValue(value, manaTo);
  };
  const changeManaTo = (value: string) => {
    setManaTo(value);
    applyManaValue(manaFrom, value);
  };
  const draftFor = (kind: TextFieldKind) =>
    kind === "type-line" ? typeLine : kind === "oracle-text" ? oracleText : setCode;
  const clearTextDraft = (kind: TextFieldKind) => {
    if (kind === "type-line") setTypeLine("");
    else if (kind === "oracle-text") setOracleText("");
    else setSetCode("");
  };
  const commitTextFields = (kinds: TextFieldKind[]) => {
    let next = filters;
    let changed = false;
    let valid = true;
    for (const kind of kinds) {
      const value = draftFor(kind).trim();
      if (!value) continue;
      const filter: CollectionFilter = kind === "set" ? { kind: "set", value } : { kind, value };
      if (kind === "set" && !isCollectionFilter(filter)) {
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
    if (!commitTextFields(["type-line", "oracle-text", "set"])) return;
    onClose?.();
  };
  const savePreset = () => presetActions.savePreset((name) => ({ version: 3, name, filters, sort, direction }));
  const applyPreset = () =>
    presetActions.applyPreset((preset) => {
      const next = preset.filters.filter(isCollectionFilter);
      onChange(next);
      if (preset.sort !== undefined && preset.direction !== undefined) {
        onApplySort(preset.sort, preset.direction);
      }
      syncFromFilters(next);
    });
  const deletePreset = presetActions.deletePreset;
  const commanderFilters = filters.filter(
    (filter): filter is CommanderExplorerFilter =>
      filter.kind === "commander-color" || filter.kind === "commander-legality",
  );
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
    : resultCount === undefined
      ? "Show cards"
      : resultCount === 0
        ? "No cards"
        : `Show ${resultCount.toLocaleString()} ${resultCount === 1 ? "card" : "cards"}`;
  return (
    <SearchFilterPanel
      titleId={`${idPrefix}-title`}
      title="Filter this binder"
      className="collection-filter-panel"
      beforeFooter={
        <SavedFilters
          open={savedOpen}
          message={message}
          presets={presets}
          presetName={presetName}
          onPresetNameChange={setPresetName}
          selectedPreset={selectedPreset}
          onSelectedPresetChange={setSelectedPreset}
          disabledLabel={(preset) => `${preset.name} (${fitsCatalog(preset) ? "Cards only" : "can't be used"})`}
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
      <div className="search-filter-group">
        <h3 className="search-filter-group__title">Your copies</h3>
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
        <SearchFilterRow label="Condition">
          <SearchFilterPills label="Condition">
            {CONDITION_OPTIONS.map(([value, label]) => (
              <button
                type="button"
                key={value}
                aria-pressed={condition === value}
                onClick={() => toggleCondition(value)}
              >
                {label}
              </button>
            ))}
          </SearchFilterPills>
        </SearchFilterRow>
        <SearchFilterRow label="Language" htmlFor={`${idPrefix}-language`}>
          <select
            id={`${idPrefix}-language`}
            value={language}
            onChange={(event) => changeLanguage(event.target.value as LanguageValue | "")}
          >
            <option value="">Any language</option>
            {LANGUAGE_OPTIONS.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
        </SearchFilterRow>
        <SearchFilterRow label="Copies" message={quantityMessage}>
          <div className="search-filter-price">
            <input
              aria-label="Copies from"
              placeholder="From"
              inputMode="numeric"
              value={copiesFrom}
              onChange={(event) => changeCopiesFrom(event.target.value)}
            />
            <span aria-hidden="true">–</span>
            <input
              aria-label="Copies to"
              placeholder="To"
              inputMode="numeric"
              value={copiesTo}
              onChange={(event) => changeCopiesTo(event.target.value)}
            />
          </div>
        </SearchFilterRow>
        <SearchFilterRow label="Price you paid" message={priceMessage}>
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
      </div>
      <div className="search-filter-group">
        <h3 className="search-filter-group__title">The card</h3>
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
        <SearchFilterRow label="Type" htmlFor={`${idPrefix}-type-line`}>
          <input
            id={`${idPrefix}-type-line`}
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
        <SearchFilterRow label="Card text" htmlFor={`${idPrefix}-oracle-text`}>
          <input
            id={`${idPrefix}-oracle-text`}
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
        <SearchFilterRow label="Set" htmlFor={`${idPrefix}-set`} message={setCodeMessage}>
          <input
            id={`${idPrefix}-set`}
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
        <SearchFilterRow label="Mana value" message={manaMessage}>
          <div className="search-filter-price">
            <input
              aria-label="Mana value from"
              placeholder="From"
              inputMode="decimal"
              value={manaFrom}
              onChange={(event) => changeManaFrom(event.target.value)}
            />
            <span aria-hidden="true">–</span>
            <input
              aria-label="Mana value to"
              placeholder="To"
              inputMode="decimal"
              value={manaTo}
              onChange={(event) => changeManaTo(event.target.value)}
            />
          </div>
        </SearchFilterRow>
        <SearchFilterRow label="Commander" className="search-filter-row--commander">
          <CommanderContextFilters
            activeFilters={commanderFilters}
            onApply={applyCommanderFilter}
            idPrefix={`${idPrefix}-commander`}
          />
        </SearchFilterRow>
      </div>
    </SearchFilterPanel>
  );
}

function collectionFilterLabel(filter: CollectionFilter): string {
  if (filter.kind === "commander-color") return `commander colors:any ${filter.outcomes.join("/")}`;
  if (filter.kind === "commander-legality") return `commander status:any ${filter.outcomes.join("/")}`;
  if (filter.kind === "quantity") {
    if (filter.operator === "gt") return `${filter.value + 1} or more copies`;
    if (filter.operator === "lt") return `${Math.max(0, filter.value - 1)} or fewer copies`;
    return `Exactly ${filter.value} ${filter.value === 1 ? "copy" : "copies"}`;
  }
  if (filter.kind === "condition") return collectionConditionLabels[filter.value];
  if (filter.kind === "purchase-price") {
    const decoded = decodeManagedPriceFilter(filter);
    if (decoded) return `Paid $${decoded.value} ${decoded.bound === "from" ? "or more" : "or less"}`;
    if (filter.operator === "gt") return `Paid more than $${filter.value}`;
    if (filter.operator === "lt") return `Paid less than $${filter.value}`;
    return `Paid exactly $${filter.value}`;
  }
  if (filter.kind === "mana-value") {
    const words =
      filter.operator === "gte"
        ? `${filter.value} or more`
        : filter.operator === "lte"
          ? `${filter.value} or less`
          : filter.operator === "gt"
            ? `more than ${filter.value}`
            : filter.operator === "lt"
              ? `less than ${filter.value}`
              : filter.operator === "ne"
                ? `not ${filter.value}`
                : `${filter.value}`;
    return `${isNegatedFilter(filter) ? "Not mana value" : "Mana value"} ${words}`;
  }
  if (isNegatedFilter(filter)) {
    const value = "value" in filter && typeof filter.value === "string" ? filter.value : "";
    if (filter.kind === "finish" && FINISH_LABELS[value as FinishValue]) {
      return `Not ${FINISH_LABELS[value as FinishValue].toLowerCase()}`;
    }
    if (filter.kind === "rarity" && RARITY_LABELS[value as RarityValue]) {
      return `Not ${RARITY_LABELS[value as RarityValue].toLowerCase()}`;
    }
    if (filter.kind === "booster" && BOOSTER_LABELS[value as BoosterValue]) {
      return `Not: ${BOOSTER_LABELS[value as BoosterValue]}`;
    }
    if (filter.kind === "language" && value in collectionLanguageLabels) {
      return `Not ${collectionLanguageLabels[value as LanguageValue]}`;
    }
    if (filter.kind === "color-identity") {
      return `Not ${colorPlainLabel(filter.mode, filter.colors as ColorValue[])}`;
    }
    if (filter.kind === "type-line") return `Not type: ${value}`;
    if (filter.kind === "oracle-text") return `Not text: ${value}`;
    if (filter.kind === "set") return `Not set: ${value.toUpperCase()}`;
  }
  const shared = plainFilterChipLabel(filter);
  if (shared) return shared;
  if (filter.kind === "any-of" || filter.kind === "card-color" || "negated" in filter) {
    return describeSearchFilter(filter);
  }
  return describeSearchFilter(filter);
}

export type CollectionFilterChip = { label: string; removeIndexes: number[] };

export function collectionFilterChips(filters: readonly CollectionFilter[]): CollectionFilterChip[] {
  const fromEntries: Array<{ index: number; value: string }> = [];
  const toEntries: Array<{ index: number; value: string }> = [];
  filters.forEach((filter, index) => {
    const decoded = decodeManagedPriceFilter(filter);
    if (!decoded) return;
    if (decoded.bound === "from") fromEntries.push({ index, value: decoded.value });
    else toEntries.push({ index, value: decoded.value });
  });
  const mergedFrom = fromEntries.length === 1 && toEntries.length === 1 ? fromEntries[0]! : null;
  const mergedTo = mergedFrom ? toEntries[0]! : null;
  const chips: CollectionFilterChip[] = [];
  filters.forEach((filter, index) => {
    if (mergedFrom && mergedTo) {
      if (index === mergedFrom.index) {
        chips.push({
          label: `Paid $${mergedFrom.value} to $${mergedTo.value}`,
          removeIndexes: [mergedFrom.index, mergedTo.index],
        });
        return;
      }
      if (index === mergedTo.index) return;
    }
    chips.push({ label: collectionFilterLabel(filter), removeIndexes: [index] });
  });
  return chips;
}

function fitsCatalog(preset: SavedFilter): boolean {
  return preset.filters.every((filter) => catalogExplorerFilterSchema.safeParse(filter).success);
}
function isCollectionFilter(value: unknown): value is CollectionFilter {
  return collectionExplorerFilterSchema.safeParse(value).success;
}
