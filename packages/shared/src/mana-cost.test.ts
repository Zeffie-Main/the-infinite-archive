import { describe, expect, it } from "vitest";
import { joinManaCostFaces } from "./mana-cost.js";

describe("joinManaCostFaces", () => {
  it("joins a modal double-faced card's two sourced costs", () => {
    expect(joinManaCostFaces(["{2}{U}", "{1}{B}"])).toBe("{2}{U} // {1}{B}");
  });

  it("shows only the front cost when the back face has no cost", () => {
    expect(joinManaCostFaces(["{2}{W}", ""])).toBe("{2}{W}");
    expect(joinManaCostFaces(["{2}{W}", "   "])).toBe("{2}{W}");
  });

  it("shows only the front cost when the back face cost is unknown", () => {
    expect(joinManaCostFaces(["{2}{W}", undefined])).toBe("{2}{W}");
    expect(joinManaCostFaces(["{2}{W}", null])).toBe("{2}{W}");
  });

  it("returns no cost when every face is missing", () => {
    expect(joinManaCostFaces([undefined, undefined])).toBe("");
    expect(joinManaCostFaces(["", ""])).toBe("");
    expect(joinManaCostFaces([])).toBe("");
  });

  it("joins both costs of a split card", () => {
    expect(joinManaCostFaces(["{1}{R}", "{2}{G}"])).toBe("{1}{R} // {2}{G}");
  });

  it("keeps a land's known empty cost empty", () => {
    expect(joinManaCostFaces([""])).toBe("");
  });
});
