// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DrawConsistencyPanel } from "./build-draw-consistency.js";

const known = {
  state: "known",
  assumptions: ["40-card library", "7-card opener"],
};
let container: HTMLElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  container = document.createElement("div");
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.unstubAllGlobals();
});

async function render(result: unknown) {
  const fetch = vi.fn(async () => Response.json(result));
  vi.stubGlobal("fetch", fetch);
  await act(async () => root.render(<DrawConsistencyPanel deckId="deck-a" versionId="version-a" />));
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/draw-consistency?versionId=version-a", expect.anything());
}

it("shows firm numbers including zero, the assumptions and only the rows returned", async () => {
  await render({ ...known, threeLandsByTurnThree: 0.751, commanderOnCurve: 0, averageLandsInOpener: 2.45 });
  expect(container.querySelector("h2")?.textContent).toBe("Draw consistency");
  expect(container.textContent).toContain("40-card library · 7-card opener.");
  expect([...container.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
    "3 lands by turn 3 75.1%",
    "Lands for commander's mana value by its turn 0%",
    "Average lands in opener 2.45",
  ]);
});

it("omits the commander land row when its odds are unknown and shows the row with its percent when present", async () => {
  await render({ ...known, threeLandsByTurnThree: 0.5 });
  expect(container.textContent).not.toContain("Lands for commander");
  expect([...container.querySelectorAll("li")].map((row) => row.textContent)).toEqual(["3 lands by turn 3 50%"]);
  await act(async () => root.unmount());
  container = document.createElement("div");
  root = createRoot(container);
  await render({ ...known, commanderOnCurve: 0.623 });
  expect([...container.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
    "Lands for commander's mana value by its turn 62.3%",
  ]);
});

it.each([{ state: "unknown" }, known])("hides the panel when the result has no figures", async (result) => {
  await render(result);
  expect(container.childElementCount).toBe(0);
});
