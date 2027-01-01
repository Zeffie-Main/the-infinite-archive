import { DECK_TITLE_MAX_LENGTH } from "@mtg-tool/shared";
import { describe, expect, it } from "vitest";
import { deckNames } from "./deck-names.js";

describe("deckNames", () => {
  it.each([
    [["Miirym, Sentinel Wyrm"], ["Dragons"], ["Miirym, Sentinel Wyrm", "Miirym's Hoard", "Fire and Wings"]],
    [["Kaalia of the Vast"], ["angel"], ["Kaalia of the Vast", "Kaalia's Host", "Wings of Hope"]],
    [["The Ur-Dragon"], ["dragon"], ["The Ur-Dragon", "The Ur-Dragon's Hoard", "Fire and Wings"]],
    [
      ["Esika, God of the Tree // The Prismatic Bridge"],
      ["dragon"],
      ["Esika, God of the Tree // The Prismatic Bridge", "Esika's Hoard", "Fire and Wings"],
    ],
    [
      ["Tymna the Weaver", "Thrasios, Triton Hero"],
      ["dragon"],
      ["Tymna the Weaver and Thrasios, Triton Hero", "Tymna's Hoard", "Fire and Wings"],
    ],
    [
      ["Yuriko, the Tiger's Shadow"],
      ["unusual theme"],
      ["Yuriko, the Tiger's Shadow", expect.stringMatching(/^Yuriko's /), "Unusual Theme Takeover"],
    ],
    [
      ["Atraxa, Grand Unifier"],
      [],
      ["Atraxa, Grand Unifier", expect.stringMatching(/^Atraxa's /), "All Eyes on Atraxa"],
    ],
  ])("generates names for %s", (commanders, themes, expected) => {
    expect(
      deckNames(
        commanders.map((name) => ({ name })),
        themes,
      ),
    ).toEqual(expected);
  });

  it("always returns three distinct bounded deterministic names, including collisions and long names", () => {
    for (const name of ["A".repeat(1000), "Fire and Wings", "", "All Eyes on X"]) {
      const input = [{ name }];
      for (const themes of [[], ["dragon"], ["x".repeat(1000)]]) {
        const result = deckNames(input, themes);
        expect(result).toHaveLength(3);
        expect(new Set(result).size).toBe(3);
        expect(result.every((value) => value.length <= DECK_TITLE_MAX_LENGTH && value.length > 0)).toBe(true);
        expect(deckNames(input, themes)).toEqual(result);
      }
    }
  });
});
