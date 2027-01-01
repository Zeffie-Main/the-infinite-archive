import type { BrowserWindow, WebContents } from "electron";

/** The trust boundary for window messages: only the app's own main window may send them. */
export function isOwnWindow(window: BrowserWindow | undefined, sender: WebContents): window is BrowserWindow {
  return Boolean(window && !window.isDestroyed() && sender === window.webContents);
}

/** Runs a window action only for a message from the app's own main window; the action name is a second check. */
export function applyWindowAction(window: BrowserWindow | undefined, sender: WebContents, action: unknown): boolean {
  if (!isOwnWindow(window, sender)) return false;
  if (action === "minimise") {
    window.minimize();
  } else if (action === "toggle-maximise") {
    if (window.isMaximized()) window.unmaximize();
    else window.maximize();
  } else if (action === "close") {
    // Goes through the close event, so close-choice still asks about maintenance.
    window.close();
  } else {
    return false;
  }
  return true;
}
