import type {
  DeckDocument,
  DeckEntry,
  DeckKitBracket,
  DeckKitBracketCombo,
  DeckKitBracketResult,
  DeckKitBracketRule,
  DeckKitWinTurn,
} from "@mtg-tool/shared";
import { Fragment, useEffect, useRef, useState } from "react";
import { writeApiJson } from "../../api/client.js";
import { readSpellbookRefreshPreference } from "../../spellbook-refresh-preference.js";
import { isDeckStatsEntry } from "../deck-stats.js";
import { focusDeckEntryRow } from "../legality.js";

const WIN_TURN_RANGES = [
  { bracket: 1, label: "10+" },
  { bracket: 2, label: "8–10" },
  { bracket: 3, label: "6–8" },
  { bracket: 4, label: "4–6" },
  { bracket: 5, label: "under 4" },
] as const;

type StoredBracket = NonNullable<DeckDocument["checks"]>["bracket"];

type BracketRead = {
  controller: AbortController;
  listeners: Set<(result: DeckKitBracketResult | "error") => void>;
  result?: DeckKitBracketResult | "error";
};
const bracketReads = new Map<string, BracketRead>();

export function useBracketResult(
  deckId: string,
  versionId: string,
  writeToken = "",
  enabled = true,
  storedBracket?: StoredBracket,
) {
  const key = JSON.stringify([deckId, versionId, writeToken]);
  const [state, setState] = useState<{ key: string; result: DeckKitBracketResult | "error" }>();
  const shouldRefresh = !storedBracket || storedBracket.identityStale === true;
  useEffect(() => {
    if (!enabled || !shouldRefresh || !writeToken) return;
    let entry = bracketReads.get(key);
    if (!entry) {
      entry = { controller: new AbortController(), listeners: new Set() };
      bracketReads.set(key, entry);
      const current = entry;
      const { signal } = current.controller;
      const path = `/api/decks/${encodeURIComponent(deckId)}/bracket`;
      const publish = (result: DeckKitBracketResult | "error") => {
        if (signal.aborted) return;
        current.result = result;
        for (const listener of current.listeners) listener(result);
      };
      void writeApiJson<DeckKitBracketResult>(`${path}/refresh`, {
        method: "POST",
        body: { versionId, refreshSpellbook: readSpellbookRefreshPreference() },
        writeToken,
        signal,
      }).then(
        (result) => {
          if (!storedBracket || result.status === "ok") publish(result);
        },
        () => {
          if (!storedBracket) publish("error");
        },
      );
    }
    const current = entry;
    const listener = (result: DeckKitBracketResult | "error") => setState({ key, result });
    current.listeners.add(listener);
    if (current.result !== undefined) listener(current.result);
    return () => {
      current.listeners.delete(listener);
      queueMicrotask(() => {
        if (current.listeners.size === 0 && bracketReads.get(key) === current) {
          bracketReads.delete(key);
          current.controller.abort();
        }
      });
    };
  }, [deckId, versionId, writeToken, enabled, key, shouldRefresh]);
  return enabled
    ? storedBracket && !storedBracket.identityStale
      ? storedBracket
      : state?.key === key
        ? state.result
        : (storedBracket ?? undefined)
    : undefined;
}

function firmBracket(bracket: DeckKitBracket): number {
  return bracket.firm?.bracket ?? bracket.low;
}

/** The one firm bracket number, or none when the kit has not produced one (D127). */
export function bracketNumber(result: DeckKitBracketResult | "error" | undefined): number | undefined {
  return result && result !== "error" && result.status === "ok" ? firmBracket(result.bracket) : undefined;
}

/** The one firm bracket, or empty when the kit has not produced one (D127). */
export function bracketLabel(result: DeckKitBracketResult | "error" | undefined): string {
  const number = bracketNumber(result);
  return number === undefined ? "" : `Bracket ${number}`;
}

/** Firm win turn for the popover; absent when the kit gave none (D127). */
export function bracketWinTurn(result: DeckKitBracketResult | "error" | undefined): number | undefined {
  return result && result !== "error" && result.status === "ok" ? result.bracket.winTurn?.turn : undefined;
}

const SHOW_BRACKET_EVENT = "build-bracket-show";
let showPending = false;

/**
 * Where the bracket popover's "View full analysis" link lands: the Bracket panel in the Build Stats section
 * (`BuildStatsSection` scrolls to it and focuses it). Call it after Build mode is on; a section that mounts later
 * picks the request up.
 */
export function showBracketAnalysis() {
  showPending = true;
  window.dispatchEvent(new Event(SHOW_BRACKET_EVENT));
}

/** Runs `show` for a pending or later `showBracketAnalysis` request. */
export function useBracketRequest(show: () => void) {
  const latest = useRef(show);
  latest.current = show;
  useEffect(() => {
    const run = () => {
      if (!showPending) return;
      showPending = false;
      latest.current();
    };
    run();
    window.addEventListener(SHOW_BRACKET_EVENT, run);
    return () => window.removeEventListener(SHOW_BRACKET_EVENT, run);
  }, []);
}

function EstimateResult({ result }: { result: DeckKitBracketResult | "error" | undefined }) {
  if (!result) return <p role="status">Loading bracket…</p>;
  if (result !== "error" && result.status === "unsupported-profile")
    return <p role="status">Bracket is available for Commander decks only.</p>;
  return <p role="status">Bracket could not be loaded.</p>;
}

function floorRule(bracket: DeckKitBracket, id: string): DeckKitBracketRule | undefined {
  const rules = bracket.levels
    .filter((level) => level.number <= 3)
    .flatMap((level) => level.rules.filter((rule) => rule.id === id));
  return rules.find((rule) => rule.status === "flagged") ?? rules.find((rule) => rule.status !== "unknown");
}

export function CardName({ name, entries }: { name: string; entries: readonly DeckEntry[] }) {
  const entry = entries.filter(isDeckStatsEntry).find((candidate) => candidate.name === name);
  return entry ? (
    <button type="button" className="build-name-link" onClick={() => focusDeckEntryRow(entry.entryId)}>
      {name}
    </button>
  ) : (
    <>{name}</>
  );
}

/** The cards of one combo and what it does, in plain words (#2425). */
function ComboRow({ combo, entries }: { combo: DeckKitBracketCombo; entries: readonly DeckEntry[] }) {
  return (
    <li>
      {combo.cards.map((name, index) => (
        <Fragment key={name}>
          {index > 0 && " + "}
          <CardName name={name} entries={entries} />
        </Fragment>
      ))}
      {combo.result && `: ${combo.result}`}
      {combo.needsMore && " (needs one more card)"}
    </li>
  );
}

function componentCount(winTurn: DeckKitWinTurn | undefined, signal: string): number | undefined {
  if (!winTurn) return undefined;
  const component = winTurn.components.find((candidate) => candidate.signal === signal);
  if (!component) return 0;
  const count = /^(\d+)/.exec(component.detail);
  return count ? Number(count[1]) : undefined;
}

/** Counts the bracket rests on, with the kit's names for the cards behind each. A count the analysis cannot give firmly is left out, never shown as 0 (D127). */
export function bracketBreakdown(
  result: DeckKitBracketResult | "error" | undefined,
): [label: string, count: number, names?: string[]][] {
  if (!result || result === "error" || result.status !== "ok") return [];
  const { bracket } = result;
  const rows: [string, number | undefined, string[]?][] = [];
  const gameChangers = floorRule(bracket, "game_changers");
  rows.push([
    "Game Changers",
    gameChangers && gameChangers.status !== "unknown"
      ? (bracket.gameChangers ?? []).reduce((total, card) => total + card.quantity, 0)
      : undefined,
    bracket.gameChangers?.map((card) => card.name) ?? [],
  ]);
  rows.push(["Tutors", componentCount(bracket.winTurn, "tutors"), bracket.countCards?.tutors]);
  rows.push(["Fast mana", componentCount(bracket.winTurn, "fast mana"), bracket.countCards?.fastMana]);
  rows.push(["Mass land denial", bracket.massLandDenialCount, bracket.countCards?.massLandDenial]);
  rows.push(["Combos", bracket.combos?.length ?? bracket.twoCardComboCount, bracket.countCards?.combos]);
  rows.push(["Extra turns", bracket.extraTurnCount, bracket.countCards?.extraTurns]);
  return rows.flatMap(([label, count, names]) =>
    count === undefined ? [] : [[label, count, names] as [string, number, string[]?]],
  );
}

function WinTurnBar({ winTurn }: { winTurn: DeckKitWinTurn }) {
  const pin = Math.min(100, Math.max(0, ((12 - winTurn.turn) / 10) * 100));
  const rangeText = WIN_TURN_RANGES.map(({ bracket, label }) => `Bracket ${bracket}: ${label}`).join(", ");
  return (
    <div className="build-bracket-range" role="img" aria-label={`Wins around turn ${winTurn.turn}. ${rangeText}.`}>
      <div className="build-bracket-range-track" aria-hidden="true">
        {WIN_TURN_RANGES.map(({ bracket, label }) => (
          <span key={bracket}>{label}</span>
        ))}
        <span className="build-bracket-pin" style={{ left: `${pin}%` }} />
      </div>
      <p className="build-bracket-range-caption">This deck: turn {winTurn.turn}</p>
    </div>
  );
}

export const BRACKET_PANEL_ID = "build-stats-bracket";
export const BRACKET_TITLE_ID = "build-stats-bracket-title";
const RULES_TITLE_ID = "build-stats-rules-title";

/** The one Stats box header: its heading plus the single-line description, inside the shared card look. */
export function StatsBoxHeader({
  id,
  title,
  subtitle,
  focusable = false,
}: {
  id: string;
  title: string;
  subtitle: string;
  focusable?: boolean;
}) {
  return (
    <>
      <h2 id={id} tabIndex={focusable ? -1 : undefined}>
        {title}
      </h2>
      <p className="build-stats-subtitle">{subtitle}</p>
    </>
  );
}

/** The Stats section's Bracket panel (the popover link's target) and "What sets the bracket", from one result. */
export function BracketStatsPanels({
  result,
  entries,
}: {
  result: DeckKitBracketResult | "error" | undefined;
  entries: readonly DeckEntry[];
}) {
  const ok = result && result !== "error" && result.status === "ok" ? result.bracket : undefined;
  const number = ok ? firmBracket(ok) : undefined;
  const why = ok?.why ?? [];
  const counts = bracketBreakdown(result);
  return (
    <>
      <section id={BRACKET_PANEL_ID} className="build-stats-panel" aria-labelledby={BRACKET_TITLE_ID}>
        <StatsBoxHeader id={BRACKET_TITLE_ID} title="Bracket" subtitle="The bracket your cards put you in." focusable />
        {ok ? (
          <>
            <p className="build-bracket-badge" data-bracket={number}>
              <strong>Bracket {number}</strong>
            </p>
            {ok.winTurn && <WinTurnBar winTurn={ok.winTurn} />}
            {why.length > 0 && (
              <>
                <h3 data-bracket={number}>Why Bracket {number}</h3>
                <ul>
                  {why.map((sentence) => (
                    <li key={sentence}>{sentence}</li>
                  ))}
                </ul>
              </>
            )}
          </>
        ) : (
          <EstimateResult result={result} />
        )}
      </section>
      {ok && counts.length > 0 && (
        <section className="build-stats-panel" aria-labelledby={RULES_TITLE_ID}>
          <StatsBoxHeader id={RULES_TITLE_ID} title="What sets the bracket" subtitle="The cards and rules behind it." />
          <ul className="build-bracket-counts">
            {counts.map(([label, count, names = []]) => (
              <li key={label} className="build-bracket-count" data-count={label}>
                {label === "Combos" && ok.combos?.length ? (
                  <details className="build-bracket-count-disclosure">
                    <summary className="build-bracket-count-line">{`${label} - ${count}`}</summary>
                    <ul className="build-bracket-count-names">
                      {ok.combos.map((combo) => (
                        <ComboRow key={combo.cards.join("+")} combo={combo} entries={entries} />
                      ))}
                    </ul>
                  </details>
                ) : names.length > 0 ? (
                  <details className="build-bracket-count-disclosure">
                    <summary className="build-bracket-count-line">{`${label} - ${count}`}</summary>
                    <ul className="build-bracket-count-names">
                      {names.map((name) => (
                        <li key={name}>
                          <CardName name={name} entries={entries} />
                        </li>
                      ))}
                    </ul>
                  </details>
                ) : (
                  <span className="build-bracket-count-line">{`${label} - ${count}`}</span>
                )}
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  );
}
