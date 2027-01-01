import type { BrowserWindow, Rectangle, WebContents } from "electron";
import { expect, it, vi } from "vitest";
import { createWindowDrag } from "./window-drag.js";

const start = { x: 100, y: 100, width: 1000, height: 600 };

function setup(maximised = false) {
  const state = { cursor: { x: 0, y: 0 }, bounds: { ...start }, normal: { ...start }, maximised };
  if (maximised) state.bounds = { x: 0, y: 0, width: 1920, height: 1040 };
  const window = {
    webContents: {},
    isDestroyed: () => false,
    isFullScreen: vi.fn(() => false),
    isMaximized: () => state.maximised,
    getBounds: () => ({ ...state.bounds }),
    getNormalBounds: () => ({ ...state.normal }),
    setBounds: vi.fn((next: Rectangle) => {
      state.bounds = { ...next };
    }),
    maximize: vi.fn(() => {
      state.maximised = true;
    }),
    unmaximize: vi.fn(() => {
      state.maximised = false;
    }),
  };
  const drag = createWindowDrag({
    getCursorScreenPoint: () => ({ ...state.cursor }),
    getDisplayNearestPoint: () =>
      ({
        bounds: { x: 0, y: 0, width: 1920, height: 1080 },
        workArea: { x: 0, y: 0, width: 1920, height: 1040 },
      }) as Electron.Display,
  });
  const send = (phase: unknown, x: number, y: number, sender: unknown = window.webContents) => {
    state.cursor = { x, y };
    drag(window as unknown as BrowserWindow, sender as WebContents, phase);
  };
  return { state, window, send };
}

it("follows the pointer with an unchanged size, after a few pixels", () => {
  const { state, window, send } = setup();
  send("start", 300, 120);
  send("move", 302, 121);
  expect(window.setBounds).not.toHaveBeenCalled();
  send("move", 350, 160);
  expect(state.bounds).toEqual({ x: 150, y: 140, width: 1000, height: 600 });
  send("end", 360, 170);
  expect(state.bounds).toEqual({ x: 160, y: 150, width: 1000, height: 600 });
  send("move", 700, 700);
  expect(state.bounds.x).toBe(160);
});

it("a plain click moves nothing, not even at the screen's edge", () => {
  const { window, send } = setup();
  send("start", 300, 0);
  send("end", 300, 0);
  expect(window.setBounds).not.toHaveBeenCalled();
  expect(window.maximize).not.toHaveBeenCalled();
});

it("maximises at the top edge and keeps the earlier place to restore to", () => {
  const { state, window, send } = setup();
  send("start", 300, 120);
  send("move", 500, 5);
  expect(state.bounds.y).toBe(0);
  send("end", 500, 0);
  expect(window.maximize).toHaveBeenCalledOnce();
  expect(state.bounds).toEqual(start);
});

it("restores a maximised window under the pointer", () => {
  const { state, window, send } = setup(true);
  send("start", 960, 20);
  send("move", 960, 120);
  expect(window.unmaximize).toHaveBeenCalledOnce();
  expect(state.bounds).toEqual({ x: 460, y: 100, width: 1000, height: 600 });
});

it("fills half the screen at a side edge, and gets its size back on the next drag", () => {
  const { state, send } = setup();
  send("start", 300, 120);
  send("move", 1919, 400);
  send("end", 1919, 400);
  expect(state.bounds).toEqual({ x: 960, y: 0, width: 960, height: 1040 });
  send("start", 1440, 20);
  send("move", 1440, 60);
  expect(state.bounds).toEqual({ x: 940, y: 40, width: 1000, height: 600 });
  send("end", 1440, 60);
  send("start", 1440, 60);
  send("move", 0, 300);
  send("end", 0, 300);
  expect(state.bounds).toEqual({ x: 0, y: 0, width: 960, height: 1040 });
});

it("stays reachable above the taskbar", () => {
  const { state, send } = setup();
  send("start", 300, 105);
  send("move", 300, 1079);
  send("end", 300, 1079);
  expect(state.bounds.y).toBe(1000);
});

it("ignores a foreign sender, an unknown phase and a full screen window", () => {
  const { window, send } = setup();
  send("start", 300, 120, {});
  send("move", 500, 300);
  send("start", 300, 120);
  send("explode", 500, 300);
  expect(window.setBounds).not.toHaveBeenCalled();
  window.isFullScreen.mockReturnValue(true);
  send("start", 300, 120);
  send("move", 500, 300);
  expect(window.setBounds).not.toHaveBeenCalled();
});
