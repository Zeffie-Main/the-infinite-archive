import type { DeckKitManaColor, DeckKitManaLedger, DeckKitManaResult } from "@mtg-tool/shared";
import { useEffect, useId, useState } from "react";
import { readApiJson } from "../../api/client.js";
import { MANA_COLOR_NAMES, MANA_ORDER } from "../../mana-symbols.js";
import { StatsBars } from "../deck-stats-strip.js";
import { StatsBoxHeader } from "./build-bracket.js";

type ManaTarget = { deckId: string; versionId: string };
const percent = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });

export function useManaResult(target: ManaTarget) {
  const [result, setResult] = useState<DeckKitManaResult | "error">();
  useEffect(() => {
    setResult(undefined);
    const controller = new AbortController();
    const { signal } = controller;
    void readApiJson<DeckKitManaResult>(`/api/decks/${encodeURIComponent(target.deckId)}/mana`, {
      params: { versionId: target.versionId },
      signal,
    }).then(
      (response) => {
        if (!signal.aborted) setResult(response);
      },
      () => {
        if (!signal.aborted) setResult("error");
      },
    );
    return () => controller.abort();
  }, [target.deckId, target.versionId]);
  return result;
}

/** The Stats section's Mana panel: the same ledger as the sidebar, and only once it is complete (D127). */
export function ManaStatsPanel({ result }: { result: DeckKitManaResult | "error" | undefined }) {
  const id = useId();
  if (!result || result === "error" || result.status !== "ok") return null;
  const { ledger } = result;
  if (ledger.unknownNames.length > 0 || ledger.unclassifiedSources.length > 0) return null;
  if (!MANA_ORDER.some((color) => color !== "C" && ledger.colors[color as DeckKitManaColor])) return null;
  return (
    <section className="build-stats-panel build-mana" aria-labelledby={id}>
      <StatsBoxHeader id={id} title="Mana" subtitle="Whether your colors arrive on time." />
      <ManaLedger ledger={ledger} />
    </section>
  );
}

export function BuildMana(target: ManaTarget) {
  const [expanded, setExpanded] = useState(false);
  const result = useManaResult(target);
  const id = useId();

  return (
    <div className="build-mana">
      <button
        type="button"
        className="build-panel-toggle"
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="build-panel-title">Mana</span>
        <span className="build-panel-headline">{headline(result)}</span>
      </button>
      <div id={id} className="build-panel-body" hidden={!expanded}>
        <ManaResult result={result} />
      </div>
    </div>
  );
}

// D127: the headline states a firm verdict, or nothing when the kit cannot produce one.
function headline(result: DeckKitManaResult | "error" | undefined): string {
  if (!result) return "checking…";
  if (result === "error" || result.status !== "ok") return "";
  const { ledger } = result;
  if (ledger.unknownNames.length > 0 || ledger.unclassifiedSources.length > 0) return "";
  const colors = MANA_ORDER.filter((color): color is DeckKitManaColor => color !== "C");
  const demands = colors.some((color) => ledger.by_cast_turn[color]);
  const short = colors.filter((color) => {
    const turns = ledger.by_cast_turn[color];
    return turns && ([1, 2] as const).some((need) => turns[need] && turns[need].on_time < turns[need].checked);
  }).length;
  return short > 0
    ? `${short} ${short === 1 ? "color" : "colors"} short`
    : demands
      ? "coverage on target"
      : "no modeled demand";
}

function ManaResult({ result }: { result: DeckKitManaResult | "error" | undefined }) {
  if (!result) return <p role="status">Loading mana…</p>;
  if (result === "error" || result.status === "missing-card-cache" || result.status === "ambiguous-card")
    return <p role="status">Mana could not be loaded.</p>;
  if (result.status === "unsupported-profile") return <p role="status">Mana is available for Commander decks only.</p>;
  return <ManaLedger ledger={result.ledger} />;
}

function ManaLedger({ ledger }: { ledger: DeckKitManaLedger }) {
  const incomplete = ledger.unknownNames.length > 0 || ledger.unclassifiedSources.length > 0;
  const colors = MANA_ORDER.filter((color): color is DeckKitManaColor => color !== "C" && !!ledger.colors[color]);
  if (!colors.length) return <p>No colored mana to show.</p>;

  const rows = colors.map((color) => {
    const bucket = ledger.colors[color];
    const sources = bucket ? bucket.landSources + bucket.early.reduce((count, card) => count + card.quantity, 0) : 0;
    const turns = Object.values(ledger.by_cast_turn[color] ?? {});
    const checked = turns.reduce((count, demand) => count + demand.checked, 0);
    const onTime = turns.reduce((count, demand) => count + demand.on_time, 0);
    const known = !incomplete && checked > 0;
    return {
      key: color,
      name: MANA_COLOR_NAMES[color],
      value: sources,
      note: `${sources === 1 ? "source" : "sources"}${known ? ` · ${onTime} of ${checked} on time` : ""}`,
      className: `deck-stats-color--${color}`,
    };
  });

  return (
    <>
      <p>Coverage target: {percent.format(ledger.target)} on time.</p>
      {/* D127: on-time coverage is unknown while the ledger is incomplete, so no chart. */}
      {incomplete ? (
        <ul>
          {rows.map((row) => (
            <li key={row.key}>
              {row.name}: {row.value} {row.value === 1 ? "source" : "sources"}
            </li>
          ))}
        </ul>
      ) : (
        <StatsBars label="Mana coverage" rows={rows} />
      )}
    </>
  );
}
