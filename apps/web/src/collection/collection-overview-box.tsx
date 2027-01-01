import { type NamedCollectionOverviewBreakdown, namedCollectionOverviewBreakdownSchema } from "@mtg-tool/shared";
import { useEffect, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { collectionDeckHash, namedCollectionHash } from "../navigation.js";
import { binderColor } from "../shared/binder-color.js";
import { loadBinderPresentation } from "../shared/binder-presentation.js";
import { formatMoney } from "../shared/formatting.js";
import { BreakdownChange, CollectionBreakdown, counted, toCents, usd } from "./collection-breakdown.js";
import { loadCollectionOverviewBox, saveCollectionOverviewBox } from "./collection-display-preferences.js";
import { ValueTrend } from "./value-trend.js";
import "./collection-overview-box.css";

type Binder = {
  collectionId: string;
  displayName: string;
  accentColor: string | null;
  totalQuantity: number;
  currentValue: { state: "known"; amount: string } | { state: "unknown" };
};
type Breakdown = Extract<NamedCollectionOverviewBreakdown, { state: "available" }>;

/** Total value, share per binder and, on Breakdown, the breakdown and registered decks of the whole collection. */
export function CollectionOverviewBox({
  binders,
  active,
  hideValues,
  onSelectNamed,
}: {
  binders: Binder[];
  /** False while the tab is hidden or the local service is down; no reads then. */
  active: boolean;
  hideValues: boolean;
  onSelectNamed: (collectionId: string) => void;
}) {
  const [preferences, setPreferences] = useState(loadCollectionOverviewBox);
  const [breakdown, setBreakdown] = useState<Breakdown>();
  const [failed, setFailed] = useState(false);
  const [loading, setLoading] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const { expanded } = preferences;

  // Re-read with every refreshed binder list, so both halves describe the same cards.
  // biome-ignore lint/correctness/useExhaustiveDependencies: binders and attempt are re-read triggers
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    setLoading(true);
    void (async () => {
      try {
        const raw = await readApiJson("/api/collection/named/overview-breakdown", { signal: controller.signal });
        const body = parseWire(namedCollectionOverviewBreakdownSchema, raw);
        if (controller.signal.aborted) return;
        setBreakdown(body.state === "available" ? body : undefined);
        setFailed(body.state !== "available");
      } catch {
        if (controller.signal.aborted) return;
        setBreakdown(undefined);
        setFailed(true);
      }
      setLoading(false);
    })();
    return () => controller.abort();
  }, [active, binders, attempt]);

  const save = (change: Partial<typeof preferences>) => {
    const next = { ...preferences, ...change };
    setPreferences(next);
    saveCollectionOverviewBox(next);
  };

  const rows = binders.map((binder) => ({
    id: binder.collectionId,
    name: binder.displayName,
    color: binderColor(binder.collectionId, binder.accentColor ?? loadBinderPresentation(binder.collectionId)?.color),
    quantity: binder.totalQuantity,
    cents: binder.currentValue.state === "known" ? toCents(binder.currentValue.amount) : null,
  }));
  const quantity = rows.reduce((sum, row) => sum + row.quantity, 0);
  const cents = rows.reduce((sum, row) => sum + (row.cents ?? 0), 0);
  const priced = rows.some((row) => row.cents !== null);
  const amount = (row: (typeof rows)[number]) =>
    hideValues
      ? row.quantity.toLocaleString()
      : row.quantity === 0
        ? null
        : row.cents === null
          ? "No price"
          : usd(row.cents);
  const link = (id: string) => ({
    href: namedCollectionHash(id),
    onClick: (event: React.MouseEvent) => {
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      event.preventDefault();
      onSelectNamed(id);
    },
  });

  return (
    <section className="collection-overview-panel" aria-label="Overview">
      <div className="collection-overview-panel__top">
        {!hideValues && <strong>{priced ? usd(cents) : "Unknown"}</strong>}
        <span className="collection-overview-panel__muted">
          {counted(quantity, "card")} in {counted(rows.length, "binder")}
        </span>
        <BreakdownChange weekChange={breakdown?.weekChange} hideValues={hideValues} />
      </div>
      {/* The legend carries the same links for keyboard and screen readers. */}
      <div className="collection-overview-panel__bar" aria-hidden="true">
        {rows.map((row) => (
          <a
            key={row.id}
            {...link(row.id)}
            tabIndex={-1}
            title={amount(row) === null ? row.name : `${row.name} ${amount(row)}`}
            style={{ flexGrow: hideValues || cents === 0 ? row.quantity : (row.cents ?? 0), background: row.color }}
          />
        ))}
      </div>
      <div className="collection-overview-panel__legend-row">
        <ul className="collection-overview-panel__legend">
          {rows.map((row) => (
            <li key={row.id}>
              <a {...link(row.id)}>
                <i style={{ background: row.color }} />
                {row.name}
                {amount(row) !== null && (
                  <>
                    {" "}
                    <span className="collection-overview-panel__muted">{amount(row)}</span>
                  </>
                )}
              </a>
            </li>
          ))}
        </ul>
        <button
          type="button"
          className="collection-overview-panel__toggle"
          aria-expanded={expanded}
          aria-controls="collection-overview-more"
          onClick={() => save({ expanded: !expanded })}
        >
          Breakdown
        </button>
      </div>
      <div id="collection-overview-more" className="collection-overview-panel__more" hidden={!expanded}>
        {!expanded ? null : (
          <>
            <ValueTrend hideValues={hideValues} active={active} />
            <CollectionBreakdown
              breakdown={breakdown}
              failed={failed}
              loading={loading}
              hideValues={hideValues}
              by={preferences.breakdownBy}
              onBy={(next) => save({ breakdownBy: next })}
              onRetry={() => setAttempt((value) => value + 1)}
            />
            {breakdown && breakdown.registeredDecks.length > 0 && (
              <div className="collection-overview-panel__decks">
                <h3>{counted(breakdown.registeredDecks.length, "deck")} registered from your binders</h3>
                <ul>
                  {breakdown.registeredDecks.map((deck) => (
                    <li key={deck.deckId}>
                      <a href={collectionDeckHash(deck.deckId)}>{deck.title}</a>
                      <span className="collection-overview-panel__muted">
                        {deck.binders
                          .map((binder) => `${binder.displayName} ${binder.quantity.toLocaleString()}`)
                          .join(", ")}
                      </span>
                      {!hideValues && <span>{deck.value === null ? "Unknown" : formatMoney(deck.value, "USD")}</span>}
                    </li>
                  ))}
                </ul>
              </div>
            )}
          </>
        )}
      </div>
    </section>
  );
}
