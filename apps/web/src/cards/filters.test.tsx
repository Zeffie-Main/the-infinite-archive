// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CatalogFilterPanel, catalogFilterChipLabel } from "./filters.js";
import type { CatalogFilter } from "../shared/types.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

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
  window.localStorage.clear();
});

const flush = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));
const text = () => container.textContent ?? "";
const clickButton = async (name: string) => {
  const target = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
  );
  if (!target) throw new Error(`no button ${name}`);
  await act(async () => target.click());
};
const pressed = (name: string) => {
  const target = [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
  );
  return target?.getAttribute("aria-pressed");
};
const field = <T extends HTMLInputElement | HTMLSelectElement>(selector: string) =>
  container.querySelector<T>(selector)!;
const change = (target: HTMLInputElement | HTMLSelectElement, value: string) =>
  act(async () => {
    const proto = target instanceof HTMLSelectElement ? HTMLSelectElement.prototype : HTMLInputElement.prototype;
    Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(target, value);
    target.dispatchEvent(new Event(target instanceof HTMLSelectElement ? "change" : "input", { bubbles: true }));
  });
const key = (target: HTMLElement, keyName: string) =>
  act(async () => void target.dispatchEvent(new KeyboardEvent("keydown", { key: keyName, bubbles: true })));
const leave = (target: HTMLElement) =>
  act(async () => {
    target.focus();
    target.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    target.blur();
  });

async function renderPanel({
  initialFilters = [],
  initialGroupPrintings = true,
  resultCount = 41,
  loading = false,
  digitalPlatforms,
}: {
  initialFilters?: CatalogFilter[];
  initialGroupPrintings?: boolean;
  resultCount?: number;
  loading?: boolean;
  digitalPlatforms?: Array<"arena" | "mtgo">;
} = {}) {
  let latest: CatalogFilter[] = initialFilters;
  const changes: CatalogFilter[][] = [];
  const groupChanges: boolean[] = [];
  const closes: number[] = [];
  function Harness() {
    const [filters, setFilters] = useState<CatalogFilter[]>(initialFilters);
    const [groupPrintings, setGroupPrintings] = useState(initialGroupPrintings);
    return (
      <CatalogFilterPanel
        filters={filters}
        onChange={(next) => {
          latest = next;
          changes.push(next);
          setFilters(next);
        }}
        groupPrintings={groupPrintings}
        onGroupPrintingsChange={(value) => {
          groupChanges.push(value);
          setGroupPrintings(value);
        }}
        digitalPlatforms={digitalPlatforms}
        resultCount={resultCount}
        loading={loading}
        onClose={() => closes.push(1)}
      />
    );
  }
  await act(async () => root.render(<Harness />));
  return { latest: () => latest, changes, groupChanges, closes };
}

describe("row-based Cards filters", () => {
  it("starts Card versions on Paper and offers only the platforms the catalog has (#463)", async () => {
    const { latest } = await renderPanel({ digitalPlatforms: ["arena"] });
    const pills = () =>
      [...container.querySelectorAll('[aria-label="Card versions"] button')].map((item) => item.textContent);
    expect(pills()).toEqual(["Paper", "Arena", "All"]);
    expect(pressed("Paper")).toBe("true");
    await clickButton("Arena");
    expect(latest()).toEqual([{ kind: "card-version", value: "arena" }]);
    expect(catalogFilterChipLabel(latest()[0]!)).toBe("Card versions: Arena");
    await clickButton("All");
    expect(latest()).toEqual([{ kind: "card-version", value: "all" }]);
    await clickButton("Paper");
    expect(latest()).toEqual([]);
  });
  it("shows no Card versions row without digital cards, unless one is already chosen (#463)", async () => {
    await renderPanel({ digitalPlatforms: [] });
    expect(text()).not.toContain("Card versions");
    await act(async () => root.render(null));
    await renderPanel({ digitalPlatforms: [], initialFilters: [{ kind: "card-version", value: "mtgo" }] });
    expect(pressed("MTGO")).toBe("true");
    await clickButton("Paper");
    expect(text()).not.toContain("Card versions");
  });
  it("turns one rarity into a plain filter, several into an any-of filter, and none into no filter", async () => {
    const { latest } = await renderPanel();
    await clickButton("Rare");
    expect(latest()).toEqual([{ kind: "rarity", value: "rare" }]);
    expect(pressed("Rare")).toBe("true");
    await clickButton("Mythic");
    expect(latest()).toEqual([
      {
        kind: "any-of",
        branches: [[{ kind: "rarity", value: "rare" }], [{ kind: "rarity", value: "mythic" }]],
      },
    ]);
    expect(pressed("Rare")).toBe("true");
    expect(pressed("Mythic")).toBe("true");
    await clickButton("Rare");
    expect(latest()).toEqual([{ kind: "rarity", value: "mythic" }]);
    await clickButton("Mythic");
    expect(latest()).toEqual([]);
    expect(pressed("Mythic")).toBe("false");

    await clickButton("Foil");
    await clickButton("Etched");
    expect(latest()).toEqual([
      {
        kind: "any-of",
        branches: [[{ kind: "finish", value: "foil" }], [{ kind: "finish", value: "etched" }]],
      },
    ]);
    await clickButton("Foil");
    await clickButton("Etched");
    expect(latest()).toEqual([]);
  });

  it("toggles booster pills as one filter or any-of and writes their chip labels", async () => {
    const { latest } = await renderPanel();
    const boosterPills = () =>
      [...container.querySelectorAll('[aria-label="Booster"] button')].map((item) => item.textContent);
    expect(boosterPills()).toEqual(["Regular boosters", "Collector boosters only", "Not in boosters", "Unknown"]);
    await clickButton("Regular boosters");
    expect(latest()).toEqual([{ kind: "booster", value: "regular" }]);
    expect(pressed("Regular boosters")).toBe("true");
    expect(catalogFilterChipLabel(latest()[0]!)).toBe("Regular boosters");
    await clickButton("Collector boosters only");
    expect(latest()).toEqual([
      {
        kind: "any-of",
        branches: [[{ kind: "booster", value: "regular" }], [{ kind: "booster", value: "collector" }]],
      },
    ]);
    expect(catalogFilterChipLabel(latest()[0]!)).toBe("Regular boosters or Collector boosters only");
    await clickButton("Regular boosters");
    expect(latest()).toEqual([{ kind: "booster", value: "collector" }]);
    expect(pressed("Collector boosters only")).toBe("true");
    await clickButton("Collector boosters only");
    expect(latest()).toEqual([]);
    expect(catalogFilterChipLabel({ kind: "booster", value: "regular", negated: true })).toBe("Not: Regular boosters");
  });

  it("keeps a saved booster filter and its pressed pill after a reload", async () => {
    const savedFilters: CatalogFilter[] = [{ kind: "booster", value: "regular" }];
    window.localStorage.setItem(
      "mtg-tool.catalog-filter-presets.v2",
      JSON.stringify([{ version: 2, name: "Booster only", filters: savedFilters, groupPrintings: true }]),
    );
    const applySaved = async () => {
      await clickButton("Saved filters");
      await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Booster only");
      await clickButton("Apply saved filter combination");
      await flush();
    };
    const first = await renderPanel();
    await applySaved();
    expect(first.latest()).toEqual(savedFilters);
    expect(pressed("Regular boosters")).toBe("true");
    await act(async () => root.unmount());
    root = createRoot(container);
    const second = await renderPanel();
    await applySaved();
    expect(second.latest()).toEqual(savedFilters);
    expect(pressed("Regular boosters")).toBe("true");
    expect(catalogFilterChipLabel(second.latest()[0]!)).toBe("Regular boosters");
  });

  it("writes one color-identity filter with the chosen mode and drops it when no color is picked", async () => {
    const { latest } = await renderPanel();
    await clickButton("Red");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "including", colors: ["R"] }]);
    await clickButton("Exactly");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "exact", colors: ["R"] }]);
    expect(pressed("Exactly")).toBe("true");
    await clickButton("Green");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "exact", colors: ["R", "G"] }]);
    await clickButton("Red");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "exact", colors: ["G"] }]);
    await clickButton("Green");
    expect(latest()).toEqual([]);
    await clickButton("At most");
    expect(latest()).toEqual([]);
    await clickButton("Blue");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "at-most", colors: ["U"] }]);
  });

  it("applies price from and to as filters, flags a bad number, and warns when from is above to", async () => {
    const { latest } = await renderPanel();
    const from = field<HTMLInputElement>('[aria-label="$ from"]');
    const to = field<HTMLInputElement>('[aria-label="$ to"]');
    await change(from, "5");
    expect(latest()).toEqual([{ kind: "price", operator: "gte", value: "5" }]);
    await change(to, "20");
    expect(latest()).toEqual([
      { kind: "price", operator: "gte", value: "5" },
      { kind: "price", operator: "lte", value: "20" },
    ]);
    await change(from, "30");
    expect(latest()).toEqual([
      { kind: "price", operator: "gte", value: "30" },
      { kind: "price", operator: "lte", value: "20" },
    ]);
    expect(text()).toContain("The from price is greater than the to price.");
    await change(from, "abc");
    expect(latest()).toEqual([{ kind: "price", operator: "lte", value: "20" }]);
    expect(text()).toContain("Price must be zero or a positive decimal with no currency symbol.");
    await change(from, "");
    expect(latest()).toEqual([{ kind: "price", operator: "lte", value: "20" }]);
    expect(text()).not.toContain("Price must be zero or a positive decimal with no currency symbol.");
  });

  it("adds a text filter on Enter or leaving the field, empties the field, and flushes it on Show", async () => {
    const { latest, closes } = await renderPanel();
    const typeLine = field<HTMLInputElement>("#catalog-type-line");
    await change(typeLine, "Dragon");
    await key(typeLine, "Enter");
    expect(latest()).toEqual([{ kind: "type-line", value: "Dragon" }]);
    expect(typeLine.value).toBe("");
    const oracleText = field<HTMLInputElement>("#catalog-oracle-text");
    await change(oracleText, "draw a card");
    await leave(oracleText);
    expect(latest()).toEqual([
      { kind: "type-line", value: "Dragon" },
      { kind: "oracle-text", value: "draw a card" },
    ]);
    expect(oracleText.value).toBe("");
    const manaCost = field<HTMLInputElement>("#catalog-mana-cost");
    await change(manaCost, "{2}{R}");
    await clickButton("Show 41 cards");
    expect(latest()).toEqual([
      { kind: "type-line", value: "Dragon" },
      { kind: "oracle-text", value: "draw a card" },
      { kind: "mana-cost", value: "{2}{R}" },
    ]);
    expect(manaCost.value).toBe("");
    expect(closes).toHaveLength(1);
  });

  it("shows the active filters when a saved combination is applied, including ones the rows cannot show", async () => {
    const savedFilters: CatalogFilter[] = [
      { kind: "color-identity", mode: "exact", colors: ["R"] },
      { kind: "rarity", value: "mythic" },
      { kind: "finish", value: "foil" },
      { kind: "price", operator: "gte", value: "5" },
      { kind: "price", operator: "lte", value: "20" },
      { kind: "type-line", value: "Dragon" },
      { kind: "oracle-text", value: "draw a card" },
      { kind: "mana-cost", value: "{2}{R}" },
      { kind: "set", value: "one" },
      { kind: "language", value: "ja" },
      { kind: "color", mode: "including", colors: ["U"], maxColors: 1 },
    ];
    window.localStorage.setItem(
      "mtg-tool.catalog-filter-presets.v2",
      JSON.stringify([{ version: 2, name: "Saved", filters: savedFilters, groupPrintings: false }]),
    );
    const { latest, groupChanges } = await renderPanel();
    await clickButton("Saved filters");
    await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Saved");
    await clickButton("Apply saved filter combination");
    await flush();
    expect(latest()).toEqual(savedFilters);
    expect(groupChanges).toEqual([false]);
    expect(pressed("Red")).toBe("true");
    expect(pressed("Exactly")).toBe("true");
    expect(pressed("Mythic")).toBe("true");
    expect(pressed("Foil")).toBe("true");
    expect(field<HTMLInputElement>('[aria-label="$ from"]').value).toBe("5");
    expect(field<HTMLInputElement>('[aria-label="$ to"]').value).toBe("20");
    expect(field<HTMLInputElement>("#catalog-type-line").value).toBe("");
    expect(field<HTMLInputElement>("#catalog-oracle-text").value).toBe("");
    expect(field<HTMLInputElement>("#catalog-mana-cost").value).toBe("");
    expect(field<HTMLInputElement>("#catalog-set").value).toBe("");
    expect(field<HTMLSelectElement>("#catalog-language").value).toBe("ja");
    expect(pressed("Every printing")).toBe("true");
  });

  it("leaves an empty Type field unchanged without a message when an active type filter exists", async () => {
    const active: CatalogFilter[] = [{ kind: "type-line", value: "Dragon" }];
    const { latest, changes } = await renderPanel({ initialFilters: active });
    const typeLine = field<HTMLInputElement>("#catalog-type-line");
    expect(typeLine.value).toBe("");
    await leave(typeLine);
    expect(typeLine.value).toBe("");
    expect(latest()).toEqual(active);
    expect(changes).toEqual([]);
    expect(text()).not.toContain("That filter is already active.");
  });

  it("keeps the panel open and shows the set error when Show has an invalid set code", async () => {
    const { closes } = await renderPanel();
    const setCode = field<HTMLInputElement>("#catalog-set");
    await change(setCode, "A-B");
    await clickButton("Show 41 cards");
    expect(closes).toEqual([]);
    expect(text()).toContain("A set code has only letters and digits, 20 at most.");
    expect(setCode.value).toBe("A-B");
  });

  it("clears every filter but keeps Printings and the saved search text is untouched", async () => {
    const { latest, groupChanges } = await renderPanel({
      initialFilters: [
        { kind: "rarity", value: "rare" },
        { kind: "color-identity", mode: "including", colors: ["G"] },
        { kind: "language", value: "fr" },
      ],
      initialGroupPrintings: false,
    });
    expect(pressed("Rare")).toBe("true");
    await clickButton("Clear all");
    expect(latest()).toEqual([]);
    expect(groupChanges).toEqual([]);
    expect(pressed("Rare")).toBe("false");
    expect(pressed("Green")).toBe("false");
    expect(field<HTMLSelectElement>("#catalog-language").value).toBe("");
    expect(pressed("Every printing")).toBe("true");
  });

  it("uses No cards, Show 1 card and Show cards for the footer label", async () => {
    const { closes } = await renderPanel({ resultCount: 0 });
    await clickButton("No cards");
    expect(closes).toHaveLength(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    const single = await renderPanel({ resultCount: 1 });
    await clickButton("Show 1 card");
    expect(single.closes).toHaveLength(1);
    await act(async () => root.unmount());
    root = createRoot(container);
    const loading = await renderPanel({ resultCount: 5, loading: true });
    await clickButton("Show cards");
    expect(loading.closes).toHaveLength(1);
  });

  it("lists both old screens' filters after the first open, disables binder-only ones, and applies a merged common one", async () => {
    const commonFilters: CatalogFilter[] = [
      { kind: "rarity", value: "rare" },
      { kind: "color-identity", mode: "including", colors: ["R"] },
      { kind: "set", value: "tst" },
    ];
    window.localStorage.setItem(
      "mtg-tool.catalog-filter-presets.v2",
      JSON.stringify([
        { version: 2, name: "Common", filters: commonFilters, groupPrintings: false },
        {
          version: 2,
          name: "Card prices",
          filters: [
            { kind: "price", operator: "gte", value: "5" },
            { kind: "mana-cost", value: "{2}{R}" },
            { kind: "card-version", value: "arena" },
          ],
          groupPrintings: true,
        },
      ]),
    );
    window.localStorage.setItem(
      "mtg-tool.collection-filter-presets.v1",
      JSON.stringify([
        { version: 1, name: "common", filters: commonFilters, sort: "rarity", direction: "asc" },
        {
          version: 1,
          name: "Binder things",
          filters: [
            { kind: "quantity", operator: "gt", value: 0 },
            { kind: "condition", value: "near_mint" },
            { kind: "purchase-price", operator: "gt", value: "0.5" },
          ],
          sort: "quantity",
          direction: "desc",
        },
      ]),
    );
    const { latest, groupChanges } = await renderPanel();
    await clickButton("Saved filters");
    expect(container.querySelector('[role="group"][aria-label="Saved filter combinations"]')).not.toBeNull();
    expect(container.querySelector('[role="group"][aria-label="Saved Cards filter combinations"]')).toBeNull();
    const options = [
      ...container.querySelectorAll<HTMLOptionElement>('[aria-label="Use a saved combination"] option'),
    ].slice(1);
    expect(options.map((option) => [option.textContent, option.disabled])).toEqual([
      ["Binder things (binders only)", true],
      ["Card prices", false],
      ["Common", false],
    ]);
    await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Common");
    await clickButton("Apply saved filter combination");
    await flush();
    expect(latest()).toEqual(commonFilters);
    expect(groupChanges).toEqual([false]);
    expect(text()).toContain("Applied “Common”.");
  });

  it("leaves group printings as they are when applying a binder filter", async () => {
    const commonFilters: CatalogFilter[] = [
      { kind: "rarity", value: "rare" },
      { kind: "color-identity", mode: "including", colors: ["R"] },
      { kind: "set", value: "tst" },
    ];
    window.localStorage.setItem(
      "mtg-tool.collection-filter-presets.v1",
      JSON.stringify([{ version: 1, name: "Binder common", filters: commonFilters, sort: "rarity", direction: "asc" }]),
    );
    const { latest, groupChanges } = await renderPanel({ initialGroupPrintings: false });
    await clickButton("Saved filters");
    await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Binder common");
    await clickButton("Apply saved filter combination");
    await flush();
    expect(latest()).toEqual(commonFilters);
    expect(groupChanges).toEqual([]);
    expect(pressed("Every printing")).toBe("true");
  });

  it("disables a saved filter that fits neither screen and labels it can't be used", async () => {
    window.localStorage.setItem(
      "mtg-tool.saved-filters.v3",
      JSON.stringify([
        {
          version: 3,
          name: "Mixed",
          filters: [
            { kind: "price", operator: "gte", value: "5" },
            { kind: "condition", value: "near_mint" },
          ],
        },
      ]),
    );
    await renderPanel();
    await clickButton("Saved filters");
    const option = container.querySelector<HTMLOptionElement>(
      '[aria-label="Use a saved combination"] option[value="Mixed"]',
    );
    expect(option?.disabled).toBe(true);
    expect(option?.textContent).toBe("Mixed (can't be used)");
  });

  it("saves the Cards combination to the shared v3 key and leaves the old keys untouched", async () => {
    const oldCards = JSON.stringify([
      { version: 2, name: "Old cards", filters: [{ kind: "rarity", value: "rare" }], groupPrintings: true },
    ]);
    const oldBinders = JSON.stringify([
      {
        version: 1,
        name: "Old binder",
        filters: [{ kind: "rarity", value: "rare" }],
        sort: "rarity",
        direction: "asc",
      },
    ]);
    window.localStorage.setItem("mtg-tool.catalog-filter-presets.v2", oldCards);
    window.localStorage.setItem("mtg-tool.collection-filter-presets.v1", oldBinders);
    const { latest } = await renderPanel({ initialGroupPrintings: false });
    await clickButton("Rare");
    await clickButton("Saved filters");
    await change(field<HTMLInputElement>('[aria-label="Save this combination"]'), "Fresh");
    await clickButton("Save filter combination");
    await flush();
    const stored = JSON.parse(window.localStorage.getItem("mtg-tool.saved-filters.v3") ?? "[]") as Array<
      Record<string, unknown>
    >;
    expect(stored).toHaveLength(3);
    expect(stored.find((entry) => entry.name === "Fresh")).toEqual({
      version: 3,
      name: "Fresh",
      filters: latest(),
      groupPrintings: false,
    });
    expect(window.localStorage.getItem("mtg-tool.catalog-filter-presets.v2")).toBe(oldCards);
    expect(window.localStorage.getItem("mtg-tool.collection-filter-presets.v1")).toBe(oldBinders);
  });

  it("shows the existing failure message and keeps the list when storage is full", async () => {
    const existing = {
      version: 3,
      name: "Existing",
      filters: [{ kind: "rarity", value: "rare" }],
      groupPrintings: true,
    };
    window.localStorage.setItem("mtg-tool.saved-filters.v3", JSON.stringify([existing]));
    await renderPanel();
    await clickButton("Saved filters");
    const spy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("full");
    });
    await change(field<HTMLInputElement>('[aria-label="Save this combination"]'), "Blocked");
    await clickButton("Save filter combination");
    await flush();
    expect(text()).toContain("This browser could not save the filter combination locally.");
    expect(
      field<HTMLSelectElement>('[aria-label="Use a saved combination"]').querySelector('option[value="Existing"]'),
    ).not.toBeNull();
    spy.mockRestore();
  });
});
