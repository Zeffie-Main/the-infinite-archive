// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it } from "vitest";
import { CardSizeSlider } from "./card-size-slider.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(async () => {
  window.localStorage.setItem("mtg-tool.card-size.v1", "3");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  await act(async () =>
    root.render(
      <>
        <CardSizeSlider />
        <CardSizeSlider />
      </>,
    ),
  );
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
});

it("names the size in words, sets it for every grid and moves each copy of the slider", async () => {
  const [first, second] = [...container.querySelectorAll<HTMLInputElement>("input[type=range]")];
  expect(first!.labels?.[0]?.textContent).toBe("Card size");
  expect([first!.min, first!.max, first!.value]).toEqual(["1", "5", "3"]);
  expect(first!.getAttribute("aria-valuetext")).toBe("3 of 5");
  expect(first!.closest("label")!.title).toBe("Card size: 3 of 5");

  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(first, "5");
    first!.dispatchEvent(new Event("input", { bubbles: true }));
  });

  expect(document.documentElement.style.getPropertyValue("--card-size")).toBe("340px");
  expect(window.localStorage.getItem("mtg-tool.card-size.v1")).toBe("5");
  expect(second!.value).toBe("5");
  expect(second!.closest("label")!.title).toBe("Card size: 5 of 5");
});
