import { contextBridge, type IpcRendererEvent, ipcRenderer } from "electron";

// Sandboxed preloads are CommonJS; the desktop package emits this as dist/preload.js.
// The page's close decision (#1682): true leaves, false stays, "unsaved" asks the shell's native question; without one (starting and error pages) the shell answers "no-guard" at once, so Close never waits on them.
let closeDecision: (() => Promise<boolean | "unsaved">) | undefined;
ipcRenderer.on("archive:close-request", (_event: IpcRendererEvent, id: string) => {
  const reply = (answer: "leave" | "stay" | "unsaved" | "no-guard") =>
    ipcRenderer.send("archive:close-reply", id, answer);
  const decide = closeDecision;
  if (!decide) return reply("no-guard");
  // A failed decision keeps the window open: losing a draft is worse than a stuck Close.
  void Promise.resolve()
    .then(decide)
    .then(
      (leave) => reply(leave === "unsaved" ? "unsaved" : leave ? "leave" : "stay"),
      () => reply("stay"),
    );
});

contextBridge.exposeInMainWorld("archiveShell", {
  pickFolder: (): Promise<string | undefined> => ipcRenderer.invoke("archive:pick-folder"),
  onCloseRequest: (decide: () => Promise<boolean | "unsaved">): (() => void) => {
    closeDecision = decide;
    return () => {
      if (closeDecision === decide) closeDecision = undefined;
    };
  },
  windowControls: {
    minimise: (): void => ipcRenderer.send("archive:window", "minimise"),
    toggleMaximise: (): void => ipcRenderer.send("archive:window", "toggle-maximise"),
    close: (): void => ipcRenderer.send("archive:window", "close"),
    // Elsewhere the native drag region stays: Wayland does not let an app place its own window.
    drag:
      process.platform === "win32"
        ? (phase: "start" | "move" | "end"): void => ipcRenderer.send("archive:window-drag", phase)
        : undefined,
    onMaximisedChange: (listener: (maximised: boolean) => void): (() => void) => {
      const handler = (_event: IpcRendererEvent, maximised: boolean) => listener(maximised);
      ipcRenderer.on("archive:window:maximised", handler);
      return () => ipcRenderer.removeListener("archive:window:maximised", handler);
    },
  },
});
