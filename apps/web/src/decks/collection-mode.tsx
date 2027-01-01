import {
  type BuildabilityOptions,
  type DeckBuildabilityResult,
  deckBuildabilityResultSchema,
  collectionLocationOverviewSchema,
} from "@mtg-tool/shared";
import { parseWire, readApiJson } from "../api/client.js";
import { Icon } from "../shared/icons.js";
/** The Register deck / Edit registration button, where focus returns when the Build review closes. */
export const REGISTER_BUTTON_ID = "deck-collection-register";
export type CollectionMatchRow = {
  entryId: string;
  requiredQuantity: number;
  matchedQuantity: number;
  otherPrinting: boolean;
  collections: string[];
};
/** One block of matched copies taken from a single binder or registered deck, for the Build review. */
type CollectionMatchAssignment = {
  entryId: string;
  sourceName: string;
  sourceKind: "binder" | "registered-deck";
  quantity: number;
  setCode?: string;
  collectorNumber?: string;
  finish: "nonfoil" | "foil" | "etched" | null;
};
type Compared = Extract<DeckBuildabilityResult, { state: "compared" }>;
function selectable(candidate: Compared["rows"][number]["candidates"][number], allowProxies = false) {
  return (
    candidate.state === "eligible" &&
    candidate.matchedQuantity > 0 &&
    Boolean(candidate.lot.poolKey) &&
    candidate.lot.oracleId !== null &&
    candidate.lot.printingId !== null &&
    candidate.lot.finish !== null &&
    candidate.lot.freeQuantity.state === "known" &&
    candidate.lot.proxy.state === "known" &&
    (allowProxies || !candidate.lot.proxy.value)
  );
}
export type CollectionMatches = {
  options: BuildabilityOptions;
  selections: { entryId: string; poolKey: string; quantity: number }[];
  rows: CollectionMatchRow[];
  assignments: CollectionMatchAssignment[];
  total: number;
  matched: number;
  /** Binder-only projection when Look in other decks is on: what a physical Build can actually take. */
  binder?: CollectionMatches;
};

/** Keep complete server assignments; never run a second matching algorithm in the browser. */
function projectMatches(exact: Compared, relaxed: Compared, binderOnly = false): CollectionMatches {
  if (
    exact.deckId !== relaxed.deckId ||
    exact.versionId !== relaxed.versionId ||
    JSON.stringify(exact.sourceHeads) !== JSON.stringify(relaxed.sourceHeads)
  )
    throw new Error("Your collection changed during comparison. Retry to check current copies.");
  // Prefer the exact server assignment when it covers as many copies. Otherwise
  // retain the complete any-printing assignment, so shared pools are never counted twice.
  const chosen = exact.matchedQuantity >= relaxed.matchedQuantity ? exact : relaxed;
  const eligible = (candidate: Compared["rows"][number]["candidates"][number]) =>
    selectable(candidate, chosen.options.allowProxies) && (!binderOnly || candidate.locationKind === "binder");
  const assigned = new Map(
    chosen.rows.map((row) => [row.entryId, row.candidates.filter(eligible).map((candidate) => ({ ...candidate }))]),
  );
  // A local replacement is safe only if it preserves the server's row coverage
  // and every shared-pool capacity. Never reroute another row's assignment.
  for (const row of chosen.rows) {
    const preferred = exact.rows.find((item) => item.entryId === row.entryId)?.candidates.filter(eligible) ?? [];
    if (!preferred.length) continue;
    const used = new Map<string, number>();
    for (const [entryId, candidates] of assigned)
      if (entryId !== row.entryId)
        for (const candidate of candidates) {
          const key = candidate.lot.poolKey;
          if (key) used.set(key, (used.get(key) ?? 0) + candidate.matchedQuantity);
        }
    const next: typeof row.candidates = [];
    let remaining = row.matchedQuantity;
    for (const candidate of [...preferred, ...(assigned.get(row.entryId) ?? [])]) {
      const key = candidate.lot.poolKey;
      if (!key || candidate.lot.freeQuantity.state !== "known") continue;
      const quantity = Math.min(
        remaining,
        candidate.matchedQuantity,
        Math.max(0, candidate.lot.freeQuantity.value - (used.get(key) ?? 0)),
      );
      if (!quantity) continue;
      const existing = next.find((item) => item.lot.poolKey === key);
      if (existing) existing.matchedQuantity += quantity;
      else next.push({ ...candidate, matchedQuantity: quantity });
      used.set(key, (used.get(key) ?? 0) + quantity);
      remaining -= quantity;
    }
    if (!remaining) assigned.set(row.entryId, next);
  }
  const selections: CollectionMatches["selections"] = [];
  const assignments: CollectionMatchAssignment[] = [];
  const rows = chosen.rows.map((row) => {
    const candidates = (assigned.get(row.entryId) ?? []).filter(eligible);
    for (const candidate of candidates) {
      selections.push({ entryId: row.entryId, poolKey: candidate.lot.poolKey!, quantity: candidate.matchedQuantity });
      assignments.push({
        entryId: row.entryId,
        sourceName: candidate.collectionName,
        sourceKind: candidate.locationKind,
        quantity: candidate.matchedQuantity,
        setCode: candidate.lot.setCode,
        collectorNumber: candidate.lot.collectorNumber,
        finish: candidate.lot.finish,
      });
    }
    const exactRow = exact.rows.find((item) => item.entryId === row.entryId);
    return {
      entryId: row.entryId,
      requiredQuantity: row.state === "excluded" ? 0 : row.requiredQuantity,
      matchedQuantity: candidates.reduce((sum, candidate) => sum + candidate.matchedQuantity, 0),
      otherPrinting: candidates.some(
        (candidate) =>
          !exactRow?.candidates.some((item) => item.state === "eligible" && item.lot.poolKey === candidate.lot.poolKey),
      ),
      collections: [...new Set(candidates.map((candidate) => candidate.collectionName))],
    };
  });
  return {
    options: chosen.options,
    selections,
    rows,
    assignments,
    total: chosen.requiredQuantity,
    matched: rows.reduce((sum, row) => sum + row.matchedQuantity, 0),
  };
}
export const collectionMatchesFromComparisons = (exact: Compared, relaxed: Compared) => projectMatches(exact, relaxed);
/** The same comparison projected to copies Build can move without a cross-deck release. */
export const collectionMatchesFromBinders = (exact: Compared, relaxed: Compared) =>
  projectMatches(exact, relaxed, true);

export type CollectionSettings = {
  includeBasicLands: boolean;
  useSpecifiedVersions: boolean;
  lookInOtherDecks: boolean;
  allowProxies: boolean;
};
export const defaultCollectionSettings: CollectionSettings = {
  includeBasicLands: true,
  useSpecifiedVersions: false,
  lookInOtherDecks: false,
  allowProxies: false,
};

const MATCHES_CACHE_LIMIT = 20;

export async function loadCollectionMatches(
  deckId: string,
  versionId: string,
  signal?: AbortSignal,
  settings: CollectionSettings = defaultCollectionSettings,
  entries?: readonly DeckEntry[],
  cache?: Map<string, CollectionMatches>,
): Promise<CollectionMatches> {
  // Entries catch an in-place edit that keeps the saved version identifier.
  // The settings stand in for the derived request options, so a cached toggle
  // needs no locations read either.
  const cacheKey = entries ? JSON.stringify([deckId, versionId, entries, settings]) : undefined;
  const cached = cacheKey === undefined ? undefined : cache?.get(cacheKey);
  if (cached) return cached;
  const locations = parseWire(
    collectionLocationOverviewSchema,
    await readApiJson("/api/physical/locations", { signal }),
  );
  if (locations.state !== "available") throw new Error("Collection locations are unavailable.");
  const options: BuildabilityOptions = {
    collectionIds: locations.locations
      .filter(
        (location) =>
          location.kind === "binder" ||
          // A registered deck's own copies always count; only other decks depend on the toggle.
          (location.kind === "registered-deck" && (location.id === deckId || settings.lookInOtherDecks)),
      )
      .map((location) => location.id)
      .sort(),
    boards: ["commander", "companion", "mainboard"],
    includeBasicLands: settings.includeBasicLands,
    useSpecifiedVersions: settings.useSpecifiedVersions,
    lookInOtherDecks: settings.lookInOtherDecks,
    allowProxies: settings.allowProxies,
    languages: null,
  };
  const loadPair = async (): Promise<[Compared, Compared]> => {
    const pair = parseWire(
      deckBuildabilityResultSchema.array().length(2),
      await readApiJson(
        `/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(versionId)}/buildability`,
        {
          params: { options: JSON.stringify(options), pair: "1" },
          signal,
        },
      ),
    );
    const checked = (data: DeckBuildabilityResult, specified: boolean) => {
      if (data.state !== "compared") throw new Error("This deck is too large to compare. Try a smaller deck.");
      if (
        data.deckId !== deckId ||
        data.versionId !== versionId ||
        JSON.stringify(data.options) !== JSON.stringify({ ...options, useSpecifiedVersions: specified })
      )
        throw new Error("The comparison could not verify the current deck and collections. Retry.");
      return data;
    };
    const [exact, relaxed] = pair;
    if (!exact || !relaxed) throw new Error("The comparison could not verify the current deck and collections. Retry.");
    return [checked(exact, true), checked(relaxed, false)];
  };
  const pair = loadPair();
  const [exact, relaxed] = await Promise.all([
    pair.then(([value]) => value),
    settings.useSpecifiedVersions ? pair.then(() => undefined) : pair.then(([, value]) => value),
  ]);
  const matches = collectionMatchesFromComparisons(exact, relaxed ?? exact);
  const result = settings.lookInOtherDecks
    ? { ...matches, binder: collectionMatchesFromBinders(exact, relaxed ?? exact) }
    : matches;
  if (cache && cacheKey) {
    if (cache.size >= MATCHES_CACHE_LIMIT) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    cache.set(cacheKey, result);
  }
  return result;
}
import { useEffect, useRef, useState } from "react";
import type { DeckDocument, DeckEntry } from "@mtg-tool/shared";

import "./collection-mode.css";
import "./text-export.css";

export function useCollectionMode(
  document: DeckDocument | null,
  enabled: boolean,
  pending: boolean,
  settings: CollectionSettings,
) {
  const [attempt, setAttempt] = useState(0);
  const [result, setResult] = useState<{ key: string; data?: CollectionMatches; error?: string }>();
  // Recomputing keeps showing the last answer, so edits and toggles never flash a loading state.
  const [last, setLast] = useState<CollectionMatches>();
  // Matches are only trustworthy while this panel stays open on this deck.
  const cache = useRef<Map<string, CollectionMatches>>(new Map());
  useEffect(() => {
    cache.current.clear();
    setLast(undefined);
  }, [enabled, document?.deckId]);
  // Buffered edits can still have the saved version's identifier.
  const key = document
    ? `${document.deckId}:${document.version.versionId}:${JSON.stringify(document.version.entries)}:${JSON.stringify(settings)}:${attempt}`
    : "";
  const deckId = document?.deckId;
  const versionId = document?.version.versionId;
  const entries = document?.version.entries;
  useEffect(() => {
    if (!enabled || pending || !deckId || !versionId) return;
    const controller = new AbortController();
    void loadCollectionMatches(deckId, versionId, controller.signal, settings, entries, cache.current).then(
      (data) => {
        if (controller.signal.aborted) return;
        setResult({ key, data });
        setLast(data);
      },
      (error: unknown) => {
        if (!controller.signal.aborted)
          setResult({ key, error: error instanceof Error ? error.message : "Collection comparison failed." });
      },
    );
    return () => controller.abort();
  }, [enabled, pending, key, deckId, versionId, settings, entries]);
  const current = enabled && !pending && result?.key === key ? result : undefined;
  return {
    data: current?.data,
    display: current?.data ?? (enabled ? last : undefined),
    error: current?.error,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function CollectionPill({
  entry,
  row,
  error,
  registered = false,
}: {
  entry: DeckEntry;
  row?: CollectionMatchRow;
  error?: string;
  registered?: boolean;
}) {
  const excluded = row?.requiredQuantity === 0;
  const full = row && !excluded && row.matchedQuantity === entry.quantity;
  const missing = Boolean(registered && row && !excluded && row.matchedQuantity === 0);
  // The close mark marks a settled zero-match row for any deck, but never a checking or failed comparison.
  const zeroMatch = Boolean(row && !error && !excluded && row.matchedQuantity === 0);
  const state = !row || excluded ? "neutral" : full ? "owned" : row.matchedQuantity > 0 ? "partial" : "neutral";
  const label = missing
    ? "Not in my collection"
    : !row
      ? error
        ? "Collection unavailable"
        : "Checking collection"
      : excluded
        ? "Not considered"
        : full
          ? "In collection"
          : row.matchedQuantity > 0
            ? "Partly in collection"
            : "Not in collection";
  const text = missing
    ? "not in my collection, deck is registered"
    : label +
      (row ? `, ${row.matchedQuantity} of ${entry.quantity}` : "") +
      (row?.otherPrinting ? "; other printing" : "") +
      (row?.collections.length ? `; ${row.collections.join(", ")}` : "");
  return (
    <span className="deck-collection-entry">
      <button
        type="button"
        className={`deck-collection-pill deck-collection-pill--${state}`}
        aria-label={`${entry.name}: ${text}`}
        title={text}
      >
        <span aria-hidden="true" className={zeroMatch ? "deck-collection-miss" : undefined}>
          {!row ? (
            error ? (
              <Icon name="warning" />
            ) : null
          ) : excluded ? (
            <Icon name="blocked" />
          ) : full ? (
            <Icon name="check" />
          ) : row.matchedQuantity ? null : zeroMatch ? (
            <Icon name="close" />
          ) : null}
        </span>
        <Icon name="collection" />
        {row && !full && !excluded && row.matchedQuantity > 0 && (
          <span aria-hidden="true">
            {row.matchedQuantity}/{entry.quantity}
          </span>
        )}
      </button>
      <span className="deck-entry-quantity" role="img" aria-label={`Quantity ${entry.quantity}`}>
        {entry.quantity}
      </span>
    </span>
  );
}

export function CollectionPanel({
  data,
  error,
  loading = false,
  pending,
  preparing,
  registered = false,
  registrationAvailable = true,
  retry,
  onRegister,
  settings,
  onSettings,
}: {
  data?: CollectionMatches;
  error?: string;
  /** A new comparison is in flight, so `data` may be the previous result. */
  loading?: boolean;
  pending: boolean;
  preparing?: boolean;
  registered?: boolean;
  registrationAvailable?: boolean;
  retry: () => void;
  onRegister: () => void;
  settings: CollectionSettings;
  onSettings: (settings: CollectionSettings) => void;
}) {
  const stateId = "deck-collection-state";
  // Only the rules need comparison data; a missing or failed comparison states why the action is unavailable.
  const registerDisabled = !data || loading || Boolean(error) || pending || data.total === 0;
  const state = pending
    ? "Deck changes are pending; collection rules are unavailable."
    : error
      ? undefined
      : loading || !data
        ? "Checking your collection…"
        : data.total === 0
          ? data.rows.length
            ? "No deck cards are considered by these collection rules."
            : "This deck has no cards to compare."
          : undefined;
  const toggle = (label: string, checked: boolean, action?: (checked: boolean) => void) => (
    <label className="deck-collection-row">
      <span>{label}</span>
      <span className="deck-text-export-switch">
        <input
          type="checkbox"
          role="switch"
          checked={checked}
          disabled={!action || pending}
          aria-describedby={pending ? stateId : undefined}
          onChange={(event) => action?.(event.target.checked)}
        />
        <span className="deck-text-export-switch-track" aria-hidden="true" />
      </span>
    </label>
  );
  const option = (label: string, key: keyof CollectionSettings) =>
    toggle(label, settings[key], (checked) => onSettings({ ...settings, [key]: checked }));
  return (
    <section className="deck-collection-panel" aria-label="Collection mode">
      <h2 className="deck-visually-hidden">
        In collection ({data?.matched ?? "–"}/{data?.total ?? "–"})
      </h2>
      <h3>Cards considered from the deck</h3>
      <div className="deck-collection-options">
        {toggle("Mainboard", true)}
        {option("Basic lands", "includeBasicLands")}
      </div>
      <h3>Collection match rules</h3>
      <div className="deck-collection-options">
        {option("Use specified versions", "useSpecifiedVersions")}
        {option("Look in other decks", "lookInOtherDecks")}
        {option("Allow proxies", "allowProxies")}
      </div>
      {/* Always laid out: hiding it collapses the line and makes the panel jump between states. */}
      {error ? (
        <div role="alert" id={stateId}>
          {error}{" "}
          <button type="button" className="secondary-button" onClick={retry}>
            Retry
          </button>
        </div>
      ) : (
        <p id={stateId} role="status" aria-live="polite">
          {state ?? (data ? `${data.matched} of ${data.total} copies available` : "")}
        </p>
      )}
      {registrationAvailable && (
        <button
          type="button"
          id={REGISTER_BUTTON_ID}
          className="primary-button"
          aria-busy={preparing || undefined}
          aria-disabled={preparing || undefined}
          aria-describedby={registerDisabled ? stateId : undefined}
          disabled={registerDisabled}
          onClick={() => {
            // Stays focusable while preparing so focus returns to it when the dialog closes.
            if (!preparing) onRegister();
          }}
        >
          {registered ? "Edit registration" : "Register deck"}
        </button>
      )}
    </section>
  );
}
