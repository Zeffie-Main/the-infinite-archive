// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { applyMotionPreference, readMotionPreference, writeMotionPreference } from "./motion-preference.js";

beforeEach(() => {
  window.localStorage.clear();
  applyMotionPreference("system");
});

it("defaults to following Windows with no root attribute", () => {
  expect(readMotionPreference()).toBe("system");
  expect(document.documentElement.dataset.motion).toBeUndefined();
});

it("stores Always animate and sets then clears the root attribute", () => {
  writeMotionPreference("always");
  expect(readMotionPreference()).toBe("always");
  expect(document.documentElement.dataset.motion).toBe("always");
  writeMotionPreference("system");
  expect(readMotionPreference()).toBe("system");
  expect(document.documentElement.dataset.motion).toBeUndefined();
});

it("ignores an unknown stored value", () => {
  window.localStorage.setItem("mtg-tool.motion.v1", "bogus");
  expect(readMotionPreference()).toBe("system");
});
