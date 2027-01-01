import type { ManagedBackupStorageObservation } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import type { BackupMaintenance, CatalogMaintenance, MediaMaintenance } from "../shared/types.js";
import { createRefreshCompletionTracker, shouldReloadCollectionAfterRefresh } from "./refresh-completion.js";
import { isMaintenanceRunning, type ManagedStorageMaintenance } from "./useMaintenance.js";

const catalog = (state: string): CatalogMaintenance => ({
  active: null,
  refresh: { state } as CatalogMaintenance["refresh"],
});
const backup = (state: string): BackupMaintenance => ({
  backup: { state } as BackupMaintenance["backup"],
});
const media = (state: string): MediaMaintenance => ({
  cache: { configured: true },
  hydrate: { state } as MediaMaintenance["hydrate"],
});
const storage = (state: ManagedBackupStorageObservation["state"]): ManagedStorageMaintenance => ({
  availability: "available",
  unavailableReason: null,
  error: null,
  status: {
    supported: true,
    observation:
      state === "running"
        ? {
            state,
            jobId: "ff810811-fae3-4e9c-97fc-12e6505daf7d",
            startedAt: "2026-10-21T12:00:00.000Z",
            cancelRequested: false,
          }
        : ({ state } as ManagedBackupStorageObservation),
  },
});

describe("app-wide maintenance polling predicate", () => {
  it("polls while any single operation is still running", () => {
    expect(
      isMaintenanceRunning({
        catalogMaintenance: catalog("running"),
        backupMaintenance: backup("idle"),
        mediaMaintenance: media("idle"),
      }),
    ).toBe(true);
    expect(
      isMaintenanceRunning({
        catalogMaintenance: catalog("idle"),
        backupMaintenance: backup("running"),
        mediaMaintenance: media("idle"),
      }),
    ).toBe(true);
    expect(
      isMaintenanceRunning({
        catalogMaintenance: catalog("idle"),
        backupMaintenance: backup("idle"),
        mediaMaintenance: media("running"),
      }),
    ).toBe(true);
  });

  it("polls independent rules data without full catalog work", () => {
    expect(
      isMaintenanceRunning({
        catalogMaintenance: null,
        backupMaintenance: null,
        mediaMaintenance: null,
        rulesMaintenance: { supported: true, active: null, refresh: { state: "running" } },
      }),
    ).toBe(true);
  });

  it("never polls in a terminal or not-yet-loaded state", () => {
    for (const state of ["idle", "succeeded", "failed", "cancelled"]) {
      expect(
        isMaintenanceRunning({
          catalogMaintenance: catalog(state),
          backupMaintenance: backup("idle"),
          mediaMaintenance: media("idle"),
        }),
      ).toBe(false);
    }
    // No status has loaded yet: there is nothing to poll for.
    expect(isMaintenanceRunning({ catalogMaintenance: null, backupMaintenance: null, mediaMaintenance: null })).toBe(
      false,
    );
  });

  it("does not treat a cancelled backup state as running", () => {
    expect(
      isMaintenanceRunning({ catalogMaintenance: null, backupMaintenance: backup("failed"), mediaMaintenance: null }),
    ).toBe(false);
    expect(
      isMaintenanceRunning({
        catalogMaintenance: null,
        backupMaintenance: backup("succeeded"),
        mediaMaintenance: null,
      }),
    ).toBe(false);
  });

  it("polls a running storage observation through the same app-wide controller", () => {
    expect(
      isMaintenanceRunning({
        catalogMaintenance: null,
        backupMaintenance: null,
        mediaMaintenance: null,
        managedStorage: storage("running"),
      }),
    ).toBe(true);
    expect(
      isMaintenanceRunning({
        catalogMaintenance: catalog("idle"),
        backupMaintenance: backup("failed"),
        mediaMaintenance: media("idle"),
        managedStorage: storage("running"),
      }),
    ).toBe(true);

    for (const state of ["idle", "succeeded", "failed", "cancelled"] as const) {
      expect(
        isMaintenanceRunning({
          catalogMaintenance: null,
          backupMaintenance: null,
          mediaMaintenance: null,
          managedStorage: storage(state),
        }),
        state,
      ).toBe(false);
    }
  });

  it("does not poll an unsupported, unavailable or unloaded storage endpoint", () => {
    expect(
      isMaintenanceRunning({
        catalogMaintenance: null,
        backupMaintenance: null,
        mediaMaintenance: null,
        managedStorage: {
          status: { supported: false, reason: "Unsupported layout", observation: { state: "idle" } },
          availability: "available",
          unavailableReason: null,
          error: null,
        },
      }),
    ).toBe(false);
    expect(
      isMaintenanceRunning({
        catalogMaintenance: null,
        backupMaintenance: null,
        mediaMaintenance: null,
        managedStorage: {
          status: null,
          availability: "unavailable",
          unavailableReason: "Not available in this app version.",
          error: null,
        },
      }),
    ).toBe(false);
    expect(
      isMaintenanceRunning({
        catalogMaintenance: null,
        backupMaintenance: null,
        mediaMaintenance: null,
        managedStorage: null,
      }),
    ).toBe(false);
  });
});

describe("catalog refresh completion transition", () => {
  it("reloads the visible collection exactly on running -> succeeded", () => {
    expect(shouldReloadCollectionAfterRefresh("running", "succeeded")).toBe(true);
  });

  it("reloads on exactly one of the twenty-five state transitions", () => {
    const states = ["idle", "running", "succeeded", "failed", "cancelled"] as const;
    const reloads = states.flatMap((previous) =>
      states.map((next) => ({ previous, next, reloads: shouldReloadCollectionAfterRefresh(previous, next) })),
    );
    expect(reloads.filter((entry) => entry.reloads)).toEqual([
      { previous: "running", next: "succeeded", reloads: true },
    ]);
    // A second poll that still reports success must not reload again.
    expect(shouldReloadCollectionAfterRefresh("succeeded", "succeeded")).toBe(false);
    expect(shouldReloadCollectionAfterRefresh("idle", "succeeded")).toBe(false);
  });
});

describe("catalog refresh completion tracking", () => {
  it("signals once when the start response is the only running observation", () => {
    // The reported race: the guarded start returns running and the first status
    // read already reports success, so no running status is ever observed.
    const tracker = createRefreshCompletionTracker();
    expect(tracker.observe("idle")).toBe(false);
    tracker.acceptStart("running");
    expect(tracker.current()).toBe("running");
    expect(tracker.observe("succeeded")).toBe(true);
    expect(tracker.observe("succeeded")).toBe(false);
    expect(tracker.current()).toBe("succeeded");
  });

  it("signals once on the ordinary running -> succeeded path", () => {
    const tracker = createRefreshCompletionTracker();
    tracker.acceptStart("running");
    expect(tracker.observe("running")).toBe(false);
    expect(tracker.observe("running")).toBe(false);
    expect(tracker.observe("succeeded")).toBe(true);
    expect(tracker.observe("succeeded")).toBe(false);
  });

  it("never signals for an initial, failed, cancelled, or repeated success", () => {
    // Initial load with an already-terminal success: nothing was started here.
    const alreadyDone = createRefreshCompletionTracker();
    expect(alreadyDone.observe("succeeded")).toBe(false);
    expect(alreadyDone.observe("succeeded")).toBe(false);

    for (const terminal of ["failed", "cancelled", "idle"] as const) {
      const tracker = createRefreshCompletionTracker();
      tracker.acceptStart("running");
      expect(tracker.observe(terminal), terminal).toBe(false);
      // A later success after a non-successful terminal state is not this run's
      // completion and must not reload.
      expect(tracker.observe("succeeded"), `${terminal} -> succeeded`).toBe(false);
    }
  });

  it("signals only on an observed or accepted running -> succeeded transition", () => {
    const states = ["idle", "running", "succeeded", "failed", "cancelled"] as const;
    // Each pair starts from a fresh tracker advanced to `previous`, so the
    // comparison never depends on an earlier iteration's state.
    const transitions = states.flatMap((previous) =>
      states.map((next) => {
        const tracker = createRefreshCompletionTracker();
        tracker.observe(previous);
        return { previous, next, reloads: tracker.observe(next) };
      }),
    );
    expect(transitions.filter((entry) => entry.reloads)).toEqual([
      { previous: "running", next: "succeeded", reloads: true },
    ]);
  });

  it("leaves the last observation in place when a start is rejected", () => {
    // A rejected start never calls acceptStart, so a following terminal report is
    // compared against the last real observation rather than a phantom run.
    const tracker = createRefreshCompletionTracker();
    expect(tracker.observe("idle")).toBe(false);
    expect(tracker.observe("failed")).toBe(false);
    expect(tracker.observe("succeeded")).toBe(false);
    expect(tracker.current()).toBe("succeeded");
  });
});
