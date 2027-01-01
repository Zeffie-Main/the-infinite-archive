import { describe, expect, it } from "vitest";
import {
  createMaintenanceJobOutcome,
  parseMaintenanceWorkerMessage,
  type MaintenanceWorkerMessage,
} from "./maintenance-protocol.js";
import type { CatalogRefreshProgress } from "@mtg-tool/shared";

const progress: CatalogRefreshProgress = {
  phase: "downloading",
  phaseStartedAt: "2026-09-12T12:00:00.000Z",
  lastProgressAt: "2026-09-12T12:00:05.000Z",
  counter: { completed: 40, total: 100, unit: "bytes" },
};

function progressMessage(value: CatalogRefreshProgress): MaintenanceWorkerMessage {
  return { kind: "progress", progress: value };
}

describe("worker message parsing", () => {
  it("accepts the three protocol messages", () => {
    expect(parseMaintenanceWorkerMessage(progressMessage(progress))).toEqual({
      kind: "progress",
      progress,
    });
    expect(parseMaintenanceWorkerMessage({ kind: "result", result: { anything: true } })).toEqual({
      kind: "result",
      result: { anything: true },
    });
    expect(parseMaintenanceWorkerMessage({ kind: "error", error: "provider unavailable" })).toEqual({
      kind: "error",
      error: "provider unavailable",
    });
  });

  it("drops progress that does not satisfy the canonical contract", () => {
    const rejected: unknown[] = [
      undefined,
      null,
      "progress",
      42,
      [],
      {},
      { kind: "progress" },
      { kind: "progress", progress: null },
      // Missing phase.
      { kind: "progress", progress: { phaseStartedAt: progress.phaseStartedAt, lastProgressAt: progress.lastProgressAt } },
      // Unknown phase.
      { kind: "progress", progress: { ...progress, phase: "guessing" } },
      // Not an ISO timestamp with an offset.
      { kind: "progress", progress: { ...progress, lastProgressAt: "12:00" } },
      // Counter totals cannot be smaller than the completed count.
      { kind: "progress", progress: { ...progress, counter: { completed: 400, total: 100, unit: "bytes" } } },
      // Unknown unit.
      { kind: "progress", progress: { ...progress, counter: { completed: 1, unit: "cards" } } },
      // Unknown field.
      { kind: "progress", progress: { ...progress, eta: 30 } },
    ];
    for (const value of rejected) {
      expect(parseMaintenanceWorkerMessage(value), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("drops result and error messages that carry no usable payload", () => {
    expect(parseMaintenanceWorkerMessage({ kind: "result" })).toBeUndefined();
    expect(parseMaintenanceWorkerMessage({ kind: "result", result: null })).toBeUndefined();
    expect(parseMaintenanceWorkerMessage({ kind: "error", error: "" })).toBeUndefined();
    expect(parseMaintenanceWorkerMessage({ kind: "error", error: 42 })).toBeUndefined();
    expect(parseMaintenanceWorkerMessage({ kind: "unknown", result: {} })).toBeUndefined();
  });
});

describe("one terminal outcome per worker run", () => {
  it("forwards every accepted progress value in order while the job runs", () => {
    const received: string[] = [];
    const outcome = createMaintenanceJobOutcome(value => received.push(value.phase));
    outcome.accept(progressMessage(progress));
    outcome.accept(progressMessage({ ...progress, phase: "staging" }));
    outcome.accept(progressMessage({ ...progress, phase: "activating" }));
    expect(received).toEqual(["downloading", "staging", "activating"]);
    expect(outcome.settle(0)).toMatchObject({ ok: false });
  });

  it("never forwards progress after a terminal result, failure, or error", () => {
    const afterResult: string[] = [];
    const succeeded = createMaintenanceJobOutcome(value => afterResult.push(value.phase));
    succeeded.accept({ kind: "result", result: { marker: true } });
    succeeded.accept(progressMessage(progress));
    expect(afterResult).toEqual([]);
    expect(succeeded.settle(0)).toEqual({ ok: true, result: { marker: true } });

    const afterError: string[] = [];
    const failed = createMaintenanceJobOutcome(value => afterError.push(value.phase));
    failed.accept({ kind: "error", error: "staging failed" });
    failed.accept(progressMessage(progress));
    expect(afterError).toEqual([]);
    expect(failed.settle(0)).toMatchObject({ ok: false, error: expect.objectContaining({ message: "staging failed" }) });

    const afterWorkerError: string[] = [];
    const crashed = createMaintenanceJobOutcome(value => afterWorkerError.push(value.phase));
    crashed.fail(new Error("worker crashed"));
    crashed.accept(progressMessage(progress));
    expect(afterWorkerError).toEqual([]);
    expect(crashed.settle(0)).toMatchObject({ ok: false, error: expect.objectContaining({ message: "worker crashed" }) });
  });

  it("ignores a later terminal message so the first outcome wins", () => {
    const outcome = createMaintenanceJobOutcome();
    outcome.accept({ kind: "error", error: "first terminal" });
    outcome.accept({ kind: "result", result: { marker: "late" } });
    expect(outcome.settle(0)).toMatchObject({ ok: false, error: expect.objectContaining({ message: "first terminal" }) });
  });

  it("requires a zero exit code and a result before reporting success", () => {
    const stopped = createMaintenanceJobOutcome();
    expect(stopped.settle(0)).toMatchObject({
      ok: false,
      error: expect.objectContaining({ message: "The background operation stopped before completion." }),
    });

    const badExit = createMaintenanceJobOutcome();
    badExit.accept({ kind: "result", result: { marker: true } });
    expect(badExit.settle(1)).toMatchObject({ ok: false });

    const ok = createMaintenanceJobOutcome();
    ok.accept({ kind: "result", result: { marker: true } });
    expect(ok.settle(0)).toEqual({ ok: true, result: { marker: true } });
  });
});
