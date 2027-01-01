import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AUTOMATIC_BACKUP_DELAY_MS, automaticBackupDue, scheduleAutomaticBackup } from "./automatic-backup.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("automaticBackupDue", () => {
  const now = new Date("2026-10-25T12:00:00.000Z");

  it("is due when no verified backup exists", () => {
    expect(automaticBackupDue(null, now)).toEqual({ due: true });
  });

  it("waits for the 24-hour gate", () => {
    expect(automaticBackupDue("2026-10-24T12:00:00.001Z", now)).toEqual({ due: false });
    expect(automaticBackupDue("2026-10-24T12:00:00.000Z", now)).toEqual({ due: true });
  });

  it("treats a future timestamp as clock skew instead of suppressing backups", () => {
    expect(automaticBackupDue("2026-10-26T12:00:00.000Z", now)).toEqual({ due: true });
  });

  it("does not turn an unreadable timestamp into a fresh claim", () => {
    expect(automaticBackupDue("not-a-time", now)).toEqual({
      due: false,
      reason: "The last verified backup time could not be read, so no automatic backup was started.",
    });
  });
});

describe("scheduleAutomaticBackup", () => {
  it("never starts when the setting is off", async () => {
    const start = vi.fn(async () => ({ accepted: true }));
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({
      check: async () => ({ enabled: false, due: true }),
      start,
      report,
    });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS * 3);
    expect(start).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({ state: "idle" });
    scheduler.cancel();
  });

  it("starts only after the 60-second delay", async () => {
    const start = vi.fn(async () => ({ accepted: true }));
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({
      check: async () => ({ enabled: true, due: true }),
      start,
      report,
    });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS - 1);
    expect(start).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1);
    expect(start).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith({ state: "started" });
    scheduler.cancel();
  });

  it("does nothing when the last verified backup is inside 24 hours", async () => {
    const start = vi.fn(async () => ({ accepted: true }));
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({
      check: async () => ({ enabled: true, due: false }),
      start,
      report,
    });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS);
    expect(start).not.toHaveBeenCalled();
    expect(report).toHaveBeenLastCalledWith({ state: "idle" });
    scheduler.cancel();
  });

  it("reports a visible skip when no folder is enrolled", async () => {
    const reason =
      "No backup folder is enrolled. Turn on backup replacement for a folder before automatic backups can run.";
    const start = vi.fn(async () => ({ accepted: false, reason }));
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({
      check: async () => ({ enabled: true, due: true }),
      start,
      report,
    });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS);
    expect(start).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith({ state: "skipped", reason });
    scheduler.cancel();
  });

  it("reports a failure once and never retries it", async () => {
    const start = vi.fn(async () => {
      throw new Error("authored backup failure");
    });
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({
      check: async () => ({ enabled: true, due: true }),
      start,
      report,
    });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS);
    expect(start).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenLastCalledWith({ state: "failed", reason: "authored backup failure" });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS * 48);
    expect(start).toHaveBeenCalledTimes(1);
    scheduler.cancel();
  });

  it("clears a timer that has not fired and never starts a backup", async () => {
    const start = vi.fn(async () => ({ accepted: true }));
    const check = vi.fn(async () => ({ enabled: true, due: true }));
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({ check, start, report });

    scheduler.cancel();
    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS * 2);
    expect(check).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(report).not.toHaveBeenCalled();
  });

  it("does not abort an automatic backup that already started", async () => {
    let startSignal: AbortSignal | undefined;
    let acceptStart!: (value: { accepted: boolean }) => void;
    const start = vi.fn(
      (signal: AbortSignal) =>
        new Promise<{ accepted: boolean }>((resolve) => {
          startSignal = signal;
          acceptStart = resolve;
        }),
    );
    const report = vi.fn();
    const scheduler = scheduleAutomaticBackup({
      check: async () => ({ enabled: true, due: true }),
      start,
      report,
    });

    await vi.advanceTimersByTimeAsync(AUTOMATIC_BACKUP_DELAY_MS);
    expect(start).toHaveBeenCalledTimes(1);
    expect(startSignal).toBeDefined();
    expect(startSignal!.aborted).toBe(false);
    scheduler.cancel();
    expect(startSignal!.aborted).toBe(false);
    acceptStart({ accepted: true });
    await Promise.resolve();
  });
});
