// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ManaPipsPanel } from "./build-mana-pips.js";

const zeros = { W: 0, U: 0, B: 0, R: 0, G: 0 };
const known = {
  state: "known",
  pips: { ...zeros, W: 4, B: 1, G: 2 },
  hybridPips: [{ colors: "W/U", count: 2 }],
  phyrexianPips: { ...zeros, B: 1 },
  sources: { ...zeros, W: 5, U: 6, B: 1, G: 5 },
  lands: { untapped: 5, tapped: 2, conditional: 2, unknown: 0 },
  notCounted: { count: 3, names: ["Costless Fixture", "Missing Card", "Odd Rock"] },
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
  await act(async () => root.render(<ManaPipsPanel deckId="deck-a" versionId="version-a" />));
  expect(fetch).toHaveBeenCalledWith("/api/decks/deck-a/mana-pips?versionId=version-a", expect.anything());
}

it("shows per-colour pips and sources, hybrid and Phyrexian counts, lands and the not-counted cards", async () => {
  await render(known);
  expect(container.querySelector("h2")?.textContent).toBe("Mana pips and sources");
  expect(container.textContent).toContain("lands and rocks that produce them.");
  expect([...container.querySelectorAll("li")].map((row) => row.textContent)).toEqual([
    "White 4 pips · 5 sources",
    "Blue 0 pips · 6 sources",
    "Black 1 pip · 1 source",
    "Green 2 pips · 5 sources",
    "Hybrid W/U 2 pips",
    "Phyrexian Black 1 pip",
    "Costless Fixture",
    "Missing Card",
    "Odd Rock",
  ]);
  expect(container.textContent).toContain("Lands: 5 untapped · 2 tapped · 2 conditional");
  expect(container.querySelector("summary")?.textContent).toBe("3 cards not counted");
});

it("shows pips without a source line when the identity is unknown", async () => {
  await render({
    ...known,
    sources: undefined,
    hybridPips: [],
    phyrexianPips: zeros,
    lands: { untapped: 0, tapped: 0, conditional: 0, unknown: 0 },
    notCounted: { count: 0, names: [] },
  });
  expect([...container.querySelectorAll("ul li")].map((row) => row.textContent)).toEqual([
    "White 4 pips",
    "Black 1 pip",
    "Green 2 pips",
  ]);
  expect(container.textContent).not.toContain("Lands:");
  expect(container.querySelector("summary")).toBeNull();
});

it.each([
  { state: "unknown" },
  {
    ...known,
    pips: zeros,
    sources: zeros,
    hybridPips: [],
    phyrexianPips: zeros,
    lands: { untapped: 0, tapped: 0, conditional: 0, unknown: 0 },
    notCounted: { count: 0, names: [] },
  },
])("hides the panel when there is no firm value", async (result) => {
  await render(result);
  expect(container.childElementCount).toBe(0);
});
