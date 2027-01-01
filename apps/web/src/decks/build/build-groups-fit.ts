import { useCallback, useRef } from "react";
import { cardSizeEvent, cardSizePx } from "../../card-size-preference.js";

/** Columns stretch over the row by at most this share of the chosen card size. */
const maxStretch = 320 / 220;
// The width of a normal card scan, so the image is never upscaled.
const maxColumnWidth = 488;
// The deck column is 1800px wide at 1920, so this leaves the 128px review margins.
const maxFlowWidth = 1664;

export function fitBuildColumns(availableWidth: number, groups: readonly number[], gap: number, cardSize: number) {
  const width = Math.min(availableWidth, maxFlowWidth);
  if (width <= 0 || groups.length === 0) return;

  const capacity = Math.max(1, Math.floor((width + gap) / (cardSize + gap)));
  let row = 0;
  let widest = 0;
  for (const columns of groups) {
    const group = Math.min(columns, capacity);
    row = row + group <= capacity ? row + group : group;
    widest = Math.max(widest, row);
  }
  const columnWidth = Math.floor(
    Math.min(maxColumnWidth, cardSize * maxStretch, (width - (widest - 1) * gap) / widest),
  );
  return { columnWidth, flowWidth: widest * columnWidth + (widest - 1) * gap };
}

export interface FlowItem {
  left: number;
  width: number;
  top: number;
}

/** Width of the widest wrapped row (rows are items sharing a top), so the whole flow can be centered as one unit. */
export function widestRow(items: readonly FlowItem[]): number {
  const rows = new Map<number, { left: number; right: number }>();
  for (const { left, width, top } of items) {
    const row = rows.get(top);
    if (row) {
      row.left = Math.min(row.left, left);
      row.right = Math.max(row.right, left + width);
    } else rows.set(top, { left, right: left + width });
  }
  return Math.max(0, ...[...rows.values()].map((row) => row.right - row.left));
}

function sizeToWidestRow(container: HTMLElement) {
  container.style.inlineSize = "";
  const items = [...container.children].map((child) => {
    const { offsetLeft: left, offsetWidth: width, offsetTop: top } = child as HTMLElement;
    return { left, width, top };
  });
  const width = widestRow(items);
  if (width > 0) container.style.inlineSize = `${width}px`;
}

function stretchBuildFlow(container: HTMLElement, parent: HTMLElement) {
  const groups = [...container.children].map(
    (child) => Number((child as HTMLElement).style.getPropertyValue("--columns")) || 1,
  );
  const gap = Number.parseFloat(getComputedStyle(container).columnGap) || 10;
  const fit = fitBuildColumns(parent.clientWidth, groups, gap, cardSizePx());
  container.style.setProperty("--build-column-width", fit ? `${fit.columnWidth}px` : "");
  container.style.setProperty("--build-flow-width", fit ? `${fit.flowWidth}px` : "");
}

/** Refits wrapping stack columns on resize, card size and child changes. */
export function useBuildGroupsFit(stretch: boolean) {
  const cleanup = useRef<() => void>(undefined);
  return useCallback(
    (container: HTMLElement | null) => {
      cleanup.current?.();
      cleanup.current = undefined;
      const parent = container?.parentElement;
      if (!container || !parent) return;
      const run = () => (stretch ? stretchBuildFlow(container, parent) : sizeToWidestRow(container));
      run();
      const resize = new ResizeObserver(run);
      resize.observe(parent);
      const mutation = new MutationObserver(run);
      mutation.observe(container, { childList: true, subtree: true });
      window.addEventListener(cardSizeEvent, run);
      cleanup.current = () => {
        window.removeEventListener(cardSizeEvent, run);
        resize.disconnect();
        mutation.disconnect();
      };
    },
    [stretch],
  );
}
