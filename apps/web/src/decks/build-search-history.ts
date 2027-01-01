export type BuildSearchRanking = {
  sort: "name" | "owned-budget";
  /** "" is every binder, "none" is no ownership, anything else is a binder id. */
  pool: string;
  budget: string;
};

export type BuildSearchHistoryEntry = BuildSearchRanking & {
  query: string;
  /** ISO time the search was recorded. */
  at: string;
};

const buildSearchHistoryKey = "mtg-tool.build-search-history.v1";
const maxBuildSearches = 8;

function isHistoryEntry(value: unknown): value is BuildSearchHistoryEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return (
    typeof entry.query === "string" &&
    entry.query.trim().length >= 2 &&
    (entry.sort === "name" || entry.sort === "owned-budget") &&
    typeof entry.pool === "string" &&
    typeof entry.budget === "string" &&
    typeof entry.at === "string" &&
    !Number.isNaN(Date.parse(entry.at))
  );
}

/** The saved searches newest first; blocked or corrupt storage reads as empty. */
export function readBuildSearchHistory(): BuildSearchHistoryEntry[] {
  try {
    const saved = window.localStorage.getItem(buildSearchHistoryKey);
    const parsed: unknown = saved ? JSON.parse(saved) : [];
    return Array.isArray(parsed) ? parsed.filter(isHistoryEntry).slice(0, maxBuildSearches) : [];
  } catch {
    return [];
  }
}

/** Move one search to the top, deduped by query and filters; a blocked write keeps the empty state. */
export function recordBuildSearch(search: BuildSearchRanking & { query: string }): BuildSearchHistoryEntry[] {
  const recorded = { ...search, at: new Date().toISOString() };
  const next = [
    recorded,
    ...readBuildSearchHistory().filter(
      (saved) =>
        saved.query !== recorded.query ||
        saved.sort !== recorded.sort ||
        saved.pool !== recorded.pool ||
        saved.budget !== recorded.budget,
    ),
  ].slice(0, maxBuildSearches);
  try {
    window.localStorage.setItem(buildSearchHistoryKey, JSON.stringify(next));
  } catch {
    return [];
  }
  return next;
}

/** Empty the list; storage being unavailable still leaves the empty state. */
export function clearBuildSearchHistory(): BuildSearchHistoryEntry[] {
  try {
    window.localStorage.removeItem(buildSearchHistoryKey);
  } catch {
    /* The empty state still shows when storage is unavailable. */
  }
  return [];
}

/** A compact age for the list, so the most recent search reads at a glance. */
export function buildSearchAge(at: string, now = Date.now()): string {
  const elapsed = now - Date.parse(at);
  if (!Number.isFinite(elapsed) || elapsed < 0) return "just now";
  const minutes = Math.floor(elapsed / 60_000);
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  return `${Math.floor(hours / 24)}d ago`;
}
