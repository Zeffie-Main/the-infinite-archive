// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, test } from "vitest";
import type { DeckEntry } from "@mtg-tool/shared";
import type { Variant } from "../shared/types.js";
import { DeckListHoverPreview } from "./deck-hover-preview.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

test("token preview falls back to small and then unavailable", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const token = { relatedScryfallId: "token", name: "Treasure", image: { printingId: "token", faceIndex: 0 } };
  act(() => root.render(<DeckListHoverPreview preview={null} token={token} />));
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/api/images/token/0/normal");
  act(() => container.querySelector("img")?.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")?.getAttribute("src")).toBe("/api/images/token/0/small");
  act(() => container.querySelector("img")?.dispatchEvent(new Event("error")));
  expect(container.querySelector("img")).toBeNull();
  expect(container.querySelector(".deck-list-preview-unavailable")?.textContent).toContain("Treasure");
  act(() => root.unmount());
});

test("the hover detail labels a digital printing and leaves a paper one plain (#463)", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const entry = { entryId: "entry", name: "Fixture Card" } as DeckEntry;
  const variant = {
    printingId: "printing",
    canonicalName: "Fixture Card",
    printedName: "Fixture Card",
    setCode: "tst",
    setName: "Test",
    collectorNumber: "1",
    language: "en",
    releasedAt: { state: "unknown", reason: "not-in-source" },
    rarity: { state: "unknown", reason: "not-in-source" },
    finish: "nonfoil",
    images: [],
    textFaces: [],
    observations: [],
    comparisonPrice: { state: "missing" },
  } as unknown as Variant;
  const tags = (facts: Partial<Variant>) => {
    act(() =>
      root.render(
        <DeckListHoverPreview
          preview={{ entryId: "entry", state: "ready", variant: { ...variant, ...facts } }}
          entry={entry}
        />,
      ),
    );
    return [...container.querySelectorAll(".deck-list-preview-title .tag")].map((item) => item.textContent);
  };
  expect(tags({ platforms: ["mtgo"], versionKind: "digital-only" })).toEqual(["MTGO"]);
  expect(tags({ platforms: ["paper", "mtgo"], versionKind: "paper" })).toEqual([]);
  act(() => root.unmount());
});

test("the hover printing line matches the card view (#807)", () => {
  const container = document.createElement("div");
  const root = createRoot(container);
  const entry = { entryId: "entry", name: "Fixture Card" } as DeckEntry;
  const variant = {
    printingId: "printing",
    canonicalName: "Fixture Card",
    printedName: "Fixture Card",
    setCode: "tst",
    setName: "Test Set",
    collectorNumber: "1",
    language: "en",
    releasedAt: { state: "unknown", reason: "not-in-source" },
    rarity: { state: "unknown", reason: "not-in-source" },
    finish: "nonfoil",
    images: [],
    textFaces: [],
    observations: [],
    comparisonPrice: { state: "unknown", reason: "not-in-source", observationId: 1 },
  } as unknown as Variant;
  const render = (facts: Partial<Variant>) => {
    act(() =>
      root.render(
        <DeckListHoverPreview
          preview={{ entryId: "entry", state: "ready", variant: { ...variant, ...facts } }}
          entry={entry}
        />,
      ),
    );
    return container;
  };
  expect(render({}).querySelector(".deck-list-preview-number")?.textContent).toBe("#1 · Regular");
  expect(render({ language: "ja" }).querySelector(".deck-list-preview-number")?.textContent).toBe(
    "#1 · Regular · Japanese",
  );
  expect(container.querySelector(".deck-list-preview-no-price")?.textContent).toBe("No price");
  expect(container.textContent).not.toContain("Print details");
  expect(container.textContent).not.toContain("Current price");
  expect(container.querySelector("details")).toBeNull();
  act(() => root.unmount());
});
