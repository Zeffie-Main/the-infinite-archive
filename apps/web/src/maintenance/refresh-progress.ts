// Presentation of the measured catalog-refresh progress published by the local
// service. Everything shown here is taken from a value the pipeline actually
// measured: a named phase, a counter with a real total (download bytes), a
// counter without one (records processed), and elapsed wall-clock time. No
// overall percentage, phase weight, record total, or remaining-time estimate is
// derived, because none of those can be computed honestly from these numbers.

import type {
  BackupStatusResponse,
  CatalogRefreshPhase,
  CatalogRefreshProgress,
  CatalogVerificationProgress,
} from "@mtg-tool/shared";
import { formatFileSize } from "../shared/formatting.js";

const counts = new Intl.NumberFormat("en-US");

// Stable per phase, so the polite live region announces a phase change once and
// never re-announces on every poll.
const PHASE_LABELS: Record<CatalogRefreshPhase, string> = {
  discovering: "Checking the provider for the latest catalog",
  downloading: "Downloading the latest catalog",
  archiving: "Archiving the downloaded catalog",
  staging: "Reading the new cards",
  rebuilding: "Building a second copy to check the first",
  packing: "Packing the new card database",
  inspecting: "Checking the new card database",
  linking: "Checking the older card data your app still uses",
  validating: "Checking the new catalog",
  activating: "Activating the new catalog",
};

export type CatalogRefreshProgressView = {
  phaseLabel: string;
  /** Measured counts and elapsed time; deliberately kept out of the live region. */
  detail: string;
  /** Present only when the producer reported an authoritative total. */
  determinate: { value: number; maximum: number } | null;
};

export function catalogRefreshProgressView(
  progress: CatalogRefreshProgress | undefined,
  startedAt: string | undefined,
  now: number,
): CatalogRefreshProgressView | null {
  if (!progress) return null;
  const parts: string[] = [];
  if (progress.step) parts.push(`Step ${progress.step.current} of ${progress.step.total}`);
  const counter = progress.counter;
  if (counter?.unit === "bytes") {
    const verb = progress.phase === "staging" ? "Read" : "Downloaded";
    parts.push(
      counter.total === undefined
        ? `${verb} ${formatFileSize(counter.completed)}`
        : `${verb} ${formatFileSize(counter.completed)} of ${formatFileSize(counter.total)}`,
    );
  } else if (counter?.unit === "records") {
    parts.push(
      counter.total === undefined
        ? `${counts.format(counter.completed)} ${counter.completed === 1 ? "record" : "records"} processed`
        : `${counts.format(counter.completed)} of ${counts.format(counter.total)} cards`,
    );
  }
  const elapsed = formatElapsed(elapsedMilliseconds(startedAt, now));
  if (elapsed) parts.push(`running for ${elapsed}`);
  return {
    phaseLabel: PHASE_LABELS[progress.phase],
    detail: parts.join(" · "),
    determinate: counter?.total === undefined ? null : { value: counter.completed, maximum: counter.total },
  };
}

/** Elapsed time since the refresh started, measured against the service clock. */
export function elapsedMilliseconds(startedAt: string | undefined, now: number): number {
  if (!startedAt) return Number.NaN;
  const started = Date.parse(startedAt);
  return Number.isNaN(started) ? Number.NaN : now - started;
}

/**
 * The one-time deep verification publishes only what its worker counted: file
 * bytes while hashing, then records read while reconciling tables. The integrity
 * phase has no count, so it says "Working…" instead of inventing a number.
 */
export function catalogVerificationProgressView(
  progress: CatalogVerificationProgress | undefined,
): CatalogRefreshProgressView {
  if (!progress) return { phaseLabel: "Working…", detail: "", determinate: null };
  const counter = progress.counter;
  if (counter?.unit === "bytes")
    return {
      phaseLabel: "Checking the new catalog",
      detail:
        counter.total === undefined
          ? `Checked ${formatFileSize(counter.completed)}`
          : `Checked ${formatFileSize(counter.completed)} of ${formatFileSize(counter.total)}`,
      determinate: counter.total === undefined ? null : { value: counter.completed, maximum: counter.total },
    };
  if (counter?.unit === "records")
    return {
      phaseLabel: "Checking the new catalog",
      detail: `${counts.format(counter.completed)} ${counter.completed === 1 ? "record" : "records"} checked`,
      determinate: null,
    };
  return { phaseLabel: "Checking the new catalog", detail: "Working…", determinate: null };
}

/** Measured elapsed time plus the one fact the user needs: the backup runs in the background. No estimate. */
export function backupRunningDetail(startedAt: string | undefined, now: number): string {
  const elapsed = formatElapsed(elapsedMilliseconds(startedAt, now));
  return `${elapsed ? `Running for ${elapsed}. ` : ""}It runs in the background; you can keep using the app.`;
}

export type BackupPhaseView = {
  status: string;
  ariaLabel: string;
  /** Extra detail only while verification may still fail over to the previous backup. */
  detail?: string;
};

/** The two-step managed backup speaks only about copying until full verification begins. */
export function backupPhaseView(phase: BackupStatusResponse["backup"]["phase"]): BackupPhaseView {
  return phase === "verifying"
    ? {
        status: "Copied, verifying…",
        ariaLabel: "Verifying local backup copy",
        detail: "The previous backup stays current until this one is verified.",
      }
    : phase === "copying"
      ? { status: "Copying backup", ariaLabel: "Copying local backup" }
      : { status: "Creating and verifying backup", ariaLabel: "Creating and verifying local backup" };
}

/** Compact, stable duration text. Empty for unknown or negative elapsed time. */
export function formatElapsed(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "";
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, "0")}m`;
}
