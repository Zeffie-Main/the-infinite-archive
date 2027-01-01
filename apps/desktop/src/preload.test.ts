import { describe, expect, it, vi } from "vitest";

const electron = vi.hoisted(() => ({
  exposeInMainWorld: vi.fn(),
  invoke: vi.fn(),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));
vi.mock("electron", () => ({
  contextBridge: { exposeInMainWorld: electron.exposeInMainWorld },
  ipcRenderer: {
    invoke: electron.invoke,
    send: electron.send,
    on: electron.on,
    removeListener: electron.removeListener,
  },
}));

type Bridge = {
  onCloseRequest: (decide: () => Promise<boolean | "unsaved">) => () => void;
  pickFolder: () => Promise<string | undefined>;
  windowControls: {
    minimise: () => void;
    toggleMaximise: () => void;
    close: () => void;
    onMaximisedChange: (listener: (maximised: boolean) => void) => () => void;
  };
};

let bridge: Bridge | undefined;
let closeRequestHandler: ((event: unknown, id: string) => void) | undefined;

async function loadBridge(): Promise<Bridge> {
  await import("./preload.js");
  bridge ??= electron.exposeInMainWorld.mock.calls[0]?.[1] as Bridge;
  // The module loads once, so its listener is only visible on the first call.
  closeRequestHandler ??= electron.on.mock.calls.find(([channel]) => channel === "archive:close-request")?.[1];
  return bridge;
}

describe("preload", () => {
  it.each([["win32"], ["linux"]])("offers the app's own window drag on Windows only (%s)", async (platform) => {
    vi.resetModules();
    const own = Object.getOwnPropertyDescriptor(process, "platform")!;
    Object.defineProperty(process, "platform", { ...own, value: platform });
    try {
      await import("./preload.js");
      const controls = electron.exposeInMainWorld.mock.calls.at(-1)?.[1].windowControls;
      controls.drag?.("start");
      expect(electron.send.mock.calls).toEqual(platform === "win32" ? [["archive:window-drag", "start"]] : []);
    } finally {
      Object.defineProperty(process, "platform", own);
      vi.clearAllMocks();
      vi.resetModules();
    }
  });

  it("exposes the folder picker on the archive channel", async () => {
    electron.invoke.mockResolvedValue("D:\\Archive Backups");
    const bridge = await loadBridge();
    expect(electron.exposeInMainWorld).toHaveBeenCalledWith("archiveShell", {
      pickFolder: expect.any(Function),
      onCloseRequest: expect.any(Function),
      windowControls: expect.any(Object),
    });
    await expect(bridge.pickFolder()).resolves.toBe("D:\\Archive Backups");
    expect(electron.invoke).toHaveBeenCalledWith("archive:pick-folder");
  });

  it("sends window actions and subscribes to maximise state", async () => {
    const bridge = await loadBridge();
    bridge.windowControls.minimise();
    bridge.windowControls.toggleMaximise();
    bridge.windowControls.close();
    expect(electron.send.mock.calls).toEqual([
      ["archive:window", "minimise"],
      ["archive:window", "toggle-maximise"],
      ["archive:window", "close"],
    ]);

    const listener = vi.fn();
    const unsubscribe = bridge.windowControls.onMaximisedChange(listener);
    expect(electron.on).toHaveBeenCalledWith("archive:window:maximised", expect.any(Function));
    const handler = electron.on.mock.calls[0]?.[1] as (event: unknown, maximised: boolean) => void;
    handler({}, true);
    expect(listener).toHaveBeenCalledWith(true);
    unsubscribe();
    expect(electron.removeListener).toHaveBeenCalledWith("archive:window:maximised", handler);
  });

  describe("close request (#1682)", () => {
    const request = async (id: string) => {
      closeRequestHandler?.({}, id);
      await new Promise((resolve) => setTimeout(resolve, 0));
    };
    const replies = () => electron.send.mock.calls.filter(([channel]) => channel === "archive:close-reply");

    it("answers no-guard at once when the page registered no decision", async () => {
      await loadBridge();
      electron.send.mockClear();
      await request("a");
      expect(replies()).toEqual([["archive:close-reply", "a", "no-guard"]]);
    });

    it("relays the page's decision: leave, unsaved, stay, and stay when it throws", async () => {
      const bridge = await loadBridge();
      electron.send.mockClear();
      bridge.onCloseRequest(async () => true);
      await request("b");
      bridge.onCloseRequest(async () => false);
      await request("c");
      bridge.onCloseRequest(async () => "unsaved");
      await request("d");
      bridge.onCloseRequest(() => Promise.reject(new Error("boom")));
      await request("e");
      expect(replies()).toEqual([
        ["archive:close-reply", "b", "leave"],
        ["archive:close-reply", "c", "stay"],
        ["archive:close-reply", "d", "unsaved"],
        ["archive:close-reply", "e", "stay"],
      ]);
    });

    it("passes unsaved through and still replies stay when the decision rejects", async () => {
      const bridge = await loadBridge();
      electron.send.mockClear();
      bridge.onCloseRequest(async () => "unsaved");
      await request("g");
      bridge.onCloseRequest(() => Promise.reject(new Error("boom")));
      await request("h");
      expect(replies()).toEqual([
        ["archive:close-reply", "g", "unsaved"],
        ["archive:close-reply", "h", "stay"],
      ]);
    });

    it("unsubscribing returns to no-guard, and a stale unsubscribe leaves a newer decision alone", async () => {
      const bridge = await loadBridge();
      electron.send.mockClear();
      const stop = bridge.onCloseRequest(async () => false);
      stop();
      await request("e");
      const stale = bridge.onCloseRequest(async () => false);
      bridge.onCloseRequest(async () => true);
      stale();
      await request("f");
      expect(replies()).toEqual([
        ["archive:close-reply", "e", "no-guard"],
        ["archive:close-reply", "f", "leave"],
      ]);
    });
  });
});
