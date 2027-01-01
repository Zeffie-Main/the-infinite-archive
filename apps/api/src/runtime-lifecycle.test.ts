import { describe, expect, it } from "vitest";
import { createRuntimeLifecycle } from "./runtime-lifecycle.js";

function gate<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}

describe("owned production runtime lifecycle", () => {
  it("can close before any store admission begins", async () => {
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: async () => { throw new Error("Must not open after immediate close"); },
      build: async () => ({ close() {} }),
      listen: async () => {},
      report: stage => { events.push(stage); },
    });
    await runtime.close();
    expect(await runtime.ready).toBe("cancelled");
    expect(events).toEqual(["draining", "closed"]);
  });

  it("preserves admission failure even when the owner also requests close", async () => {
    const admission = gate<{ close(): void }>();
    let reject!: (error: Error) => void;
    const failedAdmission = Promise.race([admission.promise, new Promise<never>((_done, fail) => { reject = fail; })]);
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: () => failedAdmission,
      build: async () => ({ close() {} }),
      listen: async () => {},
      report: stage => { events.push(stage); },
    });
    await Promise.resolve();
    const closed = runtime.close();
    reject(new Error("Untrusted native layout"));
    await expect(runtime.ready).rejects.toThrow("Untrusted native layout");
    await expect(closed).rejects.toThrow("Untrusted native layout");
    expect(events).toEqual(["opening", "draining", "failed"]);
  });

  it("drains a just-built server without binding when close races construction", async () => {
    const built = gate<{ close(): void }>();
    const building = gate<void>();
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: async () => ({ close: () => { events.push("stores-closed"); } }),
      build: async () => { building.resolve(); return built.promise; },
      listen: async () => { throw new Error("Must not bind after cancellation"); },
      report: stage => { events.push(stage); },
    });
    await building.promise;
    const closed = runtime.close();
    built.resolve({ close: () => { events.push("http-closed"); } });
    expect(await runtime.ready).toBe("cancelled");
    await closed;
    expect(events.slice(-4)).toEqual(["draining", "http-closed", "stores-closed", "closed"]);
  });

  it("waits for startup admission before cancelling and never builds or listens", async () => {
    const opened = gate<{ close(): void }>();
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: () => opened.promise,
      build: async () => { throw new Error("Must not build after cancellation"); },
      listen: async () => { throw new Error("Must not listen after cancellation"); },
      report: stage => { events.push(stage); },
    });
    await Promise.resolve();
    const close = runtime.close();
    expect(events).toEqual(["opening"]);
    opened.resolve({ close: () => { events.push("stores-closed"); } });
    expect(await runtime.ready).toBe("cancelled");
    await close;
    expect(events).toEqual(["opening", "draining", "stores-closed", "closed"]);
  });

  it("closes HTTP requests/maintenance before stores and deduplicates repeated close", async () => {
    const drained = gate<void>();
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: async () => ({ close: () => { events.push("stores-closed"); } }),
      build: async () => ({ close: async () => { events.push("http-draining"); await drained.promise; } }),
      listen: async () => {},
      report: stage => { events.push(stage); },
    });
    expect(await runtime.ready).toBe("ready");
    const close = runtime.close();
    expect(runtime.close()).toBe(close);
    await Promise.resolve();
    await Promise.resolve();
    expect(events).not.toContain("stores-closed");
    drained.resolve();
    await close;
    expect(events.slice(-4)).toEqual(["draining", "http-draining", "stores-closed", "closed"]);
  });

  it.each(["build", "listen"] as const)("drains on %s failure without publishing readiness", async phase => {
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: async () => ({ close: () => { events.push("stores-closed"); } }),
      build: async () => {
        if (phase === "build") throw new Error("authored failure");
        return { close: () => { events.push("http-closed"); } };
      },
      listen: async () => { throw new Error("authored failure"); },
      report: stage => { events.push(stage); },
    });
    await expect(runtime.ready).rejects.toThrow("authored failure");
    expect(events).not.toContain("ready");
    expect(events.slice(-1)).toEqual(["failed"]);
    expect(events).toContain("stores-closed");
    if (phase === "listen") expect(events.indexOf("http-closed")).toBeLessThan(events.indexOf("stores-closed"));
  });

  it("retains stores after unconfirmed HTTP drainage and never reports clean close", async () => {
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: async () => ({ close: () => { events.push("stores-closed"); } }),
      build: async () => ({ close: () => { throw new Error("failed request drainage"); } }),
      listen: async () => {},
      report: stage => { events.push(stage); },
    });
    await runtime.ready;
    await expect(runtime.close()).rejects.toThrow("failed request drainage");
    expect(events).not.toContain("stores-closed");
    expect(events.slice(-2)).toEqual(["draining", "failed"]);
  });

  it("a close racing a bind never reports readiness", async () => {
    const binding = gate<void>();
    const listening = gate<void>();
    const events: string[] = [];
    const runtime = createRuntimeLifecycle({
      open: async () => ({ close() {} }),
      build: async () => ({ close() {} }),
      listen: async () => { listening.resolve(); await binding.promise; },
      report: stage => { events.push(stage); },
    });
    await listening.promise;
    const closed = runtime.close();
    binding.resolve();
    expect(await runtime.ready).toBe("cancelled");
    await closed;
    expect(events).not.toContain("ready");
    expect(events.slice(-1)).toEqual(["closed"]);
  });
});
