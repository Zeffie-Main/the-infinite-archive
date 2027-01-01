import { describe, expect, it } from "vitest";
import { cardCropClass } from "./card-crop.js";

describe("cardCropClass", () => {
  it("crops planeswalkers, Sagas, Classes and Cases to art only", () => {
    expect(cardCropClass("Legendary Planeswalker — Sample")).toBe("card-crop card-crop--planeswalker");
    expect(cardCropClass("Enchantment — Saga")).toBe("card-crop card-crop--saga");
    expect(cardCropClass("Enchantment Creature — Saga Dragon")).toBe("card-crop card-crop--saga");
    expect(cardCropClass("Enchantment — Class")).toBe("card-crop card-crop--class");
    expect(cardCropClass("Enchantment — Case")).toBe("card-crop card-crop--class");
  });

  it("keeps the default crop for ordinary cards and unknown type lines", () => {
    expect(cardCropClass("Creature — Human")).toBe("");
    expect(cardCropClass(null)).toBe("");
  });

  it("picks the crop from the shown face of a multi-face card", () => {
    const typeLine = "Legendary Creature — Elder Dragon // Legendary Planeswalker — Bolas";
    expect(cardCropClass(typeLine, 0)).toBe("");
    expect(cardCropClass(typeLine, 1)).toBe("card-crop card-crop--planeswalker");
    expect(cardCropClass(typeLine, -1)).toBe("");
  });
});
