// Per-input maintenance freshness, derived only from timestamps the local
// store already records. The budget is one successful check a day:
// an input stays current for up to 24 hours after its last successful update.

export const MAINTENANCE_FRESHNESS_BUDGET_MS = 24 * 60 * 60 * 1000;

export type MaintenanceFreshness = "current" | "stale" | "unknown" | "blocked";

export interface MaintenanceSourceStatus {
  readonly freshness: MaintenanceFreshness;
  /** Our last successful update, normalized, or null when none is trustworthy. */
  readonly lastSuccessAt: string | null;
  /** Plain failure message from the last attempt; present only when blocked. */
  readonly failure: string | null;
}

/**
 * A missing, unreadable or future-dated success is `unknown`, never `current`.
 * A failed last attempt is `blocked` and keeps last-good data usable; a known
 * newer source that was not applied is `stale`, even inside the budget.
 */
export function maintenanceSourceStatus(input: {
  lastSuccessAt: string | null;
  now: number;
  failure?: string | null;
  newerSourceKnown?: boolean;
}): MaintenanceSourceStatus {
  const observedAt = input.lastSuccessAt === null ? Number.NaN : Date.parse(input.lastSuccessAt);
  const usable = Number.isFinite(observedAt) && observedAt <= input.now;
  const lastSuccessAt = usable ? new Date(observedAt).toISOString() : null;
  const failure = input.failure?.trim() ? input.failure : null;
  if (failure) return { freshness: "blocked", lastSuccessAt, failure };
  if (!usable) return { freshness: "unknown", lastSuccessAt: null, failure: null };
  const freshness: MaintenanceFreshness =
    input.newerSourceKnown || input.now - observedAt > MAINTENANCE_FRESHNESS_BUDGET_MS ? "stale" : "current";
  return { freshness, lastSuccessAt, failure: null };
}

export const maintenanceFreshnessLabels: Record<MaintenanceFreshness, string> = {
  current: "Current",
  stale: "Stale",
  unknown: "Unknown",
  blocked: "Blocked",
};

/** The one next action for a freshness state; `updateAction` names the control beside it. */
export function maintenanceNextAction(freshness: MaintenanceFreshness, updateAction: string): string {
  if (freshness === "current") return "No action needed.";
  if (freshness === "stale") return `${updateAction} when convenient.`;
  if (freshness === "unknown") return `${updateAction} to establish a known state.`;
  return "Resolve the error, then try again.";
}
