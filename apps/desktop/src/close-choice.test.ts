import { describe, expect, it } from "vitest";
import {
  closeChoice,
  decideClose,
  describeMaintenance,
  forcedStopConfirmed,
  keepWorkingAction,
  trayTooltip,
  type MaintenanceJob,
} from "./close-choice.js";

const refreshing = {
  active: null,
  refresh: {
    state: "running",
    startedAt: "2026-12-02T10:00:00.000Z",
    progress: {
      phase: "downloading",
      phaseStartedAt: "2026-12-02T10:00:00.000Z",
      lastProgressAt: "2026-12-02T10:00:05.000Z",
      counter: { completed: 1200, total: 4000, unit: "records" },
    },
  },
};

const backingUp = { backup: { state: "running", phase: "verifying", startedAt: "2026-12-02T10:00:00.000Z" } };

describe("decideClose", () => {
  it("drains an idle close and asks while any maintenance job runs", () => {
    expect(decideClose(null)).toBe("drain");
    expect(decideClose({ kind: "backup", progress: "copying" })).toBe("ask");
    expect(decideClose({ kind: "catalog-refresh", progress: "downloading 1/2" })).toBe("ask");
  });

  it("maps the three buttons and treats any unknown answer as Cancel", () => {
    expect(closeChoice(0)).toBe("keep-working");
    expect(closeChoice(1)).toBe("close-completely");
    expect(closeChoice(2)).toBe("cancel");
    expect(closeChoice(-1)).toBe("cancel");
    expect(closeChoice(3)).toBe("cancel");
    expect(closeChoice(Number.NaN)).toBe("cancel");
  });

  it("only accepts the explicit second confirmation", () => {
    expect(forcedStopConfirmed(0)).toBe(true);
    expect(forcedStopConfirmed(1)).toBe(false);
    expect(forcedStopConfirmed(-1)).toBe(false);
  });
});

describe("keepWorkingAction", () => {
  it("hides to the tray on Windows and macOS, and minimizes on Linux", () => {
    expect(keepWorkingAction("win32")).toBe("hide-to-tray");
    expect(keepWorkingAction("darwin")).toBe("hide-to-tray");
    expect(keepWorkingAction("linux")).toBe("minimize");
  });
});

describe("describeMaintenance", () => {
  it("reports a running catalog refresh with its real counter", () => {
    expect(describeMaintenance(refreshing, { backup: { state: "idle" } })).toEqual({
      kind: "catalog-refresh",
      progress: "downloading 1200/4000",
    } satisfies MaintenanceJob);
  });

  it("reports a running backup by its phase", () => {
    expect(describeMaintenance({ refresh: { state: "idle" } }, backingUp)).toEqual({
      kind: "backup",
      progress: "verifying",
    } satisfies MaintenanceJob);
  });

  it("ignores terminal states, missing progress and malformed answers", () => {
    expect(describeMaintenance({ refresh: { state: "succeeded" } }, { backup: { state: "failed" } })).toBeNull();
    expect(describeMaintenance({}, {})).toBeNull();
    expect(describeMaintenance(null, undefined)).toBeNull();
    expect(describeMaintenance("not json", 42)).toBeNull();
    expect(describeMaintenance({ refresh: { state: "running" } }, {})).toEqual({
      kind: "catalog-refresh",
      progress: "running",
    });
  });

  it("prefers the refresh when both answers report running", () => {
    expect(describeMaintenance(refreshing, backingUp)?.kind).toBe("catalog-refresh");
  });
});

describe("trayTooltip", () => {
  it("shows the running job and its progress", () => {
    expect(trayTooltip({ kind: "backup", progress: "verifying" })).toBe("The Infinite Archive — Backup: verifying");
    expect(trayTooltip({ kind: "catalog-refresh", progress: "downloading 1200/4000" })).toBe(
      "The Infinite Archive — Catalog update: downloading 1200/4000",
    );
  });

  it("says maintenance finished once the progress answers go idle", () => {
    expect(trayTooltip(null)).toBe("The Infinite Archive — maintenance finished");
  });
});
