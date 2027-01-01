// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { SortDirectionButton } from "./sort-direction-button.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("SortDirectionButton", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
  });

  it("draws the back arrow turned up or down and toggles on click", async () => {
    const onToggle = vi.fn();
    await act(async () => root.render(<SortDirectionButton direction="asc" onToggle={onToggle} />));
    const button = container.querySelector<HTMLButtonElement>(".directory-direction")!;
    expect(button.getAttribute("aria-label")).toBe("Sort ascending");
    expect(button.title).toBe("Sort ascending");
    expect(button.className).toContain("directory-direction--asc");
    expect(button.querySelector(".back-arrow-icon")).not.toBeNull();
    expect(button.textContent).toBe("");
    expect(button.textContent).not.toMatch(/[↑↓]/);
    await act(async () => button.click());
    expect(onToggle).toHaveBeenCalledTimes(1);

    await act(async () => root.render(<SortDirectionButton direction="desc" onToggle={onToggle} />));
    expect(button.getAttribute("aria-label")).toBe("Sort descending");
    expect(button.title).toBe("Sort descending");
    expect(button.className).toContain("directory-direction--desc");
    const styles = readFileSync("src/styles.css", "utf8");
    expect(styles).toMatch(/\.directory-direction--asc \.back-arrow-icon\s*\{[^}]*rotate\(90deg\)/);
    expect(styles).toMatch(/\.directory-direction--desc \.back-arrow-icon\s*\{[^}]*rotate\(-90deg\)/);
  });
});
