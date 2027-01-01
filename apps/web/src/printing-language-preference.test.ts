// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import {
  printingLanguageKey,
  readPrintingLanguagePreference,
  writePrintingLanguagePreference,
} from "./printing-language-preference.js";

afterEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

it("defaults other languages off and persists an explicit choice", () => {
  expect(readPrintingLanguagePreference()).toBe(false);
  writePrintingLanguagePreference(true);
  expect(window.localStorage.getItem(printingLanguageKey)).toBe("on");
  expect(readPrintingLanguagePreference()).toBe(true);
  writePrintingLanguagePreference(false);
  expect(readPrintingLanguagePreference()).toBe(false);
});

it("keeps the default when storage is unavailable", () => {
  vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw new Error("storage unavailable");
  });
  expect(readPrintingLanguagePreference()).toBe(false);
  expect(() => writePrintingLanguagePreference(true)).not.toThrow();
});
