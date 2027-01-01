import {
  type CommanderColorFilterOutcome,
  type CommanderExplorerFilter,
  type CommanderLegalityFilterOutcome,
  commanderCatalogContextResponseSchema,
} from "@mtg-tool/shared";
import { useEffect, useMemo, useState } from "react";
import { parseWire, readApiJson } from "./api/client.js";
import { ManaSymbol, orderedIdentityColors } from "./mana-symbols.js";
import { Icon } from "./shared/icons.js";
import type { SearchMatch } from "./shared/types.js";

type Selection = { oracleId: string; canonicalName: string };

const colorOptions: Array<{ value: CommanderColorFilterOutcome; label: string }> = [
  { value: "within", label: "Within colors" },
  { value: "outside", label: "Outside colors" },
  { value: "unknown", label: "Unknown" },
  { value: "unsupported", label: "Unsupported" },
];
const legalityOptions: Array<{ value: CommanderLegalityFilterOutcome; label: string }> = [
  { value: "legal", label: "Allowed" },
  { value: "illegal", label: "Excluded" },
  { value: "unknown", label: "Unknown" },
  { value: "unsupported", label: "Unsupported" },
];

export function CommanderContextFilters({
  activeFilters,
  onApply,
  idPrefix = "commander-context",
}: {
  activeFilters: CommanderExplorerFilter[];
  onApply: (filter: CommanderExplorerFilter) => void;
  /** Scopes element ids so several retained screens cannot collide. */
  idPrefix?: string;
}) {
  const activeSelection = activeFilters[0]?.context.commanderOracleIds ?? [];
  const [selection, setSelection] = useState<Selection[]>(() =>
    activeSelection.map((oracleId) => ({ oracleId, canonicalName: oracleId })),
  );
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<SearchMatch[]>([]);
  const [searchState, setSearchState] = useState<"idle" | "loading" | "error">("idle");
  const [contextState, setContextState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const [context, setContext] = useState<ReturnType<typeof commanderCatalogContextResponseSchema.parse> | null>(null);
  const [colorOutcomes, setColorOutcomes] = useState<CommanderColorFilterOutcome[]>(
    () => activeFilters.find((filter) => filter.kind === "commander-color")?.outcomes ?? ["within"],
  );
  const [legalityOutcomes, setLegalityOutcomes] = useState<CommanderLegalityFilterOutcome[]>(
    () => activeFilters.find((filter) => filter.kind === "commander-legality")?.outcomes ?? ["legal"],
  );

  const activeFiltersKey = JSON.stringify(activeFilters);
  useEffect(() => {
    const nextSelection = activeFilters[0]?.context.commanderOracleIds ?? [];
    setSelection((current) =>
      current.map((item) => item.oracleId).join("|") === nextSelection.join("|")
        ? current
        : nextSelection.map((oracleId) => ({ oracleId, canonicalName: oracleId })),
    );
    setColorOutcomes(activeFilters.find((filter) => filter.kind === "commander-color")?.outcomes ?? ["within"]);
    setLegalityOutcomes(activeFilters.find((filter) => filter.kind === "commander-legality")?.outcomes ?? ["legal"]);
  }, [activeFiltersKey]);

  const selectionKey = selection.map((item) => item.oracleId).join("|");
  useEffect(() => {
    const term = query.trim();
    if (term.length < 2) {
      setMatches([]);
      setSearchState("idle");
      return;
    }
    const controller = new AbortController();
    const timer = window.setTimeout(() => {
      setSearchState("loading");
      void readApiJson<{ matches: SearchMatch[] }>("/api/cards/search", {
        signal: controller.signal,
        params: { q: term, limit: 8, nameOnly: 1 },
      })
        .then((response) => {
          setMatches(
            response.matches.filter((match) => !selection.some((selected) => selected.oracleId === match.oracleId)),
          );
          setSearchState("idle");
        })
        .catch((error) => {
          if (error instanceof DOMException && error.name === "AbortError") return;
          setMatches([]);
          setSearchState("error");
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [query, selectionKey]);

  useEffect(() => {
    if (selection.length === 0) {
      setContext(null);
      setContextState("idle");
      return;
    }
    const controller = new AbortController();
    setContextState("loading");
    void readApiJson<unknown>("/api/cards/commander-context", {
      signal: controller.signal,
      params: {
        commanders: JSON.stringify({ commanderOracleIds: selection.map((item) => item.oracleId) }),
      },
    })
      .then((value) => {
        const parsed = parseWire(commanderCatalogContextResponseSchema, value);
        setContext(parsed);
        if (parsed.state === "available") {
          setSelection(
            parsed.commanders.map((commander) => ({
              oracleId: commander.oracleId,
              canonicalName: commander.englishName,
            })),
          );
        }
        setContextState("ready");
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        setContext(null);
        setContextState("error");
      });
    return () => controller.abort();
  }, [selectionKey]);

  const summary = useMemo(() => {
    if (context?.state !== "available") return null;
    return `${context.commanders.map((commander) => commander.englishName).join(" + ")} · ${context.profileId} · effective ${context.effectiveDate}`;
  }, [context]);
  const toggle = <T extends string>(values: T[], value: T, setValues: (values: T[]) => void) => {
    if (values.includes(value)) {
      if (values.length > 1) setValues(values.filter((current) => current !== value));
    } else {
      setValues([...values, value]);
    }
  };
  const available = context?.state === "available";
  const contextSelection = available ? context.selection : undefined;

  return (
    <div className="filter-builder commander-context-filter">
      {selection.length > 0 && (
        <section className="commander-context-selection" aria-label="Selected Commander context">
          {selection.map((item) => (
            <span className="filter-chip" key={item.oracleId}>
              {item.canonicalName}
              <button
                type="button"
                aria-label={`Remove ${item.canonicalName}`}
                onClick={() =>
                  setSelection((current) => current.filter((selected) => selected.oracleId !== item.oracleId))
                }
              >
                <Icon name="close" className="ui-icon--button" />
              </button>
            </span>
          ))}
        </section>
      )}
      {selection.length < 2 && (
        <div>
          <label htmlFor={`${idPrefix}-search`}>
            {selection.length === 0 ? "Find a Commander" : "Find a second Commander"}
          </label>
          <input
            id={`${idPrefix}-search`}
            value={query}
            placeholder="Search for a commander"
            autoComplete="off"
            onChange={(event) => setQuery(event.target.value)}
          />
          {searchState === "loading" && (
            <p className="filter-availability-note" role="status">
              Searching…
            </p>
          )}
          {searchState === "error" && (
            <p className="filter-message" role="alert">
              Commander search is unavailable.
            </p>
          )}
          {matches.length > 0 && (
            <ul className="commander-context-results" aria-label="Commander search results">
              {matches.map((match) => (
                <li key={match.oracleId}>
                  <button
                    type="button"
                    onClick={() => {
                      setSelection((current) => [
                        ...current,
                        { oracleId: match.oracleId, canonicalName: match.canonicalName },
                      ]);
                      setQuery("");
                      setMatches([]);
                    }}
                  >
                    {match.canonicalName}
                  </button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {contextState === "loading" && (
        <p className="filter-availability-note" role="status">
          Checking the pinned Commander profile…
        </p>
      )}
      {contextState === "error" && (
        <p className="filter-message" role="alert">
          Commander context could not be checked.
        </p>
      )}
      {context?.state === "unavailable" && (
        <p className="filter-message" role="alert">
          {context.detail}
        </p>
      )}
      {available && (
        <>
          <p className="commander-context-summary">{summary}</p>
          <span className="commander-context-colors" role="img" aria-label="Combined Commander color identity">
            {context.colorIdentity.length === 0 ? (
              <span>Colorless</span>
            ) : (
              orderedIdentityColors(context.colorIdentity).map((color) => (
                <ManaSymbol key={color} color={color} size={18} />
              ))
            )}
          </span>
          <fieldset className="commander-context-outcomes">
            <legend>Commander colors</legend>
            {colorOptions.map((option) => (
              <label key={option.value}>
                <input
                  type="checkbox"
                  checked={colorOutcomes.includes(option.value)}
                  onChange={() => toggle(colorOutcomes, option.value, setColorOutcomes)}
                />
                {option.label}
              </label>
            ))}
            <p className="filter-availability-note">Multiple outcomes use Any semantics.</p>
            <button
              type="button"
              disabled={!contextSelection}
              onClick={() =>
                contextSelection &&
                onApply({
                  kind: "commander-color",
                  context: contextSelection,
                  match: "any",
                  outcomes: colorOutcomes,
                })
              }
            >
              Apply color outcomes
            </button>
          </fieldset>
          <fieldset className="commander-context-outcomes">
            <legend>Commander legality</legend>
            {legalityOptions.map((option) => (
              <label key={option.value}>
                <input
                  type="checkbox"
                  checked={legalityOutcomes.includes(option.value)}
                  onChange={() => toggle(legalityOutcomes, option.value, setLegalityOutcomes)}
                />
                {option.label}
              </label>
            ))}
            <p className="filter-availability-note">
              Allowed means the identity passes the pinned ban, color, and pre-game-choice checks for this context. The
              Decks check still owns whole-deck legality.
            </p>
            <button
              type="button"
              disabled={!contextSelection}
              onClick={() =>
                contextSelection &&
                onApply({
                  kind: "commander-legality",
                  context: contextSelection,
                  match: "any",
                  outcomes: legalityOutcomes,
                })
              }
            >
              Apply legality outcomes
            </button>
          </fieldset>
        </>
      )}
    </div>
  );
}
