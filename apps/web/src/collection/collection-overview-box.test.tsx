// @vitest-environment happy-dom
import type { NamedCollectionOverviewBreakdown } from "@mtg-tool/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  loadCollectionDisplayPreferences,
  saveCollectionDisplayPreferences,
} from "./collection-display-preferences.js";
import { CollectionOverviewBox } from "./collection-overview-box.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

type Breakdown = Extract<NamedCollectionOverviewBreakdown, { state: "available" }>;
const rares = "10000000-0000-4000-8000-0000000000a1";
const bulk = "10000000-0000-4000-8000-0000000000b1";
const deckId = "20000000-0000-4000-8000-0000000000a1";
const binders = [
  {
    collectionId: rares,
    displayName: "Rares",
    accentColor: "#d5b46a",
    totalQuantity: 3,
    currentValue: { state: "known" as const, amount: "1000.10" },
  },
  {
    collectionId: bulk,
    displayName: "Bulk",
    accentColor: null,
    totalQuantity: 1200,
    currentValue: { state: "unknown" as const },
  },
];
const none = { quantity: 0, value: "0.00" };
const available: Breakdown = {
  state: "available",
  color: {
    white: { quantity: 1200, value: "0.00" },
    blue: { quantity: 3, value: "1000.10" },
    black: none,
    red: none,
    green: none,
    multicolor: none,
    colorless: none,
    other: none,
  },
  type: {
    creature: { quantity: 1201, value: "900.10" },
    instant: none,
    sorcery: none,
    artifact: none,
    enchantment: none,
    planeswalker: none,
    land: none,
    other: { quantity: 2, value: "100.00" },
  },
  rarity: { mythic: none, rare: { quantity: 1203, value: "1000.10" }, uncommon: none, common: none, other: none },
  weekChange: "38.20",
  registeredDecks: [
    {
      deckId,
      title: "Dragon Tribal",
      value: "612.40",
      binders: [
        { collectionId: rares, displayName: "Rares", quantity: 61 },
        { collectionId: bulk, displayName: "Bulk", quantity: 38 },
      ],
    },
  ],
};

let container: HTMLDivElement;
let root: Root;
let respond: () => Response;
const onSelectNamed = vi.fn();

beforeEach(() => {
  localStorage.clear();
  onSelectNamed.mockClear();
  respond = () => new Response(JSON.stringify(available));
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => respond()),
  );
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = (props: { hideValues?: boolean; active?: boolean } = {}) =>
  act(async () =>
    root.render(
      <CollectionOverviewBox binders={binders} active hideValues={false} onSelectNamed={onSelectNamed} {...props} />,
    ),
  );
const button = (label: string) =>
  [...container.querySelectorAll("button")].find((candidate) => candidate.textContent === label);
const click = (element: HTMLElement) => act(async () => element.click());
const more = () => container.querySelector<HTMLElement>("#collection-overview-more")!;
const group = (label: string) => container.querySelector(`section[aria-label="${label}"]`)?.textContent;

it("shows the total, the week change and one named link per binder", async () => {
  await render();
  const text = container.textContent;
  expect(text).toContain("$1,000.10");
  expect(text).toContain("1,203 cards in 2 binders");
  expect(text).toContain("+$38.20 this week");
  const legend = [...container.querySelectorAll<HTMLAnchorElement>("ul a[href*='#collection']")].slice(0, 2);
  expect(legend.map((link) => link.textContent)).toEqual(["Rares $1,000.10", "Bulk No price"]);
  await click(legend[1]!);
  expect(onSelectNamed).toHaveBeenCalledWith(bulk);
  // The bar repeats those links for the mouse only.
  const bar = container.querySelector("[aria-hidden='true']")!;
  const segments = [...bar.querySelectorAll("a")];
  expect(segments.map((segment) => [segment.title, segment.tabIndex])).toEqual([
    ["Rares $1,000.10", -1],
    ["Bulk No price", -1],
  ]);
  await click(segments[0]!);
  expect(onSelectNamed).toHaveBeenLastCalledWith(rares);
});

it("remembers Breakdown and By value without touching the hide-values preference", async () => {
  saveCollectionDisplayPreferences({ hideOverviewValues: true });
  await render();
  expect(more().hidden).toBe(true);
  expect(button("Breakdown")!.getAttribute("aria-expanded")).toBe("false");
  await click(button("Breakdown")!);
  expect(more().hidden).toBe(false);
  expect(group("Color")).toContain("Blue3");
  expect(group("Color")).not.toContain("Other");
  expect(group("Type")).toContain("Other2");
  await click(button("By value")!);
  expect(group("Color")).toContain("Blue$1,000.10");

  await act(async () => root.unmount());
  root = createRoot(container);
  await render();
  expect(button("Breakdown")!.getAttribute("aria-expanded")).toBe("true");
  expect(group("Color")).toContain("Blue$1,000.10");
  expect(loadCollectionDisplayPreferences()).toEqual({ hideOverviewValues: true });
  await click(button("Breakdown")!);
  expect(more().hidden).toBe(true);
});

it("lists registered decks with their binders, and nothing without any", async () => {
  await render();
  await click(button("Breakdown")!);
  expect(more().textContent).toContain("1 deck registered from your binders");
  const deck = [...container.querySelectorAll("a")].find((link) => link.textContent === "Dragon Tribal")!;
  expect(deck.getAttribute("href")).toContain(deckId);
  expect(deck.closest("li")!.textContent).toBe("Dragon TribalRares 61, Bulk 38$612.40");

  await act(async () => root.unmount());
  root = createRoot(container);
  respond = () => new Response(JSON.stringify({ ...available, weekChange: null, registeredDecks: [] }));
  await render();
  expect(group("Color")).toContain("Blue3");
  expect(container.textContent).not.toContain("registered from");
  expect(container.textContent).not.toContain("this week");
});

it("shows a loss with a minus sign", async () => {
  respond = () => new Response(JSON.stringify({ ...available, weekChange: "-4.05" }));
  await render();
  expect(container.textContent).toContain("-$4.05 this week");
});

it("hides every money value and By value, even when By value was remembered", async () => {
  await render();
  await click(button("Breakdown")!);
  await click(button("By value")!);
  await render({ hideValues: true });
  expect(container.innerHTML).not.toContain("$");
  expect(container.textContent).not.toContain("this week");
  expect(button("By value")).toBeUndefined();
  expect(group("Color")).toContain("Blue3");
  const segments = [...container.querySelectorAll<HTMLElement>("[aria-hidden='true'] a")];
  expect(segments.map((segment) => segment.style.flexGrow)).toEqual(["3", "1200"]);
});

it("keeps the totals when the breakdown fails and recovers on Retry", async () => {
  respond = () => new Response(JSON.stringify({ error: "Internal Server Error" }), { status: 500 });
  await render();
  await click(button("Breakdown")!);
  expect(container.textContent).toContain("$1,000.10");
  expect(container.querySelector("[role='alert']")!.textContent).toContain("The breakdown could not be loaded.");
  respond = () => new Response(JSON.stringify(available));
  await click(button("Retry")!);
  expect(container.querySelector("[role='alert']")).toBeNull();
  expect(group("Color")).toContain("Blue3");
});

it("reads nothing while the tab is hidden", async () => {
  await render({ active: false });
  expect(fetch).not.toHaveBeenCalled();
});
