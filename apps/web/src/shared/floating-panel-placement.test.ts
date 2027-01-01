import { describe, expect, it } from "vitest";
import { placeFloatingPanel } from "./floating-panel-placement.js";

const viewport = { width: 1280, height: 800 };

describe("placeFloatingPanel", () => {
  it("bounds a tall panel below its trigger", () => {
    expect(
      placeFloatingPanel({ top: 400, right: 500, bottom: 430 }, { width: 320, height: 900 }, viewport, "below-bounded"),
    ).toEqual({ left: 180, top: 438, maxHeight: 346 });
  });

  it("keeps the existing below placement by default", () => {
    const panel = { width: 320, height: 200 };
    const placed = placeFloatingPanel({ top: 120, right: 500, bottom: 150 }, panel, viewport);
    expect(placed).toEqual({ left: 180, top: 158 });
  });

  it("opens above a trigger with room and flips below when the top is crowded", () => {
    const panel = { width: 320, height: 200 };
    const roomy = placeFloatingPanel({ top: 400, right: 500, bottom: 430 }, panel, viewport, "above");
    expect(roomy.top).toBe(192);
    expect(roomy.maxHeight).toBe(376);

    const crowded = placeFloatingPanel({ top: 100, right: 500, bottom: 130 }, panel, viewport, "above");
    expect(crowded.top).toBe(138);
    expect(crowded.maxHeight).toBe(646);
  });

  it("caps a tall panel to the chosen side so it never covers the trigger", () => {
    const panel = { width: 288, height: 460 };
    const placed = placeFloatingPanel(
      { top: 250, right: 320, bottom: 294 },
      panel,
      {
        width: 320,
        height: 480,
      },
      "above",
    );
    // Neither side fits the natural panel; the roomier side wins and scrolls.
    expect(placed.top).toBe(16);
    expect(placed.maxHeight).toBe(226);
    expect(placed.top + (placed.maxHeight ?? 0)).toBeLessThanOrEqual(250 - 8);
  });

  it("reports an empty height when neither side has room", () => {
    const placed = placeFloatingPanel(
      { top: 20, right: 100, bottom: 40 },
      { width: 100, height: 100 },
      { width: 200, height: 60 },
      "above",
    );
    expect(placed).toEqual({ left: 16, top: 12, maxHeight: 0 });
  });

  it("clamps a panel wider than the viewport to the left margin", () => {
    const placed = placeFloatingPanel(
      { top: 100, right: 200, bottom: 130 },
      { width: 500, height: 100 },
      { width: 320, height: 480 },
      "above",
    );
    expect(placed.left).toBe(16);
  });
});
