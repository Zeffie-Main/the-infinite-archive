// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { recordSetSymbol } from "../set-symbols.js";
import { DeckSetIcon } from "./deck-set-icon.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("DeckSetIcon", () => {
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

  it("renders an already loaded symbol with no fallback text on first render", async () => {
    recordSetSymbol("LOD", "loaded");
    await act(async () => root.render(<DeckSetIcon setCode="LOD" rarity={undefined} />));
    expect(container.querySelector(".deck-set-icon-wrap .set-icon")).not.toBeNull();
    expect(container.querySelector(".deck-set-icon-fallback")).toBeNull();
    expect(container.querySelector("img")).toBeNull();
  });

  it("shows the labelled fallback for a failed symbol", async () => {
    recordSetSymbol("ERR", "failed");
    await act(async () => root.render(<DeckSetIcon setCode="ERR" rarity={undefined} />));
    const fallback = container.querySelector(".deck-set-icon-fallback");
    expect(fallback?.textContent).toBe("ERR");
    expect(fallback?.getAttribute("aria-label")).toBe("ERR set symbol unavailable");
    expect(container.querySelector(".deck-set-icon-wrap")).toBeNull();
  });
});
