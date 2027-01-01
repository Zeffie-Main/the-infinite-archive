import {
  type NamedCollectionOverviewBreakdown,
  type overviewColorKeys,
  type overviewRarityKeys,
  type overviewTypeKeys,
} from "@mtg-tool/shared";
import { formatMoney } from "../shared/formatting.js";
import "./collection-overview-box.css";

type Breakdown = Extract<NamedCollectionOverviewBreakdown, { state: "available" }>;
type Rows<Key extends string> = ReadonlyArray<readonly [Key, string, string]>;

// Data colors, one per row, in display order.
const colorRows: Rows<(typeof overviewColorKeys)[number]> = [
  ["white", "White", "#efe6c4"],
  ["blue", "Blue", "#5b9bd5"],
  ["black", "Black", "#8b7f91"],
  ["red", "Red", "#d9694f"],
  ["green", "Green", "#5fa56b"],
  ["multicolor", "Multicolor", "#d5b46a"],
  ["colorless", "Colorless", "#a8a8a8"],
  ["other", "Other", "#5f5f5f"],
];
const typeRows: Rows<(typeof overviewTypeKeys)[number]> = [
  ["creature", "Creatures", "#6fae7c"],
  ["instant", "Instants", "#5b8fd6"],
  ["sorcery", "Sorceries", "#c9705f"],
  ["artifact", "Artifacts", "#a8a8a8"],
  ["enchantment", "Enchantments", "#b77bd1"],
  ["planeswalker", "Planeswalkers", "#d5b46a"],
  ["land", "Lands", "#a58763"],
  ["other", "Other", "#5f5f5f"],
];
const rarityRows: Rows<(typeof overviewRarityKeys)[number]> = [
  ["mythic", "Mythic", "#e2743a"],
  ["rare", "Rare", "#d5b46a"],
  ["uncommon", "Uncommon", "#a9b8c4"],
  ["common", "Common", "#77716a"],
  ["other", "Other", "#5f5f5f"],
];

export const toCents = (amount: string) => Math.round(Number(amount) * 100);
export const usd = (cents: number) => formatMoney((cents / 100).toFixed(2), "USD");
export const counted = (count: number, noun: string) => `${count.toLocaleString()} ${noun}${count === 1 ? "" : "s"}`;

/** The seven-day change, only when history covered it and values are shown. */
export function BreakdownChange({
  weekChange,
  hideValues,
}: {
  weekChange: string | null | undefined;
  hideValues: boolean;
}) {
  if (hideValues || !weekChange) return null;
  const change = toCents(weekChange);
  return (
    <span className={change > 0 ? "collection-overview-panel__gain" : "collection-overview-panel__muted"}>
      {change > 0 ? "+" : change < 0 ? "-" : ""}
      {usd(Math.abs(change))} this week
    </span>
  );
}

/** Colour, type and rarity charts shared by the Collections overview and a binder breakdown. */
export function CollectionBreakdown({
  breakdown,
  failed,
  loading,
  hideValues,
  by,
  onBy,
  onRetry,
}: {
  breakdown?: Breakdown;
  failed: boolean;
  loading: boolean;
  hideValues: boolean;
  by: "cards" | "value";
  onBy: (by: "cards" | "value") => void;
  onRetry: () => void;
}) {
  if (failed) {
    return (
      <p role="alert">
        The breakdown could not be loaded.{" "}
        <button
          type="button"
          className="secondary-button"
          aria-disabled={loading}
          onClick={() => {
            // aria-disabled (not disabled) keeps keyboard focus on the button while it retries.
            if (!loading) onRetry();
          }}
        >
          {loading ? "Retrying…" : "Retry"}
        </button>
      </p>
    );
  }
  if (!breakdown) {
    return <p role="status">Loading breakdown…</p>;
  }
  const byValue = by === "value" && !hideValues;
  return (
    <>
      {!hideValues && (
        <div className="collection-overview-panel__top">
          <fieldset className="view-switch">
            <legend className="deck-visually-hidden">Breakdown by</legend>
            {(["cards", "value"] as const).map((option) => (
              <button key={option} type="button" aria-pressed={by === option} onClick={() => onBy(option)}>
                By {option}
              </button>
            ))}
          </fieldset>
        </div>
      )}
      <div className="collection-overview-panel__groups">
        <BreakdownGroup title="Color" rows={colorRows} buckets={breakdown.color} byValue={byValue} />
        <BreakdownGroup title="Type" rows={typeRows} buckets={breakdown.type} byValue={byValue} />
        <BreakdownGroup title="Rarity" rows={rarityRows} buckets={breakdown.rarity} byValue={byValue} />
      </div>
    </>
  );
}

function BreakdownGroup<Key extends string>({
  title,
  rows,
  buckets,
  byValue,
}: {
  title: string;
  rows: Rows<Key>;
  buckets: Record<Key, { quantity: number; value: string }>;
  byValue: boolean;
}) {
  const shown = rows.filter(([key]) => key !== "other" || buckets[key].quantity > 0);
  const weight = (key: Key) => (byValue ? toCents(buckets[key].value) : buckets[key].quantity);
  return (
    <section aria-label={title}>
      <h4>{title}</h4>
      <div className="collection-overview-panel__bar collection-overview-panel__bar--small" aria-hidden="true">
        {shown
          .filter(([key]) => weight(key) > 0)
          .map(([key, , color]) => (
            <span key={key} style={{ flexGrow: weight(key), background: color }} />
          ))}
      </div>
      <ul>
        {shown.map(([key, label, color]) => (
          <li key={key}>
            <i style={{ background: color }} />
            {label}
            <b>{byValue ? formatMoney(buckets[key].value, "USD") : buckets[key].quantity.toLocaleString()}</b>
          </li>
        ))}
      </ul>
    </section>
  );
}
