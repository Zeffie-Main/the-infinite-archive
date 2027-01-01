import { describe, expect, it } from "vitest";
import {
  MAINTENANCE_FRESHNESS_BUDGET_MS,
  maintenanceFreshnessLabels,
  maintenanceNextAction,
  maintenanceSourceStatus,
} from "./maintenance-status.js";

const NOW = Date.parse("2026-12-01T19:00:00.000Z");

function at(offsetMs: number): string {
  return new Date(NOW + offsetMs).toISOString();
}

describe("maintenance source freshness", () => {
  it("is current inside the 24-hour budget", () => {
    const status = maintenanceSourceStatus({ lastSuccessAt: at(-60 * 60_000), now: NOW });
    expect(status).toEqual({
      freshness: "current",
      lastSuccessAt: at(-60 * 60_000),
      failure: null,
    });
    expect(maintenanceNextAction(status.freshness, "Refresh")).toBe("No action needed.");
  });

  it("is stale exactly past the budget, not at it", () => {
    expect(maintenanceSourceStatus({ lastSuccessAt: at(-MAINTENANCE_FRESHNESS_BUDGET_MS), now: NOW }).freshness).toBe(
      "current",
    );
    expect(
      maintenanceSourceStatus({ lastSuccessAt: at(-MAINTENANCE_FRESHNESS_BUDGET_MS - 1), now: NOW }).freshness,
    ).toBe("stale");
  });

  it("is stale when a newer source is known even inside the budget", () => {
    expect(maintenanceSourceStatus({ lastSuccessAt: at(-60_000), now: NOW, newerSourceKnown: true }).freshness).toBe(
      "stale",
    );
  });

  it("keeps a missing date unknown, never current", () => {
    expect(maintenanceSourceStatus({ lastSuccessAt: null, now: NOW })).toEqual({
      freshness: "unknown",
      lastSuccessAt: null,
      failure: null,
    });
  });

  it("keeps an unreadable or future-dated success unknown", () => {
    expect(maintenanceSourceStatus({ lastSuccessAt: "not-a-date", now: NOW }).freshness).toBe("unknown");
    expect(maintenanceSourceStatus({ lastSuccessAt: at(60_000), now: NOW }).freshness).toBe("unknown");
  });

  it("is blocked with the last attempt's plain message, keeping last-good data", () => {
    const status = maintenanceSourceStatus({
      lastSuccessAt: at(-2 * 60 * 60_000),
      now: NOW,
      failure: "The provider refused the download.",
    });
    expect(status.freshness).toBe("blocked");
    expect(status.failure).toBe("The provider refused the download.");
    expect(status.lastSuccessAt).toBe(at(-2 * 60 * 60_000));
    expect(maintenanceNextAction(status.freshness, "Refresh")).toBe("Resolve the error, then try again.");
  });

  it("ignores a blank failure message and labels every state", () => {
    expect(maintenanceSourceStatus({ lastSuccessAt: at(-60_000), now: NOW, failure: "   " }).freshness).toBe("current");
    expect(Object.values(maintenanceFreshnessLabels)).toEqual(["Current", "Stale", "Unknown", "Blocked"]);
  });
});
