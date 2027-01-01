import type { ManagedBackupRunContext } from "@mtg-tool/data";
import { type AutomaticBackupCheck, automaticBackupDue } from "./automatic-backup.js";
import type { ManagedBackupContextResolver } from "./managed-backup-retirement.js";

export interface AutomaticBackupProductionDeps {
  autoBackupStatus(): Promise<{ supported: boolean; enabled: boolean; reason?: string }>;
  status(): Promise<{ supported: boolean; reason?: string }>;
  resolveContext: ManagedBackupContextResolver;
  destinationDirectory: string;
  readSummary(
    context: ManagedBackupRunContext,
    options: { signal: AbortSignal },
  ): Promise<{ currentVerifiedAt: string | null }>;
}

/**
 * The production launch gate. The same resolver that feeds status and both
 * starts decides whether automatic backup may run; a refused or unresolved
 * context is a visible skip, never a separate retention path.
 */
export function createAutomaticBackupCheck(
  deps: AutomaticBackupProductionDeps,
): (signal: AbortSignal) => Promise<AutomaticBackupCheck> {
  return async (signal) => {
    const setting = await deps.autoBackupStatus();
    if (!setting.supported || !setting.enabled)
      return { enabled: setting.enabled, due: false, ...(setting.reason ? { reason: setting.reason } : {}) };

    const resolution = await deps.resolveContext(deps.destinationDirectory);
    if (resolution.state === "refused" || resolution.state === "unreadable")
      return { enabled: true, due: false, reason: resolution.reason };
    if (resolution.state !== "resolved") {
      let reason = "No managed backup folder is available.";
      try {
        const status = await deps.status();
        if (status.supported && status.reason) reason = status.reason;
      } catch {
        // Keep the generic reason; the launch still skips visibly.
      }
      return { enabled: true, due: false, reason };
    }
    const summary = await deps.readSummary(resolution.context, { signal });
    return { enabled: true, ...automaticBackupDue(summary.currentVerifiedAt, new Date()) };
  };
}
