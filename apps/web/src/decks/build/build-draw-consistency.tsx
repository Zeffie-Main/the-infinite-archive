import type { DeckDrawConsistency } from "@mtg-tool/shared";
import { useEffect, useId, useState } from "react";
import { readApiJson } from "../../api/client.js";
import { StatsBoxHeader } from "./build-bracket.js";

const probability = new Intl.NumberFormat("en", { style: "percent", maximumFractionDigits: 1 });
const average = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

export function DrawConsistencyPanel({ deckId, versionId }: { deckId: string; versionId: string }) {
  const id = useId();
  const [result, setResult] = useState<DeckDrawConsistency>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    void readApiJson<DeckDrawConsistency>(`/api/decks/${encodeURIComponent(deckId)}/draw-consistency`, {
      params: { versionId },
      signal,
    }).then(
      (value) => {
        if (!signal.aborted) setResult(value);
      },
      () => {
        if (!signal.aborted) setResult(undefined);
      },
    );
    return () => controller.abort();
  }, [deckId, versionId]);

  if (result?.state !== "known") return null;
  const rows = [
    ["2–4 lands in opener", result.keepableOpener, probability],
    ["3 lands by turn 3", result.threeLandsByTurnThree, probability],
    ["Ramp by turn 3", result.rampByTurnThree, probability],
    ["Two ramp by turn 3", result.twoRampByTurnThree, probability],
    ["Lands for commander's mana value by its turn", result.commanderOnCurve, probability],
    ["Average lands in opener", result.averageLandsInOpener, average],
  ] as const;
  const values = rows.flatMap(([label, value, format]) =>
    value === undefined ? [] : [{ label, text: format.format(value) }],
  );
  if (!values.length) return null;
  return (
    <section className="build-stats-panel" aria-labelledby={id}>
      <StatsBoxHeader id={id} title="Draw consistency" subtitle={`${result.assumptions.join(" · ")}.`} />
      <ul>
        {values.map(({ label, text }) => (
          <li key={label}>
            {label} <strong>{text}</strong>
          </li>
        ))}
      </ul>
    </section>
  );
}
