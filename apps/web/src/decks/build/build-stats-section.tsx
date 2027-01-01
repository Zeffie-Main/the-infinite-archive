import type { DeckDocument, DeckEntry } from "@mtg-tool/shared";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import {
  DeckStatsColors,
  DeckStatsCurve,
  DeckStatsTypes,
  StatsBars,
  type StatFocusControl,
} from "../deck-stats-strip.js";
import { computeDeckStats, curveCap, type DeckStats, isDeckStatsEntry } from "../deck-stats.js";
import { visibleImagesSettled } from "../image-preload.js";
import type { DeckWorkspace } from "../use-deck-workspace.js";
import { deckPricePresentation } from "../validation.js";
import {
  BRACKET_PANEL_ID,
  BRACKET_TITLE_ID,
  BracketStatsPanels,
  StatsBoxHeader,
  useBracketRequest,
  useBracketResult,
} from "./build-bracket.js";
import { DrawConsistencyPanel } from "./build-draw-consistency.js";
import { ManaPipsPanel } from "./build-mana-pips.js";
import { ManaStatsPanel, useManaResult } from "./build-mana.js";
import { jumpToSection, STATS_SECTION_ID } from "./build-tabs.js";

type Facts = DeckWorkspace["factsByEntry"];

/** Median card mana value of the nonland cards, or undefined when it lands in the open-ended last bucket. */
export function curveMedian(curve: readonly number[]): number | undefined {
  const total = curve.reduce((sum, count) => sum + count, 0);
  if (total === 0) return undefined;
  // The value at a 1-based rank among the cards sorted by mana value.
  const valueAt = (rank: number) => {
    let seen = 0;
    for (const [value, count] of curve.entries()) {
      seen += count;
      if (seen >= rank) return value;
    }
    return undefined;
  };
  const low = valueAt(Math.ceil(total / 2));
  const high = valueAt(Math.floor(total / 2) + 1);
  if (low === undefined || high === undefined || low >= curveCap || high >= curveCap) return undefined;
  return (low + high) / 2;
}

/** The creature subtypes the deck leans on, as a share of its creature cards, most common first. */
export function creatureLean(
  entries: readonly DeckEntry[],
  facts: Facts,
  limit = 3,
): { name: string; percent: number }[] {
  const subtypes = new Map<string, number>();
  let creatures = 0;
  for (const entry of entries) {
    const fact = facts.get(entry.entryId);
    if (!isDeckStatsEntry(entry) || fact?.type.state !== "known" || typeof fact.type.value !== "string") continue;
    const [front = ""] = fact.type.value.split(" // ");
    const [types = "", rest = ""] = front.split(" — ");
    if (!/\bCreature\b/.test(types)) continue;
    creatures += entry.quantity;
    for (const name of new Set(rest.split(/\s+/).filter(Boolean)))
      subtypes.set(name, (subtypes.get(name) ?? 0) + entry.quantity);
  }
  return [...subtypes]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, limit)
    .map(([name, count]) => ({ name, percent: Math.round((count / creatures) * 100) }));
}

function SummaryPanel({ stats }: { stats: DeckStats }) {
  // D127: lands and the average need every card's facts; a partial count would be a guess.
  const complete = stats.unknown === 0;
  const lands = stats.types.Land;
  const parts = [
    `${stats.total} ${stats.total === 1 ? "card" : "cards"}`,
    ...(complete && stats.averageManaValue !== null ? [`${stats.averageManaValue.toFixed(2)} average mana value`] : []),
    ...(complete ? [`${lands} ${lands === 1 ? "land" : "lands"}`, `${stats.total - lands} spells`] : []),
  ];
  return (
    <section className="build-stats-panel" aria-labelledby="build-stats-summary-title">
      <h2 id="build-stats-summary-title">Summary</h2>
      <p>{parts.join(" · ")}</p>
    </section>
  );
}

/** These panels read their API results from the saved revision. */
function SavedPanels({
  deckId,
  versionId,
  entries,
  writeToken,
  storedBracket,
}: {
  deckId: string;
  versionId: string;
  entries: readonly DeckEntry[];
  writeToken: string;
  storedBracket?: NonNullable<DeckDocument["checks"]>["bracket"];
}) {
  const bracket = useBracketResult(deckId, versionId, writeToken, true, storedBracket);
  const mana = useManaResult({ deckId, versionId });
  useBracketRequest(() => jumpToSection(BRACKET_PANEL_ID, BRACKET_TITLE_ID));
  return (
    <>
      <BracketStatsPanels result={bracket} entries={entries} />
      <ManaStatsPanel result={mana} />
      <ManaPipsPanel deckId={deckId} versionId={versionId} />
      <DrawConsistencyPanel deckId={deckId} versionId={versionId} />
    </>
  );
}

export function BuildStatsSection({
  workspace,
  control,
  checks,
}: {
  workspace: DeckWorkspace;
  control: StatFocusControl;
  checks?: ReactNode;
}) {
  const [panelsReady, setPanelsReady] = useState(false);
  useEffect(() => {
    let cancelled = false;
    const ready = async () => {
      await visibleImagesSettled(".build-workspace img");
      if (!cancelled) setPanelsReady(true);
    };
    if (window.requestIdleCallback) {
      const id = window.requestIdleCallback(() => void ready(), { timeout: 250 });
      return () => {
        cancelled = true;
        window.cancelIdleCallback(id);
      };
    }
    const id = window.setTimeout(() => void ready(), 0);
    return () => {
      cancelled = true;
      window.clearTimeout(id);
    };
  }, []);
  const { displayedDocument, factsByEntry, savedDocument, statsFactsStatus, catalogFacts, saveState } = workspace;
  // #1674: bracket, mana, draw odds and price are facts of the saved revision; the displayed draft may differ.
  const unsaved = saveState === "unsaved" || saveState === "failed";
  const entries = displayedDocument?.version.entries;
  const stats = useMemo(() => computeDeckStats(entries ?? [], factsByEntry), [entries, factsByEntry]);
  const lean = useMemo(
    () => (stats.unknown === 0 ? creatureLean(entries ?? [], factsByEntry) : []),
    [entries, factsByEntry, stats],
  );

  const hasFacts = stats.total > stats.unknown;
  const median = hasFacts && stats.unknown === 0 ? curveMedian(stats.curve) : undefined;
  // Same version rule as the header: a price from another saved version is never shown.
  const price =
    catalogFacts && displayedDocument && catalogFacts.versionId === displayedDocument.version.versionId
      ? catalogFacts.priceSummary
      : undefined;

  return (
    <section id={STATS_SECTION_ID} className="build-stats-section" aria-labelledby="build-stats-title" tabIndex={-1}>
      <h2 id="build-stats-title">Stats</h2>
      {stats.total === 0 ? (
        <p className="build-stats-empty">No cards yet. Stats show as you add cards.</p>
      ) : (
        <div className="deck-stats build-stats-panels">
          {panelsReady && savedDocument && !unsaved && (
            <SavedPanels
              key={`${savedDocument.deckId}:${savedDocument.version.versionId}`}
              deckId={savedDocument.deckId}
              versionId={savedDocument.version.versionId}
              entries={savedDocument.version.entries}
              writeToken={workspace.writeToken}
              storedBracket={savedDocument.checks?.bracket}
            />
          )}
          {panelsReady && savedDocument && unsaved && (
            <section className="build-stats-panel" aria-labelledby="build-stats-saved-title">
              <h2 id="build-stats-saved-title">Saved revision {savedDocument.version.revision}</h2>
              <p>Bracket, mana, draw odds and price describe the saved revision. Save to update them.</p>
            </section>
          )}
          {hasFacts && <SummaryPanel stats={stats} />}
          {hasFacts && (
            <section className="build-stats-panel">
              <DeckStatsCurve stats={stats} control={control} />
              {median !== undefined && <p className="deck-stats-average">Median mana value {median}</p>}
            </section>
          )}
          {hasFacts && (
            <section className="build-stats-panel">
              <DeckStatsColors stats={stats} control={control} />
            </section>
          )}
          {hasFacts && (
            <section className="build-stats-panel">
              <DeckStatsTypes stats={stats} control={control} />
            </section>
          )}
          {lean.length > 0 && (
            <section className="build-stats-panel" aria-labelledby="build-stats-lean-title">
              <StatsBoxHeader
                id="build-stats-lean-title"
                title="Creature lean"
                subtitle="The creature types you run most."
              />
              <StatsBars
                label="Creature lean"
                rows={lean.map(({ name, percent }, index) => ({
                  key: name,
                  name,
                  value: percent,
                  unit: "%",
                  className: `deck-stats-type--${index}`,
                }))}
              />
            </section>
          )}
          {!unsaved && price?.state === "complete" && (
            <section className="build-stats-panel" aria-labelledby="build-stats-price-title">
              <StatsBoxHeader id="build-stats-price-title" title="Price" subtitle="What the cards cost today." />
              <p>{deckPricePresentation(price).label}</p>
            </section>
          )}
        </div>
      )}
      <div className="build-stats-status" role="status">
        {statsFactsStatus === "updating" && <p>Updating catalog facts…</p>}
        {statsFactsStatus === "stale" && <p>Could not load card facts.</p>}
      </div>
      {panelsReady && checks}
    </section>
  );
}
