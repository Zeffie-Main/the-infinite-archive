/** How long the undo/redo window stays after the latest saved change. */
export const UNDO_WINDOW_MS = 10_000;

/** A click this close to the undo or redo button must not dismiss the window. */
export const UNDO_DEAD_ZONE_PX = 12;

/** Whether a click lands on or within the margin around one of the toast's buttons. */
export function isUndoDeadZone(x: number, y: number, buttons: Iterable<Element>, margin = UNDO_DEAD_ZONE_PX): boolean {
  for (const button of buttons) {
    const rect = button.getBoundingClientRect();
    if (x >= rect.left - margin && x <= rect.right + margin && y >= rect.top - margin && y <= rect.bottom + margin)
      return true;
  }
  return false;
}
