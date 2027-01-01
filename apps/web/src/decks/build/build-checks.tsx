import type { DeckEntry, DeckKitAnalyzeResult, DeckKitGap, SocialPolicy } from "@mtg-tool/shared";
import { useEffect, useId, useState } from "react";
import { readApiJson } from "../../api/client.js";
import { isDeckStatsEntry } from "../deck-stats.js";
import { BuildTableFit } from "./build-table-fit.js";
import { CardName } from "./build-bracket.js";

type ChecksTarget = {
  deckId: string;
  versionId: string;
  entries: readonly DeckEntry[];
  policy: SocialPolicy;
  legacy?: readonly string[];
  onSavePolicy: (policy: SocialPolicy) => Promise<string>;
};

export function BuildChecks(target: ChecksTarget) {
  const [expanded, setExpanded] = useState(false);
  const [result, setResult] = useState<DeckKitAnalyzeResult | "error">();
  const id = useId();

  useEffect(() => {
    setResult(undefined);
    const controller = new AbortController();
    const { signal } = controller;
    void readApiJson<DeckKitAnalyzeResult>(`/api/decks/${encodeURIComponent(target.deckId)}/checks`, {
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

  return (
    <div className="build-checks">
      <button
        type="button"
        className="build-panel-toggle"
        aria-controls={id}
        aria-expanded={expanded}
        onClick={() => setExpanded(!expanded)}
      >
        <span className="build-panel-title">Checks</span>
        <span className="build-panel-headline">{headline(result)}</span>
      </button>
      <div id={id} className="build-panel-body" hidden={!expanded}>
        <ChecksResult {...target} result={result} />
        <BuildTableFit {...target} />
      </div>
    </div>
  );
}

function headline(result: DeckKitAnalyzeResult | "error" | undefined): string {
  if (!result) return "checking…";
  if (result === "error") return "unavailable";
  if (result.status === "missing-card-cache") return "unavailable · card data missing";
  if (result.status === "unsupported-profile") return "unavailable · Commander only";
  if (result.status === "ambiguous-card") return `ambiguous · ${result.cards.length} unknown`;
  const { precon } = result.analysis;
  return [
    precon.status,
    precon.failing.length > 0 ? `${precon.failing.length} failing` : "",
    precon.unknown.length > 0 ? `${precon.unknown.length} unknown` : "",
    precon.unreviewed.length > 0 ? `${precon.unreviewed.length} unreviewed` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}

function ChecksResult({ result, entries }: ChecksTarget & { result: DeckKitAnalyzeResult | "error" | undefined }) {
  if (!result) return <p aria-live="polite">Loading checks…</p>;
  if (result === "error") return <p aria-live="polite">Checks could not be loaded.</p>;
  if (result.status === "missing-card-cache") {
    return (
      <p aria-live="polite">
        Checks unavailable: deck-kit card data not found. Run <code>node kit.mjs fetch</code> in packages/deck-kit and
        copy data/cards.json to the app's deck-kit data folder.
      </p>
    );
  }
  if (result.status === "unsupported-profile") {
    return <p aria-live="polite">Checks are available for Commander decks only.</p>;
  }
  if (result.status === "ambiguous-card") {
    return (
      <>
        <p aria-live="polite">Checks unavailable: ambiguous card names in the deck-kit card data.</p>
        <FindingCards names={result.cards.map(({ name }) => name)} entries={entries} />
      </>
    );
  }

  const { analysis, pins } = result;
  const { precon, unknownNames } = analysis;
  const gaps = analysis.gaps ?? [];
  const gapCounts = countGapsByKind(gaps);
  const activeEntries = entries.filter(isDeckStatsEntry);
  return (
    <>
      <p aria-live="polite">Precon tuning: {precon.status}</p>
      <ul role="list">
        {precon.metrics.map((metric) => (
          <li key={metric.key}>
            {metric.label}: {metric.value ?? "Unknown"} · {metric.status}
            {metric.note && <div>{metric.note}</div>}
          </li>
        ))}
      </ul>
      <dl>
        <dt>Failing</dt>
        <dd>{precon.failing.join(", ") || "None"}</dd>
        <dt>Unknown</dt>
        <dd>
          {precon.unknown.length ? (
            <ul role="list">
              {precon.unknown.map((finding) => (
                <li key={finding}>
                  {unknownNames.length && finding === `unrecognised cards: ${unknownNames.join(", ")}` ? (
                    <>
                      Unrecognised cards
                      <FindingCards names={unknownNames} entries={activeEntries} />
                    </>
                  ) : (
                    finding
                  )}
                </li>
              ))}
            </ul>
          ) : (
            "None"
          )}
        </dd>
        <dt>Unreviewed</dt>
        <dd>{precon.unreviewed.join(", ") || "None"}</dd>
      </dl>
      <div>
        <h3>Data gaps</h3>
        {gaps.length ? (
          <>
            <p>
              {gaps.length} {gaps.length === 1 ? "gap" : "gaps"} across {gapCounts.length}{" "}
              {gapCounts.length === 1 ? "kind" : "kinds"}
            </p>
            <ul role="list">
              {gapCounts.map(([kind, count]) => (
                <li key={kind}>
                  {kind}: {count}
                </li>
              ))}
            </ul>
            <ul role="list">
              {gaps.map((gap) => (
                <li key={JSON.stringify([gap.kind, gap.name, gap.reason, gap.source])}>
                  {gap.name} · {gap.reason} ({gap.source})
                </li>
              ))}
            </ul>
          </>
        ) : (
          <p>None</p>
        )}
      </div>
      <details>
        <summary>Provenance</summary>
        <dl>
          <dt>Kit library SHA</dt>
          <dd>
            <code>{pins.kit.libSha256}</code>
          </dd>
          <dt>Card data SHA</dt>
          <dd>
            <code>{pins.cardData.sha256}</code>
          </dd>
          <dt>Profile</dt>
          <dd>
            {pins.profile.id} · {pins.profile.version ?? "Unknown version"}
          </dd>
        </dl>
      </details>
    </>
  );
}

function countGapsByKind(gaps: readonly DeckKitGap[]): [string, number][] {
  const counts = new Map<string, number>();
  for (const gap of gaps) counts.set(gap.kind, (counts.get(gap.kind) ?? 0) + 1);
  return [...counts.entries()].sort(([left], [right]) => left.localeCompare(right));
}

function FindingCards({ names, entries }: { names: readonly string[]; entries: readonly DeckEntry[] }) {
  return (
    <ul role="list">
      {names.map((name) => (
        <li key={name}>
          <CardName name={name} entries={entries} />
        </li>
      ))}
    </ul>
  );
}
