// @vitest-environment happy-dom
import { beforeEach, expect, it } from "vitest";
import {
  applyStartScreen,
  readStartScreenPreference,
  rememberStartScreen,
  resolveStartHash,
  type StartScreenPreference,
  writeStartScreenPreference,
} from "./start-screen-preference.js";

beforeEach(() => {
  window.localStorage.clear();
  window.history.replaceState(null, "", "/");
});

it("defaults to Home with nothing remembered", () => {
  expect(readStartScreenPreference()).toBe("home");
  expect(resolveStartHash("")).toBe("");
  expect(resolveStartHash("#")).toBe("#");
});

it("stores each start screen choice and reads it back", () => {
  for (const choice of ["home", "cards", "collection", "decks", "wishlist", "last-used"] as StartScreenPreference[]) {
    writeStartScreenPreference(choice);
    expect(readStartScreenPreference()).toBe(choice);
  }
  expect(window.localStorage.getItem("mtg-tool.start-screen.v1")).toBe("last-used");
});

it("ignores an unknown stored start screen value", () => {
  window.localStorage.setItem("mtg-tool.start-screen.v1", "bogus");
  expect(readStartScreenPreference()).toBe("home");
});

it.each([
  ["cards", "#cards"],
  ["collection", "#collection"],
  ["decks", "#decks"],
  ["wishlist", "#wishlist"],
])("opens an empty hash on %s as %s", (choice, expected) => {
  writeStartScreenPreference(choice as StartScreenPreference);
  expect(resolveStartHash("")).toBe(expected);
  expect(resolveStartHash("#")).toBe(expected);
});

it("leaves an empty hash alone for Home", () => {
  writeStartScreenPreference("home");
  expect(resolveStartHash("")).toBe("");
  expect(resolveStartHash("#")).toBe("#");
});

it("keeps an existing route instead of applying the start screen", () => {
  writeStartScreenPreference("decks");
  expect(resolveStartHash("#wishlist")).toBe("#wishlist");
  expect(resolveStartHash("#cards/card/abc?printing=def")).toBe("#cards/card/abc?printing=def");
  window.history.replaceState(null, "", "/#collection");
  applyStartScreen();
  expect(window.location.hash).toBe("#collection");
});

it("opens the last used screen and falls back to Home when none is remembered", () => {
  writeStartScreenPreference("last-used");
  expect(resolveStartHash("")).toBe("");
  rememberStartScreen("wishlist");
  expect(resolveStartHash("")).toBe("#wishlist");
  window.localStorage.setItem("mtg-tool.last-screen.v1", "bogus");
  expect(resolveStartHash("")).toBe("");
});

it("replaces a bare address with the chosen start screen", () => {
  writeStartScreenPreference("decks");
  applyStartScreen();
  expect(window.location.hash).toBe("#decks");
});
