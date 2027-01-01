import { describe, expect, it } from "vitest";
import type { CatalogRefreshPhase, CatalogRefreshProgress } from "@mtg-tool/shared";
import {
  backupPhaseView,
  backupRunningDetail,
  catalogRefreshProgressView,
  elapsedMilliseconds,
  formatElapsed,
} from "./refresh-progress.js";

const PHASES: CatalogRefreshPhase[] = [
  "discovering",
  "downloading",
  "archiving",
  "staging",
  "rebuilding",
  "packing",
  "inspecting",
  "linking",
  "validating",
  "activating",
];

const startedAt = "2026-09-12T12:00:00.000Z";

function progress(
  phase: CatalogRefreshPhase,
  counter?: CatalogRefreshProgress["counter"],
  step?: CatalogRefreshProgress["step"],
): CatalogRefreshProgress {
  return {
    phase,
    phaseStartedAt: startedAt,
    lastProgressAt: startedAt,
    ...(counter ? { counter } : {}),
    ...(step ? { step } : {}),
  };
}

const at = (seconds: number) => Date.parse(startedAt) + seconds * 1000;

describe("measured refresh progress presentation", () => {
  it("shows a determinate value only for a counter with an authoritative total", () => {
    const bytes = catalogRefreshProgressView(
      progress("downloading", { completed: 40 * 1024 * 1024, total: 100 * 1024 * 1024, unit: "bytes" }),
      startedAt,
      at(12),
    );
    expect(bytes?.determinate).toEqual({ value: 40 * 1024 * 1024, maximum: 100 * 1024 * 1024 });
    expect(bytes?.detail).toBe("Downloaded 40.0 MiB of 100.0 MiB · running for 12s");

    const records = catalogRefreshProgressView(
      progress("staging", { completed: 12_345, unit: "records" }),
      startedAt,
      at(20),
    );
    expect(records?.determinate).toBeNull();
    expect(records?.detail).toBe("12,345 records processed · running for 20s");

    const single = catalogRefreshProgressView(progress("staging", { completed: 1, unit: "records" }), startedAt, at(1));
    expect(single?.detail).toBe("1 record processed · running for 1s");
  });

  it("describes a counter that has no total as a count rather than a fraction", () => {
    const view = catalogRefreshProgressView(
      progress("downloading", { completed: 8 * 1024 * 1024, unit: "bytes" }),
      startedAt,
      at(3),
    );
    expect(view?.determinate).toBeNull();
    expect(view?.detail).toBe("Downloaded 8.0 MiB · running for 3s");
  });

  it("renders each phase's own label", () => {
    const expected: Record<CatalogRefreshPhase, string> = {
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
    for (const phase of PHASES) {
      expect(catalogRefreshProgressView(progress(phase), undefined, at(1))?.phaseLabel, phase).toBe(expected[phase]);
    }
  });

  it("starts the detail with the measured step when the producer names one", () => {
    const view = catalogRefreshProgressView(
      progress("rebuilding", { completed: 410_000, total: 540_000, unit: "records" }, { current: 3, total: 7 }),
      startedAt,
      at(12),
    );
    expect(view?.detail).toBe("Step 3 of 7 · 410,000 of 540,000 cards · running for 12s");
    expect(
      catalogRefreshProgressView(progress("packing", undefined, { current: 4, total: 7 }), undefined, at(1))?.detail,
    ).toBe("Step 4 of 7");
  });

  it("says Read for staging bytes and Downloaded in other phases", () => {
    const staging = catalogRefreshProgressView(
      progress("staging", { completed: 40 * 1024 * 1024, total: 100 * 1024 * 1024, unit: "bytes" }),
      startedAt,
      at(12),
    );
    expect(staging?.detail).toBe("Read 40.0 MiB of 100.0 MiB · running for 12s");
    expect(staging?.determinate).toEqual({ value: 40 * 1024 * 1024, maximum: 100 * 1024 * 1024 });
    expect(
      catalogRefreshProgressView(progress("staging", { completed: 2 * 1024 * 1024, unit: "bytes" }), startedAt, at(3))
        ?.detail,
    ).toBe("Read 2.0 MiB · running for 3s");
    expect(
      catalogRefreshProgressView(
        progress("downloading", { completed: 40 * 1024 * 1024, total: 100 * 1024 * 1024, unit: "bytes" }),
        startedAt,
        at(12),
      )?.detail,
    ).toBe("Downloaded 40.0 MiB of 100.0 MiB · running for 12s");
  });

  it("reports a records counter with a real total as a card fraction", () => {
    const view = catalogRefreshProgressView(
      progress("rebuilding", { completed: 410_000, total: 540_000, unit: "records" }),
      startedAt,
      at(20),
    );
    expect(view?.detail).toBe("410,000 of 540,000 cards · running for 20s");
    expect(view?.determinate).toEqual({ value: 410_000, maximum: 540_000 });
  });

  it("names every phase and shows elapsed time even when nothing is countable", () => {
    const labels = new Set<string>();
    for (const phase of PHASES) {
      const view = catalogRefreshProgressView(progress(phase), startedAt, at(181));
      expect(view, phase).not.toBeNull();
      expect(view!.detail).toBe("running for 3m 01s");
      expect(view!.determinate).toBeNull();
      labels.add(view!.phaseLabel);
    }
    // One distinct, non-empty label per measured phase.
    expect(labels.size).toBe(PHASES.length);
    for (const label of labels) expect(label.trim().length).toBeGreaterThan(0);
  });

  it("omits elapsed time instead of guessing it when the start is unknown", () => {
    const view = catalogRefreshProgressView(progress("staging", { completed: 5, unit: "records" }), undefined, at(12));
    expect(view?.detail).toBe("5 records processed");
    expect(catalogRefreshProgressView(progress("staging"), "not-a-timestamp", at(12))?.detail).toBe("");
    expect(elapsedMilliseconds(startedAt, Date.parse(startedAt) - 5_000)).toBe(-5_000);
    expect(formatElapsed(Number.NaN)).toBe("");
    expect(formatElapsed(-1)).toBe("");
  });

  it("shows nothing at all until the service has published a measured value", () => {
    expect(catalogRefreshProgressView(undefined, startedAt, at(5))).toBeNull();
  });

  it("never states a percentage, a weight, an estimate, or a remaining time", () => {
    const counters: Array<CatalogRefreshProgress["counter"]> = [
      undefined,
      { completed: 0, total: 100, unit: "bytes" },
      { completed: 100, total: 100, unit: "bytes" },
      { completed: 0, unit: "records" },
      { completed: 7_654_321, unit: "records" },
      { completed: 410_000, total: 540_000, unit: "records" },
    ];
    for (const phase of PHASES) {
      for (const counter of counters) {
        const view = catalogRefreshProgressView(progress(phase, counter), startedAt, at(42))!;
        const text = `${view.phaseLabel} ${view.detail}`;
        expect(text, text).not.toMatch(/%/);
        expect(text, text).not.toMatch(/\b(eta|estimate|estimated|remaining|left|percent|average|about|approx)/i);
        // A determinate value is only ever the measured pair itself.
        if (view.determinate) {
          expect(view.determinate.value).toBe(counter!.completed);
          expect(view.determinate.maximum).toBe(counter!.total);
        } else {
          expect(counter?.total).toBeUndefined();
        }
      }
    }
  });
});

describe("elapsed formatting", () => {
  it("reports seconds, minutes, and hours without ever exceeding its unit", () => {
    expect(formatElapsed(0)).toBe("0s");
    expect(formatElapsed(59_999)).toBe("59s");
    expect(formatElapsed(60_000)).toBe("1m 00s");
    expect(formatElapsed(3_599_000)).toBe("59m 59s");
    expect(formatElapsed(3_600_000)).toBe("1h 00m");
    expect(formatElapsed(7_320_000)).toBe("2h 02m");
  });
});

describe("running backup detail", () => {
  it("shows measured elapsed time and the background note, and omits elapsed time when the start is unknown", () => {
    expect(backupRunningDetail(startedAt, at(842))).toBe(
      "Running for 14m 02s. It runs in the background; you can keep using the app.",
    );
    expect(backupRunningDetail(undefined, at(842))).toBe("It runs in the background; you can keep using the app.");
  });
});

describe("two-step backup phase text", () => {
  it("keeps the unchanged wording when no phase is reported", () => {
    expect(backupPhaseView(undefined)).toEqual({
      status: "Creating and verifying backup",
      ariaLabel: "Creating and verifying local backup",
    });
  });

  it("does not mention verifying while only copying", () => {
    expect(backupPhaseView("copying")).toEqual({ status: "Copying backup", ariaLabel: "Copying local backup" });
  });

  it("speaks only about verification once copying has finished", () => {
    expect(backupPhaseView("verifying")).toEqual({
      status: "Copied, verifying…",
      ariaLabel: "Verifying local backup copy",
      detail: "The previous backup stays current until this one is verified.",
    });
  });

  it("never claims a running or verifying backup is already Verified", () => {
    for (const phase of [undefined, "copying", "verifying"] as const) {
      const view = backupPhaseView(phase);
      const runningText = `${view.status} ${view.ariaLabel} ${view.detail ?? ""} ${backupRunningDetail(startedAt, at(12))}`;
      expect(runningText, String(phase)).not.toContain("Verified");
    }
  });
});
