import type { BrowserWindow, WebContents } from "electron";
import { describe, expect, it, vi } from "vitest";
import { applyWindowAction } from "./window-controls.js";

function fakeWindow(maximised = false) {
  const window = {
    webContents: {},
    isDestroyed: vi.fn(() => false),
    isMaximized: vi.fn(() => maximised),
    minimize: vi.fn(),
    maximize: vi.fn(),
    unmaximize: vi.fn(),
    close: vi.fn(),
  };
  return window as unknown as BrowserWindow & typeof window;
}

describe("applyWindowAction", () => {
  it("ignores a message from a foreign sender", () => {
    const window = fakeWindow();
    expect(applyWindowAction(window, {} as WebContents, "close")).toBe(false);
    expect(window.close).not.toHaveBeenCalled();
    expect(window.minimize).not.toHaveBeenCalled();
  });

  it("acts on a message from the main window", () => {
    const window = fakeWindow();
    expect(applyWindowAction(window, window.webContents, "minimise")).toBe(true);
    expect(applyWindowAction(window, window.webContents, "close")).toBe(true);
    expect(window.minimize).toHaveBeenCalledOnce();
    expect(window.close).toHaveBeenCalledOnce();
  });

  it("toggles maximise from the current state", () => {
    const normal = fakeWindow();
    const maximised = fakeWindow(true);
    applyWindowAction(normal, normal.webContents, "toggle-maximise");
    applyWindowAction(maximised, maximised.webContents, "toggle-maximise");
    expect(normal.maximize).toHaveBeenCalledOnce();
    expect(normal.unmaximize).not.toHaveBeenCalled();
    expect(maximised.unmaximize).toHaveBeenCalledOnce();
    expect(maximised.maximize).not.toHaveBeenCalled();
  });

  it("ignores an unknown action, a destroyed window and a missing window", () => {
    const window = fakeWindow();
    expect(applyWindowAction(window, window.webContents, "explode")).toBe(false);
    window.isDestroyed.mockReturnValue(true);
    expect(applyWindowAction(window, window.webContents, "minimise")).toBe(false);
    expect(applyWindowAction(undefined, window.webContents, "minimise")).toBe(false);
    expect(window.minimize).not.toHaveBeenCalled();
  });
});
