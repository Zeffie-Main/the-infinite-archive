// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { LowResMark } from "./low-res-mark.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
});
const mark = () => container.querySelector<HTMLButtonElement>('button[aria-label="Low-resolution picture"]');

test("the mark shows for a low-resolution or placeholder picture only", () => {
  for (const [status, shown] of [
    ["lowres", true],
    ["placeholder", true],
    ["highres_scan", false],
    ["missing", false],
    [undefined, false],
  ] as const) {
    act(() => root.render(<LowResMark status={status} />));
    expect(mark() !== null, String(status)).toBe(shown);
  }
});

test("focus explains the mark, and a click never reaches the card under it", () => {
  const openCard = vi.fn();
  act(() =>
    root.render(
      // biome-ignore lint/a11y: stands in for a card that opens on click.
      <div onClick={openCard}>
        <LowResMark status="lowres" />
      </div>,
    ),
  );
  expect(container.querySelector('[role="tooltip"]')).toBeNull();
  act(() => mark()!.focus());
  const tooltip = container.querySelector('[role="tooltip"]')!;
  expect(tooltip.textContent).toBe("Low-resolution picture. Scryfall has no sharper scan of this printing yet.");
  expect(mark()!.getAttribute("aria-describedby")).toBe(tooltip.id);
  act(() => mark()!.click());
  expect(openCard).not.toHaveBeenCalled();
});
