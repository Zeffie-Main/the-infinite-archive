import { describe, expect, it } from "vitest";
import { isUndoDeadZone, UNDO_DEAD_ZONE_PX } from "./undo-window.js";

/** A button whose layout rectangle is 100..150 x 20..60. */
const button = (rect = { left: 100, top: 20, right: 150, bottom: 60 }) =>
  ({ getBoundingClientRect: () => rect }) as unknown as Element;

describe("isUndoDeadZone", () => {
  it("covers each button and the margin around it", () => {
    expect(isUndoDeadZone(125, 40, [button()])).toBe(true);
    expect(isUndoDeadZone(100 - UNDO_DEAD_ZONE_PX, 40, [button()])).toBe(true);
    expect(isUndoDeadZone(150 + UNDO_DEAD_ZONE_PX, 60 + UNDO_DEAD_ZONE_PX, [button()])).toBe(true);
    expect(isUndoDeadZone(100 - UNDO_DEAD_ZONE_PX - 1, 40, [button()])).toBe(false);
    expect(isUndoDeadZone(125, 20 - UNDO_DEAD_ZONE_PX - 1, [button()])).toBe(false);
    expect(isUndoDeadZone(150 + UNDO_DEAD_ZONE_PX + 1, 60 + UNDO_DEAD_ZONE_PX + 1, [button()])).toBe(false);
  });

  it("checks every button and ignores an empty set", () => {
    const undo = button({ left: 10, top: 10, right: 40, bottom: 40 });
    const redo = button({ left: 100, top: 10, right: 130, bottom: 40 });
    expect(isUndoDeadZone(115, 25, [undo, redo])).toBe(true);
    expect(isUndoDeadZone(70, 25, [undo, redo])).toBe(false);
    expect(isUndoDeadZone(70, 25, [])).toBe(false);
  });
});
