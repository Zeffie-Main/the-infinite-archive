// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { applyFoilPreference, readFoilPreference, toggleFoil, writeFoilPreference } from "./foil-preference.js";

beforeEach(() => {
  window.localStorage.clear();
  applyFoilPreference("full");
});

it("defaults to full with no root attribute", () => {
  expect(readFoilPreference()).toBe("full");
  expect(document.documentElement.dataset.foil).toBeUndefined();
});

it("stores dim and sets the root attribute", () => {
  writeFoilPreference("dim");
  expect(readFoilPreference()).toBe("dim");
  expect(document.documentElement.dataset.foil).toBe("dim");
});

it("stores off, clears the attribute when set back to full, and keeps the last shown level", () => {
  writeFoilPreference("dim");
  writeFoilPreference("off");
  expect(readFoilPreference()).toBe("off");
  expect(document.documentElement.dataset.foil).toBe("off");
  expect(window.localStorage.getItem("mtg-tool.foil-shown.v1")).toBe("dim");
  writeFoilPreference("full");
  expect(readFoilPreference()).toBe("full");
  expect(document.documentElement.dataset.foil).toBeUndefined();
  expect(window.localStorage.getItem("mtg-tool.foil-shown.v1")).toBe("full");
});

it("ignores an unknown stored value", () => {
  window.localStorage.setItem("mtg-tool.foil.v1", "bogus");
  expect(readFoilPreference()).toBe("full");
});

it("cycles dim -> toggle -> off -> toggle -> dim", () => {
  writeFoilPreference("dim");
  expect(toggleFoil()).toBe("off");
  expect(readFoilPreference()).toBe("off");
  expect(document.documentElement.dataset.foil).toBe("off");
  expect(toggleFoil()).toBe("dim");
  expect(readFoilPreference()).toBe("dim");
  expect(document.documentElement.dataset.foil).toBe("dim");
});
