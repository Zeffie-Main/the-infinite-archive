// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import { readDeckFormatPreference, writeDeckFormatPreference } from "./deck-format-preference.js";

beforeEach(() => {
  window.localStorage.clear();
});

it("defaults to Commander", () => {
  expect(readDeckFormatPreference()).toBe("commander-paper-multiplayer");
});

it("stores and reads each deck format", () => {
  writeDeckFormatPreference("modern-paper");
  expect(readDeckFormatPreference()).toBe("modern-paper");
  expect(window.localStorage.getItem("mtg-tool.deck-format.v1")).toBe("modern-paper");
  writeDeckFormatPreference("no-format");
  expect(readDeckFormatPreference()).toBe("no-format");
  writeDeckFormatPreference("commander-paper-multiplayer");
  expect(readDeckFormatPreference()).toBe("commander-paper-multiplayer");
});

it("ignores an unknown stored deck format", () => {
  window.localStorage.setItem("mtg-tool.deck-format.v1", "bogus");
  expect(readDeckFormatPreference()).toBe("commander-paper-multiplayer");
});
