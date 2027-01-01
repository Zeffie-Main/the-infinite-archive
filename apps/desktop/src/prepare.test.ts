import { describe, expect, it, vi } from "vitest";
import { isPrepareRequest, prepareStore, type PrepareEngine } from "./prepare.js";

function engine(overrides: Partial<PrepareEngine> = {}): PrepareEngine {
  return {
    firstRunComplete: Promise.resolve(),
    exited: new Promise(() => undefined),
    close: vi.fn(async () => ({ timedOut: false })),
    stop: vi.fn(async () => ({ timedOut: false })),
    ...overrides,
  };
}

function steps(
  overrides: {
    hasSelection?: boolean;
    engine?: PrepareEngine;
    isPreparing?: () => Promise<boolean>;
    timeoutMs?: number;
    pollMs?: number;
    recordVersion?: () => Promise<void>;
  } = {},
) {
  const started = overrides.engine ?? engine();
  return {
    hasSelection: vi.fn(async () => overrides.hasSelection ?? false),
    start: vi.fn(async () => started),
    isPreparing: vi.fn(overrides.isPreparing ?? (async () => true)),
    recordVersion: vi.fn(overrides.recordVersion ?? (async () => undefined)),
    ...(overrides.timeoutMs === undefined ? {} : { timeoutMs: overrides.timeoutMs }),
    ...(overrides.pollMs === undefined ? {} : { pollMs: overrides.pollMs }),
  };
}

describe("isPrepareRequest", () => {
  it("recognises --prepare among the arguments only", () => {
    expect(isPrepareRequest(["C:\\x\\The Infinite Archive.exe", "--prepare"])).toBe(true);
    expect(isPrepareRequest(["C:\\x\\The Infinite Archive.exe"])).toBe(false);
  });
});

describe("prepareStore", () => {
  it("starts nothing when a selection already exists", async () => {
    const s = steps({ hasSelection: true });
    await prepareStore(s);
    expect(s.start).not.toHaveBeenCalled();
    expect(s.recordVersion).not.toHaveBeenCalled();
  });

  it("closes the engine before recording the version", async () => {
    const e = engine();
    const s = steps({ engine: e });
    await prepareStore(s);
    expect(e.close).toHaveBeenCalledWith(10_000);
    expect(e.stop).not.toHaveBeenCalled();
    expect(s.recordVersion).toHaveBeenCalledOnce();
    expect(vi.mocked(e.close).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(s.recordVersion).mock.invocationCallOrder[0]!,
    );
  });

  it("rejects when the engine exits, stops it and records nothing", async () => {
    const e = engine({
      firstRunComplete: new Promise(() => undefined),
      exited: Promise.resolve({ code: 1, signal: null }),
    });
    const s = steps({ engine: e });
    await expect(prepareStore(s)).rejects.toThrow("The card engine stopped before the card database was ready");
    expect(e.stop).toHaveBeenCalledWith(10_000);
    expect(s.recordVersion).not.toHaveBeenCalled();
  });

  it("rejects at the time limit, stops the engine and records nothing", async () => {
    const e = engine({ firstRunComplete: new Promise(() => undefined) });
    const s = steps({ engine: e, timeoutMs: 10 });
    await expect(prepareStore(s)).rejects.toThrow("The card database was not ready in time");
    expect(e.stop).toHaveBeenCalledWith(10_000);
    expect(s.recordVersion).not.toHaveBeenCalled();
  });

  it("rejects a close timeout, stops the engine and records nothing", async () => {
    const e = engine({ close: vi.fn(async () => ({ timedOut: true })) });
    const s = steps({ engine: e });
    await expect(prepareStore(s)).rejects.toThrow("The card engine did not close in time");
    expect(e.stop).toHaveBeenCalledWith(10_000);
    expect(s.recordVersion).not.toHaveBeenCalled();
  });

  it("rejects when the included card data cannot be used, stops it and records nothing", async () => {
    const e = engine({ firstRunComplete: new Promise(() => undefined) });
    const s = steps({ engine: e, isPreparing: async () => false, pollMs: 5, timeoutMs: 250 });
    await expect(prepareStore(s)).rejects.toThrow("The included card data could not be used");
    expect(e.stop).toHaveBeenCalledWith(10_000);
    expect(s.recordVersion).not.toHaveBeenCalled();
  });

  it("keeps waiting when the status call throws and then succeeds", async () => {
    let finishes!: () => void;
    const firstRunComplete = new Promise<void>((resolve) => {
      finishes = resolve;
    });
    let calls = 0;
    let reachedSecond!: () => void;
    const secondCall = new Promise<void>((resolve) => {
      reachedSecond = resolve;
    });
    const isPreparing = vi.fn(async () => {
      calls += 1;
      if (calls === 1) throw new Error("busy");
      reachedSecond();
      return true;
    });
    const e = engine({ firstRunComplete });
    const s = steps({ engine: e, isPreparing, pollMs: 5 });
    const run = prepareStore(s);
    await secondCall;
    finishes();
    await run;
    expect(e.close).toHaveBeenCalledWith(10_000);
    expect(e.stop).not.toHaveBeenCalled();
    expect(s.recordVersion).toHaveBeenCalledOnce();
  });

  it("succeeds when completion arrives just after a false answer", async () => {
    let finishes!: () => void;
    const firstRunComplete = new Promise<void>((resolve) => {
      finishes = resolve;
    });
    const isPreparing = vi.fn(async () => {
      setTimeout(finishes, 5);
      return false;
    });
    const e = engine({ firstRunComplete });
    const s = steps({ engine: e, isPreparing, pollMs: 100 });
    await prepareStore(s);
    expect(e.close).toHaveBeenCalledWith(10_000);
    expect(e.stop).not.toHaveBeenCalled();
    expect(s.recordVersion).toHaveBeenCalledOnce();
  });

  it("clears polling timers on every exit path", async () => {
    vi.useFakeTimers();
    try {
      await prepareStore(steps({ pollMs: 100 }));
      expect(vi.getTimerCount()).toBe(0);

      const exitedEngine = engine({
        firstRunComplete: new Promise(() => undefined),
        exited: Promise.resolve({ code: 1, signal: null }),
      });
      await expect(prepareStore(steps({ engine: exitedEngine, pollMs: 100 }))).rejects.toThrow(
        "The card engine stopped before the card database was ready",
      );
      expect(vi.getTimerCount()).toBe(0);

      const timedEngine = engine({ firstRunComplete: new Promise(() => undefined) });
      const timed = expect(prepareStore(steps({ engine: timedEngine, pollMs: 100, timeoutMs: 250 }))).rejects.toThrow(
        "The card database was not ready in time",
      );
      await vi.advanceTimersByTimeAsync(250);
      await timed;
      expect(vi.getTimerCount()).toBe(0);

      const falseEngine = engine({ firstRunComplete: new Promise(() => undefined) });
      const failed = expect(
        prepareStore(steps({ engine: falseEngine, isPreparing: async () => false, pollMs: 100, timeoutMs: 1_000 })),
      ).rejects.toThrow("The included card data could not be used");
      await vi.advanceTimersByTimeAsync(100);
      await failed;
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
