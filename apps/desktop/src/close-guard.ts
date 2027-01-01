import { randomUUID } from "node:crypto";
import { decideClose, type MaintenanceJob } from "./close-choice.js";

/**
 * Close and Quit ask the renderer whether it is safe to leave before the sidecar drains (#1682).
 * `BrowserWindow.destroy()` skips beforeunload, so the page's own unload guard never ran; an
 * explicit round trip also lets the page flush a pending autosave or show its Save / Leave /
 * Keep editing decision instead of only a browser prompt.
 */
export const closeRequestChannel = "archive:close-request";
export const closeReplyChannel = "archive:close-reply";

/** #1076: `desktop:install-local` relaunches the app with this flag to quit the running instance through before-quit. */
export function isQuitRequest(argv: readonly string[]): boolean {
  return argv.includes("--quit");
}

/** The slice of WebContents the round trip needs. */
export interface CloseContents {
  send(channel: string, ...args: unknown[]): void;
  isDestroyed(): boolean;
  isCrashed(): boolean;
  once(event: "render-process-gone" | "destroyed" | "unresponsive", listener: () => void): unknown;
  removeListener(event: "render-process-gone" | "destroyed" | "unresponsive", listener: () => void): unknown;
}

export interface CloseIpc {
  on(channel: string, listener: (event: { sender: unknown }, id: unknown, answer: unknown) => void): unknown;
  removeListener(
    channel: string,
    listener: (event: { sender: unknown }, id: unknown, answer: unknown) => void,
  ): unknown;
}

export type CloseAnswer = "leave" | "stay" | "unsaved";

/**
 * Resolves the page's answer: "leave" once its edits are saved or deliberately dropped, "stay" to
 * keep the window open, and "unsaved" when it could not save and the shell should ask. The preload
 * answers "no-guard" for a page that holds nothing (starting and error pages), which allows leaving.
 * A gone or frozen renderer holds nothing either. Only the window's own contents with the matching
 * request id can answer.
 */
export function askRendererToClose(
  contents: CloseContents,
  ipc: CloseIpc,
  id: string = randomUUID(),
  log?: (line: string) => void,
): Promise<CloseAnswer> {
  if (contents.isDestroyed() || contents.isCrashed()) return Promise.resolve("leave");
  return new Promise((resolve) => {
    const settle = (answer: CloseAnswer) => {
      ipc.removeListener(closeReplyChannel, onReply);
      if (!contents.isDestroyed()) {
        contents.removeListener("render-process-gone", gone);
        contents.removeListener("destroyed", gone);
        contents.removeListener("unresponsive", frozen);
      }
      resolve(answer);
    };
    const gone = () => settle("leave");
    // A frozen page cannot answer, and waiting would make Close hang; a page showing its dialog stays responsive.
    const frozen = () => {
      log?.("close-renderer-unresponsive");
      settle("leave");
    };
    const onReply = (event: { sender: unknown }, replyId: unknown, answer: unknown) => {
      if (event.sender !== contents || replyId !== id) return;
      if (answer === "leave" || answer === "no-guard") settle("leave");
      else if (answer === "unsaved") settle("unsaved");
      else settle("stay");
    };
    ipc.on(closeReplyChannel, onReply);
    contents.once("render-process-gone", gone);
    contents.once("destroyed", gone);
    contents.once("unresponsive", frozen);
    contents.send(closeRequestChannel, id);
  });
}

export interface CloseFlowPorts<Window> {
  /** Running maintenance, or null; a failed status read counts as idle. */
  maintenance(): Promise<MaintenanceJob | null>;
  /** The existing keep-in-tray / close-completely / cancel dialogs; true only when Close completely was confirmed. */
  handleMaintenance(window: Window, job: MaintenanceJob): Promise<boolean>;
  /** The renderer's answer: leave, stay, or unsaved so the shell can ask about closing without its changes. */
  askRenderer(window: Window): Promise<CloseAnswer>;
  /** The page could not save its deck changes: true only when the person chose to close without them. */
  confirmUnsaved(window: Window): Promise<boolean>;
  /** The existing sidecar drain and exit. */
  shutdown(): Promise<void>;
  /** Stop maintenance and exit at once after the person confirmed Close completely: ask the page first. */
  closeCompletely(): Promise<void>;
  /** Set once shutdown has started. */
  closing(): Promise<void> | undefined;
  log(line: string): void;
}

/**
 * Window close and Quit share one decision: check maintenance first (its dialogs are unchanged),
 * then ask the renderer, then drain or stop maintenance. A repeated request while a decision is
 * open joins it: no second dialog and no forced destroy. A Quit with no window drains directly.
 */
export function createCloseFlow<Window>(ports: CloseFlowPorts<Window>) {
  let decision: Promise<void> | undefined;
  const pageAllowsLeaving = async (window: Window): Promise<boolean> => {
    const answer = await ports.askRenderer(window);
    const allowed = answer === "leave" || (answer === "unsaved" && (await ports.confirmUnsaved(window)));
    if (!allowed) ports.log("close-kept-open renderer-declined");
    return allowed;
  };
  const closeWindow = async (window: Window): Promise<void> => {
    const job = await ports.maintenance();
    if (job && decideClose(job) === "ask") {
      if (!(await ports.handleMaintenance(window, job))) return;
      if (!(await pageAllowsLeaving(window))) return;
      await ports.closeCompletely();
      return;
    }
    if (await pageAllowsLeaving(window)) await ports.shutdown();
  };
  const request = (window: Window | undefined): Promise<void> => {
    const closing = ports.closing();
    if (closing) return closing;
    if (window === undefined) return ports.shutdown();
    decision ??= closeWindow(window).finally(() => {
      decision = undefined;
    });
    return decision;
  };
  return {
    requestClose(window: Window): Promise<void> {
      return request(window);
    },
    requestQuit(window: Window | undefined): Promise<void> {
      return request(window);
    },
  };
}
