export type ArrowKeyEvent = {
  key: string;
  altKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  shiftKey: boolean;
  target: unknown;
};

/** -1 / 1 when an arrow key should step the visible preview; null for typing, modifiers or a hidden preview. */
export function previewArrowStep(event: ArrowKeyEvent, previewVisible: boolean): -1 | 1 | null {
  if (!previewVisible || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  if ((event.target as { closest?: (selector: string) => unknown } | null)?.closest?.("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return null;
  return event.key === "ArrowLeft" ? -1 : event.key === "ArrowRight" ? 1 : null;
}
