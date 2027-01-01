import { describe, expect, it, vi } from "vitest";
import type { MaintenanceJob } from "./close-choice.js";
import {
  askRendererToClose,
  closeReplyChannel,
  closeRequestChannel,
  createCloseFlow,
  isQuitRequest,
  type CloseAnswer,
} from "./close-guard.js";

type Listener = (event: { sender: unknown }, id: unknown, answer: unknown) => void;

function harness(overrides: { crashed?: boolean; destroyed?: boolean } = {}) {
  const listeners = new Map<string, Listener>();
  const contentsEvents = new Map<string, () => void>();
  const contents = {
    send: vi.fn(),
    isDestroyed: () => overrides.destroyed ?? false,
    isCrashed: () => overrides.crashed ?? false,
    once: vi.fn((event: string, listener: () => void) => contentsEvents.set(event, listener)),
    removeListener: vi.fn(),
  };
  const ipc = {
    on: vi.fn((channel: string, listener: Listener) => listeners.set(channel, listener)),
    removeListener: vi.fn((channel: string) => listeners.delete(channel)),
  };
  const reply = (answer: unknown, options: { sender?: unknown; id?: unknown } = {}) =>
    listeners.get(closeReplyChannel)?.(
      { sender: "sender" in options ? options.sender : contents },
      "id" in options ? options.id : "req-1",
      answer,
    );
  return { contents, ipc, listeners, contentsEvents, reply };
}

describe("isQuitRequest", () => {
  it("recognises --quit among the relaunch arguments only", () => {
    expect(isQuitRequest(["C:\\x\\The Infinite Archive.exe", "--quit"])).toBe(true);
    expect(isQuitRequest(["C:\\x\\The Infinite Archive.exe"])).toBe(false);
  });
});

describe("askRendererToClose", () => {
  it.each([
    ["leave", "leave"],
    ["no-guard", "leave"],
    ["unsaved", "unsaved"],
    ["stay", "stay"],
    ["anything else", "stay"],
  ])("answer %s resolves %s", async (answer, expected) => {
    const h = harness();
    const result = askRendererToClose(h.contents, h.ipc, "req-1");
    expect(h.contents.send).toHaveBeenCalledWith(closeRequestChannel, "req-1");
    h.reply(answer);
    await expect(result).resolves.toBe(expected);
    expect(h.ipc.removeListener).toHaveBeenCalledWith(closeReplyChannel, expect.any(Function));
  });

  it("ignores a reply from another sender or for another request", async () => {
    const h = harness();
    let settled = false;
    const result = askRendererToClose(h.contents, h.ipc, "req-1").then((value) => {
      settled = value;
      return value;
    });
    h.reply("leave", { sender: {} });
    h.reply("leave", { id: "old" });
    await Promise.resolve();
    expect(settled).toBe(false);
    h.reply("stay");
    await expect(result).resolves.toBe("stay");
  });

  it("does not ask a crashed or destroyed renderer, and a renderer that goes away holds nothing", async () => {
    for (const state of [{ crashed: true }, { destroyed: true }]) {
      const h = harness(state);
      await expect(askRendererToClose(h.contents, h.ipc, "req-1")).resolves.toBe("leave");
      expect(h.contents.send).not.toHaveBeenCalled();
    }
    const h = harness();
    const result = askRendererToClose(h.contents, h.ipc, "req-1");
    h.contentsEvents.get("render-process-gone")?.();
    await expect(result).resolves.toBe("leave");
  });
});

describe("askRendererToClose with a frozen page", () => {
  it("settles leave on unresponsive, logs it and removes every listener", async () => {
    const h = harness();
    const log = vi.fn();
    const result = askRendererToClose(h.contents, h.ipc, "req-1", log);
    expect(h.contents.send).toHaveBeenCalledWith(closeRequestChannel, "req-1");
    h.contentsEvents.get("unresponsive")?.();
    await expect(result).resolves.toBe("leave");
    expect(log).toHaveBeenCalledWith("close-renderer-unresponsive");
    expect(h.listeners.size).toBe(0);
    expect(h.contents.removeListener.mock.calls.map(([event]) => event).sort()).toEqual([
      "destroyed",
      "render-process-gone",
      "unresponsive",
    ]);
  });
});

const backup: MaintenanceJob = { kind: "backup", progress: "copying" };

function flow(
  options: {
    job?: MaintenanceJob | null;
    renderer?: () => Promise<CloseAnswer>;
    unsavedConfirmed?: boolean;
    closing?: Promise<void>;
    maintenanceConfirmed?: boolean;
  } = {},
) {
  const ports = {
    maintenance: vi.fn(async () => options.job ?? null),
    handleMaintenance: vi.fn(async () => options.maintenanceConfirmed ?? false),
    askRenderer: vi.fn(options.renderer ?? (async () => "leave" as const)),
    confirmUnsaved: vi.fn(async () => options.unsavedConfirmed ?? false),
    shutdown: vi.fn(async () => undefined),
    closeCompletely: vi.fn(async () => undefined),
    closing: vi.fn(() => options.closing),
    log: vi.fn(),
  };
  return { ports, ...createCloseFlow<string>(ports) };
}

describe("close flow", () => {
  it("a clean page closes as today: ask once, then drain", async () => {
    const f = flow();
    await f.requestClose("window");
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).toHaveBeenCalledOnce();
  });

  it("a page that kept editing (unsaved Build draft, failed save or refused write) holds the window open", async () => {
    const f = flow({ renderer: async () => "stay" });
    await f.requestClose("window");
    expect(f.ports.shutdown).not.toHaveBeenCalled();
    expect(f.ports.log).toHaveBeenCalledWith("close-kept-open renderer-declined");
    // The window stays open, so a later Close asks again.
    await f.requestClose("window");
    expect(f.ports.askRenderer).toHaveBeenCalledTimes(2);
  });

  it("the page may save first: the drain waits for its answer", async () => {
    const { promise, resolve: answer } = Promise.withResolvers<CloseAnswer>();
    const f = flow({ renderer: () => promise });
    const closing = f.requestClose("window");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
    answer("leave");
    await closing;
    expect(f.ports.shutdown).toHaveBeenCalledOnce();
  });

  it("a repeated Close joins the open decision: one question, no second dialog, no drain", async () => {
    const { promise, resolve: answer } = Promise.withResolvers<CloseAnswer>();
    const f = flow({ renderer: () => promise });
    const first = f.requestClose("window");
    const second = f.requestClose("window");
    const third = f.requestClose("window");
    answer("stay");
    await Promise.all([first, second, third]);
    expect(f.ports.maintenance).toHaveBeenCalledOnce();
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
  });

  it.each(["tray", "cancel"])(
    "Close during a backup choosing %s keeps the window open without asking the page or closing",
    async () => {
      const f = flow({ job: backup });
      await f.requestClose("window");
      expect(f.ports.handleMaintenance).toHaveBeenCalledWith("window", backup);
      expect(f.ports.askRenderer).not.toHaveBeenCalled();
      expect(f.ports.closeCompletely).not.toHaveBeenCalled();
      expect(f.ports.shutdown).not.toHaveBeenCalled();
    },
  );

  it("confirmed Close completely asks the page and stops only when it agrees", async () => {
    const f = flow({ job: backup, maintenanceConfirmed: true });
    await f.requestClose("window");
    expect(f.ports.handleMaintenance).toHaveBeenCalledWith("window", backup);
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.closeCompletely).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
  });

  it("a declined Close completely leaves the app open and never closes completely", async () => {
    const f = flow({ job: backup, maintenanceConfirmed: true, renderer: async () => "stay" });
    await f.requestClose("window");
    expect(f.ports.handleMaintenance).toHaveBeenCalledWith("window", backup);
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.closeCompletely).not.toHaveBeenCalled();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
    expect(f.ports.log).toHaveBeenCalledWith("close-kept-open renderer-declined");
  });

  it("unsaved with confirmUnsaved false keeps the app open and does not shut down", async () => {
    const f = flow({ renderer: async () => "unsaved", unsavedConfirmed: false });
    await f.requestClose("window");
    expect(f.ports.confirmUnsaved).toHaveBeenCalledWith("window");
    expect(f.ports.shutdown).not.toHaveBeenCalled();
    expect(f.ports.log).toHaveBeenCalledWith("close-kept-open renderer-declined");
  });

  it("unsaved with confirmUnsaved true shuts down once", async () => {
    const f = flow({ renderer: async () => "unsaved", unsavedConfirmed: true });
    await f.requestClose("window");
    expect(f.ports.confirmUnsaved).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).toHaveBeenCalledOnce();
  });

  it("unsaved in the confirmed-maintenance path calls closeCompletely", async () => {
    const f = flow({
      job: backup,
      maintenanceConfirmed: true,
      renderer: async () => "unsaved",
      unsavedConfirmed: true,
    });
    await f.requestClose("window");
    expect(f.ports.confirmUnsaved).toHaveBeenCalledWith("window");
    expect(f.ports.closeCompletely).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
  });

  it("Quit asks about maintenance like Close, then the page, then drains", async () => {
    const f = flow();
    await f.requestQuit("window");
    expect(f.ports.maintenance).toHaveBeenCalledOnce();
    expect(f.ports.handleMaintenance).not.toHaveBeenCalled();
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).toHaveBeenCalledOnce();
  });

  it("Quit with a running backup asks handleMaintenance and does not shut down when declined", async () => {
    const f = flow({ job: backup, maintenanceConfirmed: false });
    await f.requestQuit("window");
    expect(f.ports.handleMaintenance).toHaveBeenCalledWith("window", backup);
    expect(f.ports.askRenderer).not.toHaveBeenCalled();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
  });

  it("a Quit during an open Close decision joins it: one maintenance call, one page ask", async () => {
    const { promise, resolve: answer } = Promise.withResolvers<CloseAnswer>();
    const f = flow({ renderer: () => promise });
    const closing = f.requestClose("window");
    const quitting = f.requestQuit("window");
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(f.ports.maintenance).toHaveBeenCalledOnce();
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    answer("leave");
    await Promise.all([closing, quitting]);
    expect(f.ports.maintenance).toHaveBeenCalledOnce();
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).toHaveBeenCalledOnce();
  });

  it("Quit holds when the page keeps editing, and repeated Quit does not stack questions", async () => {
    const { promise, resolve: answer } = Promise.withResolvers<CloseAnswer>();
    const f = flow({ renderer: () => promise });
    const first = f.requestQuit("window");
    const second = f.requestQuit("window");
    answer("stay");
    await Promise.all([first, second]);
    expect(f.ports.askRenderer).toHaveBeenCalledOnce();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
  });

  it("Quit without a window drains without asking", async () => {
    const f = flow();
    await f.requestQuit(undefined);
    expect(f.ports.maintenance).not.toHaveBeenCalled();
    expect(f.ports.askRenderer).not.toHaveBeenCalled();
    expect(f.ports.shutdown).toHaveBeenCalledOnce();
  });

  it("once shutdown has started both requests join it", async () => {
    const closing = Promise.resolve();
    const f = flow({ closing });
    await expect(f.requestClose("window")).resolves.toBeUndefined();
    await expect(f.requestQuit("window")).resolves.toBeUndefined();
    expect(f.ports.askRenderer).not.toHaveBeenCalled();
    expect(f.ports.shutdown).not.toHaveBeenCalled();
  });
});
