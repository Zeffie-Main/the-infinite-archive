import { describe, expect, it } from "vitest";
import {
  binderAccentColorSchema,
  binderAccentColors,
  binderCoverImageSchema,
  binderCoverImageMaxBytes,
  parseBinderCoverImage,
} from "./binder-presentation.js";

const PRINTING_ID = "11111111-1111-4111-8111-111111111111";

describe("binder presentation contracts", () => {
  it("accepts every recorded ManaBox palette color and canonicalizes its case", () => {
    expect(binderAccentColors).toHaveLength(21);
    for (const entry of binderAccentColors) {
      expect(binderAccentColorSchema.parse(entry.hex.toLowerCase())).toBe(entry.hex);
    }
  });

  it("refuses a color outside the palette or a malformed hex value", () => {
    for (const value of ["#123456", "red", "#F44336 ", "#F4433", "rgb(244, 67, 54)"])
      expect(() => binderAccentColorSchema.parse(value)).toThrow();
    expect(() => binderAccentColorSchema.parse("#123456")).toThrow(
      "Binder color must be one of the supported palette colors",
    );
  });

  it("accepts only the guarded local image reference, not bytes or provider URLs", () => {
    expect(binderCoverImageSchema.parse(`/api/images/${PRINTING_ID}/-1/normal`)).toBe(
      `/api/images/${PRINTING_ID}/-1/normal`,
    );
    expect(binderCoverImageSchema.parse(`/api/images/${PRINTING_ID}/20/small`)).toBe(
      `/api/images/${PRINTING_ID}/20/small`,
    );
    for (const value of [
      `https://cards.scryfall.io/normal/${PRINTING_ID}.jpg`,
      `data:image/png;base64,${"A".repeat(64)}`,
      "/api/images/not-a-printing/-1/normal",
      `/api/images/${PRINTING_ID}/-1/original`,
      `/api/images/${PRINTING_ID}/-2/normal`,
      `/api/images/${PRINTING_ID}/21/normal`,
      `/api/images/${PRINTING_ID}/99/normal`,
    ])
      expect(() => binderCoverImageSchema.parse(value)).toThrow();
    expect(parseBinderCoverImage(`/api/images/${PRINTING_ID}/20/normal`)).toEqual({
      printingId: PRINTING_ID,
      faceIndex: 20,
      size: "normal",
    });
  });

  it("bounds the reference size so an embedded image cannot enter the record", () => {
    expect(binderCoverImageSchema.safeParse("x".repeat(binderCoverImageMaxBytes + 1)).success).toBe(false);
    expect(binderCoverImageMaxBytes).toBeLessThan(1024);
  });
});
