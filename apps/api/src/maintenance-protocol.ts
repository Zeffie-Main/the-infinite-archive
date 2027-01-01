// The message contract between the API process and the background maintenance
// worker, plus the small state machine that turns a message stream into exactly
// one terminal outcome. Kept free of node:worker_threads so both sides (and the
// focused tests) can share it without spawning anything.

import type { CatalogRefreshReport, CommanderFactsRefreshReport, VerifiedBackup } from "@mtg-tool/data";
import { catalogRefreshProgressSchema, type CatalogRefreshProgress } from "@mtg-tool/shared";

export type MaintenanceJobResult = CatalogRefreshReport | CommanderFactsRefreshReport | VerifiedBackup;

/**
 * Sent by the API process to ask a running worker to stop. The worker treats any
 * received message as this request, so it never needs to import this constant.
 */
export const MAINTENANCE_CANCEL_MESSAGE = "cancel";

export type MaintenanceWorkerMessage =
  | { kind: "progress"; progress: CatalogRefreshProgress }
  | { kind: "result"; result: MaintenanceJobResult }
  | { kind: "error"; error: string };

/**
 * Validates one worker message. Progress is re-validated against the canonical
 * shared contract here, so a malformed or out-of-range measurement is dropped
 * instead of being reported to the browser as real progress. An unrecognized
 * payload returns undefined and callers must ignore it.
 */
export function parseMaintenanceWorkerMessage(value: unknown): MaintenanceWorkerMessage | undefined {
  if (!value || typeof value !== "object") return undefined;
  const candidate = value as {
    kind?: unknown;
    progress?: unknown;
    result?: unknown;
    error?: unknown;
  };
  if (candidate.kind === "progress") {
    const parsed = catalogRefreshProgressSchema.safeParse(candidate.progress);
    return parsed.success ? { kind: "progress", progress: parsed.data } : undefined;
  }
  if (candidate.kind === "result") {
    if (candidate.result === undefined || candidate.result === null) return undefined;
    return { kind: "result", result: candidate.result as MaintenanceJobResult };
  }
  if (candidate.kind === "error") {
    if (typeof candidate.error !== "string" || candidate.error.trim() === "") return undefined;
    return { kind: "error", error: candidate.error };
  }
  return undefined;
}

export interface MaintenanceJobOutcome {
  /**
   * Accepts one worker message. Progress is delivered to `onProgress` only while
   * the job is still running, so a late or replayed message can never overwrite a
   * terminal result, failure, or cancellation.
   */
  accept(message: unknown): void;
  /** Records a worker-level failure (the Worker "error" event or a bad exit). */
  fail(error: Error): void;
  /** The single terminal decision, made once the worker has exited. */
  settle(exitCode: number): { ok: true; result: MaintenanceJobResult } | { ok: false; error: Error };
}

export function createMaintenanceJobOutcome(
  onProgress?: (progress: CatalogRefreshProgress) => void,
): MaintenanceJobOutcome {
  let terminal = false;
  let result: MaintenanceJobResult | undefined;
  let failure: Error | undefined;

  return {
    accept(message: unknown): void {
      if (terminal) return;
      const parsed = parseMaintenanceWorkerMessage(message);
      if (!parsed) return;
      if (parsed.kind === "progress") {
        onProgress?.(parsed.progress);
        return;
      }
      // The job is done: no further progress is reported from this run.
      terminal = true;
      if (parsed.kind === "error") failure = new Error(parsed.error);
      else result = parsed.result;
    },
    fail(error: Error): void {
      if (terminal) return;
      terminal = true;
      failure = error;
    },
    settle(exitCode: number) {
      if (failure) return { ok: false as const, error: failure };
      if (exitCode !== 0 || result === undefined) {
        return {
          ok: false as const,
          error: new Error("The background operation stopped before completion."),
        };
      }
      return { ok: true as const, result };
    },
  };
}
