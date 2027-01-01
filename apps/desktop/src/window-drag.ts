import type { BrowserWindow, Point, Rectangle, Screen, WebContents } from "electron";
import { isOwnWindow } from "./window-controls.js";

type DragScreen = Pick<Screen, "getCursorScreenPoint" | "getDisplayNearestPoint">;
const threshold = 4;
/** Enough of the top bar to grab again when the window is let go over the taskbar. */
const grabbable = 40;

/**
 * Moves the window with the pointer. Windows draws its own arrow over a native drag region,
 * so the page's top bar sends start, move and end instead while the app's cursors are on (#1582).
 * Letting go at the top edge maximises; at a side edge the window fills that half.
 */
export function createWindowDrag(screen: DragScreen) {
  let drag: { cursor: Point; bounds: Rectangle; moved: boolean } | undefined;
  let half: { at: Rectangle; before: Rectangle } | undefined;

  function begin(window: BrowserWindow): Rectangle {
    const { cursor, bounds } = drag!;
    const isHalf = half && (["x", "y", "width", "height"] as const).every((side) => half!.at[side] === bounds[side]);
    const before = window.isMaximized() ? window.getNormalBounds() : isHalf ? half!.before : undefined;
    half = undefined;
    if (!before) return bounds;
    if (window.isMaximized()) window.unmaximize();
    // The smaller window stays under the pointer, at the same share of its width.
    const x = Math.round(cursor.x - ((cursor.x - bounds.x) / bounds.width) * before.width);
    return { x, y: bounds.y, width: before.width, height: before.height };
  }

  return (window: BrowserWindow | undefined, sender: WebContents, phase: unknown): void => {
    if (!isOwnWindow(window, sender)) return;
    const cursor = screen.getCursorScreenPoint();
    if (phase === "start") {
      drag = window.isFullScreen() ? undefined : { cursor, bounds: window.getBounds(), moved: false };
      return;
    }
    if (!drag || (phase !== "move" && phase !== "end")) return;
    const { bounds: display, workArea } = screen.getDisplayNearestPoint(cursor);
    const place = (lowest: number) => {
      const { cursor: from, bounds } = drag!;
      const y = Math.min(Math.max(bounds.y + cursor.y - from.y, workArea.y), lowest);
      // The size is sent every time: a position alone drifts in size between screens with different scaling.
      window.setBounds({ ...bounds, x: bounds.x + cursor.x - from.x, y });
    };
    if (phase === "move") {
      if (!drag.moved) {
        if (Math.hypot(cursor.x - drag.cursor.x, cursor.y - drag.cursor.y) < threshold) return;
        drag.bounds = begin(window);
        drag.moved = true;
      }
      place(Number.POSITIVE_INFINITY);
      return;
    }
    if (drag.moved) {
      const left = cursor.x <= display.x;
      if (cursor.y <= workArea.y) {
        window.setBounds(drag.bounds);
        window.maximize();
      } else if (left || cursor.x >= display.x + display.width - 1) {
        const width = Math.floor(workArea.width / 2);
        window.setBounds({ ...workArea, x: left ? workArea.x : workArea.x + workArea.width - width, width });
        half = { at: window.getBounds(), before: drag.bounds };
      } else {
        place(workArea.y + workArea.height - grabbable);
      }
    }
    drag = undefined;
  };
}
