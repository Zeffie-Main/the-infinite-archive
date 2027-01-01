export type FloatingPanelTriggerRect = Pick<DOMRect, "top" | "right" | "bottom">;
export type FloatingPanelSize = { width: number; height: number };
export type FloatingPanelViewport = { width: number; height: number };
export type FloatingPanelPlacement = { left: number; top: number; maxHeight?: number };

const viewportMargin = 16;
const triggerGap = 8;

/** Convert viewport measurements to the CSS pixels used by a zoomed fixed panel. */
export function placeViewportPanel(
  panel: HTMLElement,
  triggerRect: FloatingPanelTriggerRect,
  screenSize: FloatingPanelSize,
  preferredSide?: "above" | "below" | "below-bounded",
): FloatingPanelPlacement {
  const scale = panel.currentCSSZoom ?? 1;
  return placeFloatingPanel(
    { top: triggerRect.top / scale, right: triggerRect.right / scale, bottom: triggerRect.bottom / scale },
    { width: screenSize.width / scale, height: screenSize.height / scale },
    { width: window.innerWidth / scale, height: window.innerHeight / scale },
    preferredSide,
  );
}

export function placeContextMenu(menu: HTMLElement, x: number, y: number) {
  const scale = menu.currentCSSZoom ?? 1;
  const { width, height } = menu.getBoundingClientRect();
  return {
    left: Math.min(Math.max(8, x / scale), (window.innerWidth - width) / scale - 8),
    top: Math.min(Math.max(8, y / scale), (window.innerHeight - height) / scale - 8),
  };
}

/**
 * Place a fixed-position panel beside its trigger. The panel prefers to open
 * below, flips above when the short viewport leaves no room, and clamps both
 * axes so it stays in bounds for compact grids and narrow windows. With
 * `preferredSide` "above", `maxHeight` is the space available on the chosen
 * side, so callers can scroll a tall panel instead of letting it cover its
 * trigger.
 */
export function placeFloatingPanel(
  triggerRect: FloatingPanelTriggerRect,
  panelSize: FloatingPanelSize,
  viewport: FloatingPanelViewport,
  preferredSide: "above" | "below" | "below-bounded" = "below",
): FloatingPanelPlacement {
  const maximumLeft = Math.max(viewportMargin, viewport.width - viewportMargin - panelSize.width);
  const left = Math.min(Math.max(triggerRect.right - panelSize.width, viewportMargin), maximumLeft);
  const below = triggerRect.bottom + triggerGap;
  const above = triggerRect.top - triggerGap - panelSize.height;
  const maximumTop = Math.max(viewportMargin, viewport.height - viewportMargin - panelSize.height);
  if (preferredSide === "below-bounded") {
    return { left, top: below, maxHeight: Math.max(0, viewport.height - viewportMargin - below) };
  }
  if (preferredSide === "above") {
    const availableBelow = Math.max(0, viewport.height - viewportMargin - below);
    const availableAbove = Math.max(0, triggerRect.top - triggerGap - viewportMargin);
    const fitsAbove = panelSize.height <= availableAbove;
    const fitsBelow = panelSize.height <= availableBelow;
    const side = fitsAbove || (!fitsBelow && availableAbove >= availableBelow) ? "above" : "below";
    const maxHeight = side === "above" ? availableAbove : availableBelow;
    const height = Math.min(panelSize.height, maxHeight);
    return { left, top: side === "above" ? triggerRect.top - triggerGap - height : below, maxHeight };
  }
  const preferredTop =
    below + panelSize.height <= viewport.height - viewportMargin ? below : above >= viewportMargin ? above : below;
  const top = Math.min(Math.max(preferredTop, viewportMargin), maximumTop);
  return { left, top };
}
