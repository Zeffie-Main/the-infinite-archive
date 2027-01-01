// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  readSpellbookRefreshPreference,
  spellbookRefreshKey,
  writeSpellbookRefreshPreference,
} from "./spellbook-refresh-preference.js";

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

it("defaults the automatic Spellbook lookup on and persists an explicit choice", () => {
  expect(readSpellbookRefreshPreference()).toBe(true);
  writeSpellbookRefreshPreference(false);
  expect(window.localStorage.getItem(spellbookRefreshKey)).toBe("off");
  expect(readSpellbookRefreshPreference()).toBe(false);
  writeSpellbookRefreshPreference(true);
  expect(readSpellbookRefreshPreference()).toBe(true);
});

it("keeps the default on when storage is unavailable", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  expect(readSpellbookRefreshPreference()).toBe(true);
  expect(() => writeSpellbookRefreshPreference(false)).not.toThrow();
});
