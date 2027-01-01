// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { useDeckOpenScroll } from "./decks-screen.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

it("resets only when a deck opens or changes, and does nothing at the top", async () => {
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const container = document.createElement("div");
  const root = createRoot(container);
  function View({ id }: { id?: string }) {
    useDeckOpenScroll(id);
    return null;
  }
  Object.defineProperty(window, "scrollY", { configurable: true, value: 400 });
  await act(() => root.render(<View />));
  expect(scroll).not.toHaveBeenCalled();
  await act(() => root.render(<View id="first" />));
  expect(scroll).toHaveBeenCalledTimes(1);
  await act(() => root.render(<View id="first" />));
  expect(scroll).toHaveBeenCalledTimes(1);
  await act(() => root.render(<View id="second" />));
  expect(scroll).toHaveBeenCalledTimes(2);
  Object.defineProperty(window, "scrollY", { configurable: true, value: 0 });
  await act(() => root.render(<View id="third" />));
  expect(scroll).toHaveBeenCalledTimes(2);
  await act(() => root.unmount());
  scroll.mockRestore();
});
