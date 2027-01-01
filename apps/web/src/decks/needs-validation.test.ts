import { describe, expect, it } from "vitest";
import { needsValidation } from "./needs-validation.js";

describe("needsValidation", () => {
  const complete = {
    format: "commander-paper-multiplayer",
    playableQuantity: 100,
    hasCommander: true,
    validated: false,
  };
  it("only flags complete formatted decks without a stored result", () => {
    expect(needsValidation(complete)).toBe(true);
    expect(needsValidation({ ...complete, playableQuantity: 99 })).toBe(false);
    expect(needsValidation({ ...complete, hasCommander: false })).toBe(false);
    expect(needsValidation({ ...complete, format: "no-format" })).toBe(false);
    expect(needsValidation({ ...complete, format: "modern-paper" })).toBe(false);
    expect(needsValidation({ ...complete, format: undefined })).toBe(false);
    expect(needsValidation({ ...complete, validated: true })).toBe(false);
  });
});
