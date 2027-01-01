import type { AutomaticBackupRuntimeState } from "./routes/shared.js";

export const AUTOMATIC_BACKUP_DELAY_MS = 60_000;
const AUTOMATIC_BACKUP_INTERVAL_MS = 24 * 60 * 60 * 1000;

export interface AutomaticBackupCheck {
  enabled: boolean;
  due: boolean;
  reason?: string;
}

export interface AutomaticBackupSchedulerOptions {
  /** The first and only check in this process; it never turns into a retry loop. */
  check: (signal: AbortSignal) => Promise<AutomaticBackupCheck>;
  start: (signal: AbortSignal) => Promise<{ accepted: boolean; reason?: string }>;
  report: (state: AutomaticBackupRuntimeState) => void;
  delayMs?: number;
}

/**
 * A launch performs at most one automatic-backup decision. The timer starts
 * only when this function is called (after the server is listening), so startup
 * never waits for the setting, the backup age or a worker.
 */
export function scheduleAutomaticBackup(options: AutomaticBackupSchedulerOptions): { cancel(): void } {
  const controller = new AbortController();
  let cancelled = false;
  let started = false;
  const report = (state: AutomaticBackupRuntimeState) => {
    if (!cancelled) options.report(state);
  };
  const timer = setTimeout(() => {
    void (async () => {
      try {
        const check = await options.check(controller.signal);
        if (cancelled) return;
        if (!check.enabled) return report({ state: "idle" });
        if (!check.due)
          return report({
            state: check.reason ? "skipped" : "idle",
            ...(check.reason ? { reason: check.reason } : {}),
          });
        report({ state: "waiting" });
        // From here the ordinary backup slot owns cancellation; shutdown waits
        // for it exactly as it waits for a manual backup.
        started = true;
        const result = await options.start(controller.signal);
        if (cancelled) return;
        report({
          state: result.accepted ? "started" : "skipped",
          ...(result.reason ? { reason: result.reason } : {}),
        });
      } catch (error) {
        report({ state: "failed", reason: error instanceof Error ? error.message : "Automatic backup check failed." });
      }
    })();
  }, options.delayMs ?? AUTOMATIC_BACKUP_DELAY_MS);
  // This timer is an optimization, never a reason to keep a closing process alive.
  timer.unref?.();
  return {
    cancel() {
      cancelled = true;
      clearTimeout(timer);
      // A started backup is drained by the ordinary onClose path, never aborted
      // here; only a pending timer or in-flight check is cancelled.
      if (!started) controller.abort(new Error("Automatic backup check cancelled"));
    },
  };
}

/** A missing or unreadable moment means no trustworthy "fresh" claim; never invent one. */
export function automaticBackupDue(
  currentVerifiedAt: string | null,
  now: Date,
  intervalMs = AUTOMATIC_BACKUP_INTERVAL_MS,
): { due: boolean; reason?: string } {
  if (currentVerifiedAt === null) return { due: true };
  const verifiedAt = Date.parse(currentVerifiedAt);
  if (!Number.isFinite(verifiedAt))
    return {
      due: false,
      reason: "The last verified backup time could not be read, so no automatic backup was started.",
    };
  // A future timestamp is clock skew, not trustworthy freshness. Treating it as
  // due prevents a bad pin from suppressing backups until the clock catches up.
  if (verifiedAt > now.getTime()) return { due: true };
  return { due: now.getTime() - verifiedAt >= intervalMs };
}
