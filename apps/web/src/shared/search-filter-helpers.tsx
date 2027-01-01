import { MANA_COLOR_NAMES, ManaSymbol } from "../mana-symbols.js";
import { collectionLanguageLabels } from "./filter-options.js";
import { SearchFilterPills, SearchFilterRow } from "./search-filter-panel.js";

export const PRICE_PATTERN = /^(0|[1-9]\d{0,17})(\.\d{1,8})?$/;
const PRICE_ERROR = "Price must be zero or a positive decimal with no currency symbol.";
const PRICE_ORDER_MESSAGE = "The from price is greater than the to price.";
export const SET_ERROR = "A set code has only letters and digits, 20 at most.";

export type ChoiceKind = "rarity" | "finish" | "booster";
export type ColorMode = "including" | "exact" | "at-most";
export type ColorValue = "W" | "U" | "B" | "R" | "G";
export type RarityValue = "common" | "uncommon" | "rare" | "mythic" | "special" | "bonus";
export type FinishValue = "nonfoil" | "foil" | "etched";
export type BoosterValue = "regular" | "collector" | "not-in-boosters" | "unknown";
type KindedFilter = { kind: string };

export const RARITY_OPTIONS: ReadonlyArray<{ value: RarityValue; label: string }> = [
  { value: "common", label: "Common" },
  { value: "uncommon", label: "Uncommon" },
  { value: "rare", label: "Rare" },
  { value: "mythic", label: "Mythic" },
];
export const FINISH_OPTIONS: ReadonlyArray<{ value: FinishValue; label: string }> = [
  { value: "nonfoil", label: "Normal" },
  { value: "foil", label: "Foil" },
  { value: "etched", label: "Etched" },
];
export const BOOSTER_OPTIONS: ReadonlyArray<{ value: BoosterValue; label: string }> = [
  { value: "regular", label: "Regular boosters" },
  { value: "collector", label: "Collector boosters only" },
  { value: "not-in-boosters", label: "Not in boosters" },
  { value: "unknown", label: "Unknown" },
];
const COLOR_MODE_OPTIONS: ReadonlyArray<{ value: ColorMode; label: string }> = [
  { value: "including", label: "Includes" },
  { value: "exact", label: "Exactly" },
  { value: "at-most", label: "At most" },
];
const FILTER_COLORS: ReadonlyArray<ColorValue> = ["W", "U", "B", "R", "G"];
const RARITY_VALUES = RARITY_OPTIONS.map((option) => option.value);
const FINISH_VALUES = FINISH_OPTIONS.map((option) => option.value);
const BOOSTER_VALUES = BOOSTER_OPTIONS.map((option) => option.value);
export const RARITY_LABELS: Record<RarityValue, string> = {
  common: "Common",
  uncommon: "Uncommon",
  rare: "Rare",
  mythic: "Mythic",
  special: "Special",
  bonus: "Bonus",
};
export const CARD_VERSION_LABELS = { arena: "Arena", mtgo: "MTGO", all: "All" };
export const FINISH_LABELS: Record<FinishValue, string> = {
  nonfoil: "Normal",
  foil: "Foil",
  etched: "Etched",
};
export const BOOSTER_LABELS: Record<BoosterValue, string> = {
  regular: "Regular boosters",
  collector: "Collector boosters only",
  "not-in-boosters": "Not in boosters",
  unknown: "Unknown",
};
const CHOICE_VALUES: Record<ChoiceKind, readonly string[]> = {
  rarity: RARITY_VALUES,
  finish: FINISH_VALUES,
  booster: BOOSTER_VALUES,
};
const CHOICE_LABELS: Record<ChoiceKind, Record<string, string>> = {
  rarity: RARITY_LABELS,
  finish: FINISH_LABELS,
  booster: BOOSTER_LABELS,
};
function choiceLabels(kind: string): Record<string, string> | undefined {
  return kind === "rarity" || kind === "finish" || kind === "booster" ? CHOICE_LABELS[kind] : undefined;
}

export function isNegatedFilter(filter: KindedFilter): boolean {
  return (filter as { negated?: unknown }).negated === true;
}

export function replaceFilterGroup<F>(
  filters: readonly F[],
  shouldReplace: (filter: F) => boolean,
  next: readonly unknown[],
): F[] {
  return [...filters.filter((filter) => !shouldReplace(filter)), ...(next as F[])];
}

function anyOfChoiceValues(filter: KindedFilter, kind: ChoiceKind, allowed: readonly string[]): string[] | null {
  if (filter.kind !== "any-of") return null;
  const branches = (filter as { branches?: Array<Array<Record<string, unknown>>> }).branches ?? [];
  const values: string[] = [];
  for (const branch of branches) {
    if (branch.length !== 1) return null;
    const leaf = branch[0]!;
    if (
      leaf.kind !== kind ||
      leaf.negated === true ||
      typeof leaf.value !== "string" ||
      !allowed.includes(leaf.value)
    ) {
      return null;
    }
    values.push(leaf.value);
  }
  return values.length > 0 ? values : null;
}

export function isChoiceRowFilter(filter: KindedFilter, kind: ChoiceKind): boolean {
  const allowed = CHOICE_VALUES[kind];
  if (filter.kind === kind && !isNegatedFilter(filter)) {
    const value = (filter as { value?: unknown }).value;
    return typeof value === "string" && allowed.includes(value);
  }
  const anyOfValues = anyOfChoiceValues(filter, kind, allowed);
  return anyOfValues !== null && anyOfValues.length >= 2;
}

export function readChoiceValues(filters: readonly KindedFilter[], kind: ChoiceKind): string[] {
  const allowed = CHOICE_VALUES[kind];
  const selected = new Set<string>();
  for (const filter of filters) {
    if (filter.kind === kind && !isNegatedFilter(filter)) {
      const value = (filter as { value?: unknown }).value;
      if (typeof value === "string" && allowed.includes(value)) selected.add(value);
    }
    const anyOfValues = anyOfChoiceValues(filter, kind, allowed);
    if (anyOfValues && anyOfValues.length >= 2) for (const value of anyOfValues) selected.add(value);
  }
  return allowed.filter((value) => selected.has(value));
}

export function choiceFiltersForToggle(
  kind: ChoiceKind,
  value: string,
  current: readonly string[],
): Array<Record<string, unknown>> {
  const values = CHOICE_VALUES[kind];
  const next = values.filter((item) => (item === value ? !current.includes(item) : current.includes(item)));
  if (next.length === 0) return [];
  if (next.length === 1) return [{ kind, value: next[0] }];
  return [{ kind: "any-of", branches: next.map((item) => [{ kind, value: item }]) }];
}

export function isColorIdentityRowFilter(filter: KindedFilter): boolean {
  return filter.kind === "color-identity" && !isNegatedFilter(filter);
}

export function readColorState(filters: readonly KindedFilter[]): { colors: ColorValue[]; mode: ColorMode } {
  const active = [...filters]
    .reverse()
    .find(
      (filter): filter is KindedFilter & { colors: ColorValue[]; mode: ColorMode } =>
        isColorIdentityRowFilter(filter) &&
        Array.isArray((filter as { colors?: unknown }).colors) &&
        typeof (filter as { mode?: unknown }).mode === "string",
    );
  return {
    colors: active ? FILTER_COLORS.filter((color) => active.colors.includes(color)) : [],
    mode: active?.mode ?? "including",
  };
}

export function toggleColorSelection(colors: readonly ColorValue[], color: ColorValue): ColorValue[] {
  return FILTER_COLORS.filter((item) => (item === color ? !colors.includes(item) : colors.includes(item)));
}

export function colorIdentityFilters(colors: readonly ColorValue[], mode: ColorMode): Array<Record<string, unknown>> {
  return colors.length === 0 ? [] : [{ kind: "color-identity", mode, colors }];
}

export function colorPlainLabel(mode: ColorMode, colors: readonly ColorValue[]): string {
  const names =
    FILTER_COLORS.filter((color) => colors.includes(color))
      .map((color) => MANA_COLOR_NAMES[color])
      .join(", ") || "Colorless";
  if (mode === "exact") return `Exactly ${names}`;
  if (mode === "at-most") return `At most ${names}`;
  return names;
}

export function ColorFilterRow({
  colors,
  mode,
  onToggleColor,
  onModeChange,
}: {
  colors: readonly ColorValue[];
  mode: ColorMode;
  onToggleColor: (color: ColorValue) => void;
  onModeChange: (mode: ColorMode) => void;
}) {
  return (
    <SearchFilterRow label="Colors">
      <div className="search-filter-color">
        <span className="color-filter-options" role="group" aria-label="Choose colors">
          {FILTER_COLORS.map((color) => (
            <button
              type="button"
              className={`color-filter-option color-filter-option--${color}${colors.includes(color) ? " color-filter-option--active" : ""}`}
              aria-pressed={colors.includes(color)}
              aria-label={MANA_COLOR_NAMES[color]}
              key={color}
              onClick={() => onToggleColor(color)}
            >
              <ManaSymbol color={color} size={32} />
            </button>
          ))}
        </span>
        <SearchFilterPills label="Color identity mode">
          {COLOR_MODE_OPTIONS.map((option) => (
            <button
              type="button"
              key={option.value}
              aria-pressed={mode === option.value}
              onClick={() => onModeChange(option.value)}
            >
              {option.label}
            </button>
          ))}
        </SearchFilterPills>
      </div>
    </SearchFilterRow>
  );
}

export function validatePriceRange(fromRaw: string, toRaw: string) {
  const from = fromRaw.trim();
  const to = toRaw.trim();
  const fromValid = from === "" || PRICE_PATTERN.test(from);
  const toValid = to === "" || PRICE_PATTERN.test(to);
  let message = "";
  if (!fromValid || !toValid) message = PRICE_ERROR;
  else if (from && to && Number(from) > Number(to)) message = PRICE_ORDER_MESSAGE;
  return { from, to, fromValid, toValid, message };
}

export function readPriceRange(
  filters: readonly KindedFilter[],
  kind: string,
  fromOperator: string,
  toOperator: string,
) {
  let from = "";
  let to = "";
  for (const filter of filters) {
    if (filter.kind !== kind) continue;
    const operator = (filter as { operator?: unknown }).operator;
    const value = (filter as { value?: unknown }).value;
    if (typeof value !== "string") continue;
    if (operator === fromOperator) from = value;
    if (operator === toOperator) to = value;
  }
  return { from, to };
}

export function plainFilterChipLabel(filter: KindedFilter): string | null {
  const record = filter as Record<string, unknown>;
  const value = typeof record.value === "string" ? record.value : "";
  if (filter.kind === "color-identity" && !isNegatedFilter(filter)) {
    return colorPlainLabel(
      record.mode as ColorMode,
      Array.isArray(record.colors) ? (record.colors as ColorValue[]) : [],
    );
  }
  const labels = choiceLabels(filter.kind);
  const label = labels?.[value];
  if (label) {
    if (!isNegatedFilter(filter)) return label;
    if (filter.kind === "booster") return `Not: ${label}`;
  }
  if (filter.kind === "card-version") {
    return `Card versions: ${CARD_VERSION_LABELS[value as keyof typeof CARD_VERSION_LABELS]}`;
  }
  if (filter.kind === "any-of") {
    for (const kind of ["rarity", "finish", "booster"] as const) {
      const values = anyOfChoiceValues(filter, kind, CHOICE_VALUES[kind]);
      if (values) return values.map((item) => CHOICE_LABELS[kind][item]).join(" or ");
    }
  }
  if (filter.kind === "price") {
    if (record.operator === "gte") return `$${value} or more`;
    if (record.operator === "lte") return `$${value} or less`;
    if (record.operator === "gt") return `more than $${value}`;
    if (record.operator === "lt") return `less than $${value}`;
    if (record.operator === "eq") return `exactly $${value}`;
  }
  if (!isNegatedFilter(filter)) {
    if (filter.kind === "type-line") return `Type: ${value}`;
    if (filter.kind === "oracle-text") return `Text: ${value}`;
    if (filter.kind === "mana-cost") return `Mana cost: ${value}`;
    if (filter.kind === "set") return `Set: ${value.toUpperCase()}`;
    if (filter.kind === "language" && value in collectionLanguageLabels) {
      return `Language: ${collectionLanguageLabels[value as keyof typeof collectionLanguageLabels]}`;
    }
  }
  return null;
}
