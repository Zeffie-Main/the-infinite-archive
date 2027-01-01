// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it } from "vitest";
import { applyAccentPreference } from "./accent-preference.js";
import { readCursorPreference, writeCursorPreference } from "./cursor-preference.js";

const root = document.documentElement;
const cursor = (name: string) => decodeURIComponent(root.style.getPropertyValue(`--cursor-${name}`));

beforeEach(() => {
  window.localStorage.clear();
  root.style.setProperty("--accent", "#d3a951");
  root.style.setProperty("--accent-bright", "#e3bd63");
});
afterEach(() => {
  root.removeAttribute("style");
  applyAccentPreference("gold");
});

it("draws every cursor in the accent, with the system cursor behind it", () => {
  applyAccentPreference("gold");
  for (const name of ["default", "pointer", "text", "not-allowed", "progress", "zoom-in", "help"]) {
    expect(cursor(name)).toMatch(new RegExp(`^url\\("data:image/svg\\+xml,<svg .+</svg>"\\) \\d+ \\d+, ${name}$`));
    const svg = cursor(name).match(/<svg.+<\/svg>/)![0];
    expect(new DOMParser().parseFromString(svg, "image/svg+xml").querySelector("parsererror")).toBeNull();
  }
  expect(cursor("default")).toContain("#d3a951");
  root.style.setProperty("--accent", "#5b8fd6");
  applyAccentPreference("blue");
  expect(cursor("default")).toContain("#5b8fd6");
  expect(cursor("default")).not.toContain("#d3a951");
});

it("goes back to the system cursors when turned off, also after an accent change", () => {
  writeCursorPreference(true);
  expect(cursor("pointer")).not.toBe("");
  writeCursorPreference(false);
  expect(readCursorPreference()).toBe(false);
  applyAccentPreference("blue");
  expect(cursor("pointer")).toBe("");
  expect(root.hasAttribute("data-custom-cursor")).toBe(false);
  writeCursorPreference(true);
  expect(readCursorPreference()).toBe(true);
  expect(root.hasAttribute("data-custom-cursor")).toBe(true);
  expect(cursor("pointer")).not.toBe("");
});
