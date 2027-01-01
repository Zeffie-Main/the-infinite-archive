/**
 * The close decision is pure so the three-way dialog and its confirmation can
 * be checked without an Electron window or a running engine.
 */

type MaintenanceKind = "catalog-refresh" | "backup";

export interface MaintenanceJob {
  kind: MaintenanceKind;
  /** Human-readable phase and counter, e.g. "downloading 1200/4000". */
  progress: string;
}

export type CloseChoice = "keep-working" | "close-completely" | "cancel";

/** Linux desktops may show no tray, so a hidden window could never come back. */
export function keepWorkingAction(platform: NodeJS.Platform = process.platform): "hide-to-tray" | "minimize" {
  return platform === "linux" ? "minimize" : "hide-to-tray";
}

/** Nothing running keeps today's orderly drain; any real job asks first. */
export function decideClose(job: MaintenanceJob | null): "drain" | "ask" {
  return job ? "ask" : "drain";
}

/** Buttons are Keep working in tray, Close completely, Cancel; an unknown answer cancels. */
export function closeChoice(response: number): CloseChoice {
  return response === 0 ? "keep-working" : response === 1 ? "close-completely" : "cancel";
}

/** The second warning's buttons are Close completely, Cancel; only button 0 stops. */
export function forcedStopConfirmed(response: number): boolean {
  return response === 0;
}

function running(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && (value as { state?: unknown }).state === "running";
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function count(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** Reads the two existing read-only status answers; no new API surface. */
export function describeMaintenance(catalog: unknown, backup: unknown): MaintenanceJob | null {
  const refresh = (catalog as { refresh?: unknown } | null)?.refresh;
  if (running(refresh)) {
    const progress = (refresh as { progress?: unknown }).progress;
    const phase = text((progress as { phase?: unknown } | null)?.phase) ?? "running";
    const counter = (progress as { counter?: unknown } | null)?.counter as
      | { completed?: unknown; total?: unknown }
      | undefined;
    const completed = count(counter?.completed);
    const total = count(counter?.total);
    return {
      kind: "catalog-refresh",
      progress:
        completed === undefined
          ? phase
          : total === undefined
            ? `${phase} ${completed}`
            : `${phase} ${completed}/${total}`,
    };
  }
  const state = (backup as { backup?: unknown } | null)?.backup;
  if (running(state)) {
    return { kind: "backup", progress: text((state as { phase?: unknown }).phase) ?? "running" };
  }
  return null;
}

export function trayTooltip(job: MaintenanceJob | null): string {
  if (!job) return "The Infinite Archive — maintenance finished";
  const label = job.kind === "backup" ? "Backup" : "Catalog update";
  return `The Infinite Archive — ${label}: ${job.progress}`;
}
