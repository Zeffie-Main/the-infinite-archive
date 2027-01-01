import type { DeckKitManaColor, DeckManaPips } from "@mtg-tool/shared";
import { useEffect, useId, useState } from "react";
import { readApiJson } from "../../api/client.js";
import { MANA_COLOR_NAMES, MANA_ORDER } from "../../mana-symbols.js";
import { StatsBoxHeader } from "./build-bracket.js";

const colorOrder = MANA_ORDER.filter((color): color is DeckKitManaColor => color !== "C");
const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;

export function ManaPipsPanel({ deckId, versionId }: { deckId: string; versionId: string }) {
  const id = useId();
  const [result, setResult] = useState<DeckManaPips>();
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    setResult(undefined);
    void readApiJson<DeckManaPips>(`/api/decks/${encodeURIComponent(deckId)}/mana-pips`, {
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
  const rows: { label: string; value: string }[] = colorOrder.flatMap((color) => {
    const pips = result.pips[color];
    const sources = result.sources?.[color];
    if (pips === 0 && !sources) return [];
    return [
      {
        label: MANA_COLOR_NAMES[color],
        value: [plural(pips, "pip"), ...(sources === undefined ? [] : [plural(sources, "source")])].join(" · "),
      },
    ];
  });
  for (const { colors, count } of result.hybridPips)
    rows.push({ label: `Hybrid ${colors}`, value: plural(count, "pip") });
  for (const color of colorOrder) {
    const count = result.phyrexianPips[color];
    if (count > 0) rows.push({ label: `Phyrexian ${MANA_COLOR_NAMES[color]}`, value: plural(count, "pip") });
  }
  const { untapped, tapped, conditional, unknown } = result.lands;
  const lands = untapped + tapped + conditional + unknown;
  if (!rows.length && lands === 0) return null;
  return (
    <section className="build-stats-panel" aria-labelledby={id}>
      <StatsBoxHeader
        id={id}
        title="Mana pips and sources"
        subtitle="Colored pips in costs next to the lands and rocks that produce them."
      />
      {rows.length > 0 && (
        <ul>
          {rows.map(({ label, value }) => (
            <li key={label}>
              {label} <strong>{value}</strong>
            </li>
          ))}
        </ul>
      )}
      {lands > 0 && (
        <p>
          Lands: {untapped} untapped · {tapped} tapped
          {conditional > 0 ? ` · ${conditional} conditional` : ""}
          {unknown > 0 ? ` · ${unknown} unresolved` : ""}
        </p>
      )}
      {result.notCounted.count > 0 && (
        <details>
          <summary>{plural(result.notCounted.count, "card")} not counted</summary>
          <ul>
            {result.notCounted.names.map((name) => (
              <li key={name}>{name}</li>
            ))}
          </ul>
        </details>
      )}
    </section>
  );
}
