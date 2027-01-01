import { describe, expect, it } from "vitest";
import { previewArrowStep, type ArrowKeyEvent } from "./preview-keys.js";

const key = (name: string, extra: Partial<ArrowKeyEvent> = {}): ArrowKeyEvent => ({
  key: name,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  shiftKey: false,
  target: { closest: () => null },
  ...extra,
});

describe("preview arrow keys", () => {
  it("steps a visible preview with plain arrows only", () => {
    expect(previewArrowStep(key("ArrowLeft"), true)).toBe(-1);
    expect(previewArrowStep(key("ArrowRight"), true)).toBe(1);
    expect(previewArrowStep(key("Escape"), true)).toBeNull();
  });
  it("does nothing for a hidden preview, typing in a field, or modified arrows (browser Back)", () => {
    expect(previewArrowStep(key("ArrowLeft"), false)).toBeNull();
    expect(previewArrowStep(key("ArrowLeft", { target: { closest: () => ({}) } }), true)).toBeNull();
    expect(previewArrowStep(key("ArrowLeft", { altKey: true }), true)).toBeNull();
  });
});
