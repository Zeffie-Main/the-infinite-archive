// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { CollectionFilterPanel, collectionFilterChips } from "./filters.js";
import type { CollectionFilter, CollectionSort } from "../shared/types.js";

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
const buttonNamed = (name: string) =>
  [...container.querySelectorAll<HTMLButtonElement>("button")].find(
    (item) => (item.getAttribute("aria-label") ?? item.textContent ?? "").trim() === name,
  );
const clickButton = async (name: string) => {
  const target = buttonNamed(name);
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
  initialSort = "price",
  initialDirection = "desc",
  resultCount = 41,
  loading = false,
}: {
  initialFilters?: CollectionFilter[];
  initialSort?: CollectionSort;
  initialDirection?: "asc" | "desc";
  resultCount?: number;
  loading?: boolean;
} = {}) {
  let latest: CollectionFilter[] = initialFilters;
  const changes: CollectionFilter[][] = [];
  const sortChanges: Array<[CollectionSort, "asc" | "desc"]> = [];
  const closes: number[] = [];
  function Harness() {
    const [filters, setFilters] = useState<CollectionFilter[]>(initialFilters);
    return (
      <CollectionFilterPanel
        filters={filters}
        sort={initialSort}
        direction={initialDirection}
        resultCount={resultCount}
        loading={loading}
        onClose={() => closes.push(1)}
        onChange={(next) => {
          latest = next;
          changes.push(next);
          setFilters(next);
        }}
        onApplySort={(sort, direction) => sortChanges.push([sort, direction])}
      />
    );
  }
  await act(async () => root.render(<Harness />));
  return { latest: () => latest, changes, sortChanges, closes };
}

describe("row-based Collection filters", () => {
  it("toggles finish pills as one filter or an any-of filter and toggles condition pills on and off", async () => {
    const { latest } = await renderPanel();
    await clickButton("Foil");
    expect(latest()).toEqual([{ kind: "finish", value: "foil" }]);
    expect(pressed("Foil")).toBe("true");
    await clickButton("Etched");
    expect(latest()).toEqual([
      {
        kind: "any-of",
        branches: [[{ kind: "finish", value: "foil" }], [{ kind: "finish", value: "etched" }]],
      },
    ]);
    expect(pressed("Foil")).toBe("true");
    expect(pressed("Etched")).toBe("true");
    await clickButton("Foil");
    expect(latest()).toEqual([{ kind: "finish", value: "etched" }]);
    await clickButton("Etched");
    expect(latest()).toEqual([]);
    expect(pressed("Etched")).toBe("false");

    await clickButton("Near Mint");
    expect(latest()).toEqual([{ kind: "condition", value: "near_mint" }]);
    expect(pressed("Near Mint")).toBe("true");
    // The collection contract allows only one condition value at a time.
    await clickButton("Good");
    expect(latest()).toEqual([{ kind: "condition", value: "good" }]);
    expect(pressed("Near Mint")).toBe("false");
    expect(pressed("Good")).toBe("true");
    await clickButton("Good");
    expect(latest()).toEqual([]);
    expect(pressed("Good")).toBe("false");
  });

  it("toggles booster pills as one filter or any-of and writes their chip labels", async () => {
    const { latest } = await renderPanel();
    const boosterPills = () =>
      [...container.querySelectorAll('[aria-label="Booster"] button')].map((item) => item.textContent);
    expect(boosterPills()).toEqual(["Regular boosters", "Collector boosters only", "Not in boosters", "Unknown"]);
    await clickButton("Regular boosters");
    expect(latest()).toEqual([{ kind: "booster", value: "regular" }]);
    expect(pressed("Regular boosters")).toBe("true");
    expect(collectionFilterChips(latest()).map((chip) => chip.label)).toEqual(["Regular boosters"]);
    await clickButton("Not in boosters");
    expect(latest()).toEqual([
      {
        kind: "any-of",
        branches: [[{ kind: "booster", value: "regular" }], [{ kind: "booster", value: "not-in-boosters" }]],
      },
    ]);
    expect(collectionFilterChips(latest()).map((chip) => chip.label)).toEqual(["Regular boosters or Not in boosters"]);
    await clickButton("Regular boosters");
    expect(latest()).toEqual([{ kind: "booster", value: "not-in-boosters" }]);
    expect(pressed("Not in boosters")).toBe("true");
    expect(
      collectionFilterChips([{ kind: "booster", value: "regular", negated: true }]).map((chip) => chip.label),
    ).toEqual(["Not: Regular boosters"]);
  });

  it("keeps a saved booster filter and its pressed pill after a reload", async () => {
    const savedFilters: CollectionFilter[] = [{ kind: "booster", value: "collector" }];
    window.localStorage.setItem(
      "mtg-tool.collection-filter-presets.v1",
      JSON.stringify([
        { version: 1, name: "Collector binder", filters: savedFilters, sort: "price", direction: "desc" },
      ]),
    );
    const applySaved = async () => {
      await clickButton("Saved filters");
      await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Collector binder");
      await clickButton("Apply saved filter combination");
      await flush();
    };
    const first = await renderPanel();
    await applySaved();
    expect(first.latest()).toEqual(savedFilters);
    expect(pressed("Collector boosters only")).toBe("true");
    await act(async () => root.unmount());
    root = createRoot(container);
    const second = await renderPanel();
    await applySaved();
    expect(second.latest()).toEqual(savedFilters);
    expect(pressed("Collector boosters only")).toBe("true");
    expect(collectionFilterChips(second.latest()).map((chip) => chip.label)).toEqual(["Collector boosters only"]);
  });

  it("applies Copies From/To as inclusive whole-number bounds", async () => {
    const { latest } = await renderPanel();
    const from = field<HTMLInputElement>('[aria-label="Copies from"]');
    const to = field<HTMLInputElement>('[aria-label="Copies to"]');
    await change(from, "2");
    expect(latest()).toEqual([{ kind: "quantity", operator: "gt", value: 1 }]);
    await change(to, "5");
    expect(latest()).toEqual([
      { kind: "quantity", operator: "gt", value: 1 },
      { kind: "quantity", operator: "lt", value: 6 },
    ]);
    expect(collectionFilterChips(latest()).map((chip) => chip.label)).toEqual([
      "2 or more copies",
      "5 or fewer copies",
    ]);
    await change(from, "");
    expect(latest()).toEqual([{ kind: "quantity", operator: "lt", value: 6 }]);
    await change(to, "");
    expect(latest()).toEqual([]);
  });

  it("applies nothing and shows the Cards messages when a From/To number is invalid or From is above To", async () => {
    const { latest, changes } = await renderPanel();
    const priceFrom = field<HTMLInputElement>('[aria-label="$ from"]');
    const priceTo = field<HTMLInputElement>('[aria-label="$ to"]');
    await change(priceFrom, "10");
    expect(latest()).toEqual([{ kind: "purchase-price", operator: "gt", value: "9.99999999" }]);
    const changesBeforeInvalid = changes.length;
    await change(priceTo, "5");
    expect(latest()).toEqual([]);
    expect(changes.length).toBeGreaterThan(changesBeforeInvalid);
    expect(text()).toContain("The from price is greater than the to price.");
    await change(priceFrom, "abc");
    expect(latest()).toEqual([]);
    expect(text()).toContain("Price must be zero or a positive decimal with no currency symbol.");
    await change(priceFrom, "-1");
    expect(latest()).toEqual([]);
    expect(text()).toContain("Price must be zero or a positive decimal with no currency symbol.");

    const copiesFrom = field<HTMLInputElement>('[aria-label="Copies from"]');
    const copiesTo = field<HTMLInputElement>('[aria-label="Copies to"]');
    await change(copiesFrom, "5");
    await change(copiesTo, "2");
    expect(latest()).toEqual([]);
    expect(text()).toContain("The from quantity is greater than the to quantity.");
    await change(copiesFrom, "1.5");
    expect(latest()).toEqual([]);
    expect(text()).toContain("Quantity must be a whole number from 0 to 1,000,000.");

    const manaFrom = field<HTMLInputElement>('[aria-label="Mana value from"]');
    const manaTo = field<HTMLInputElement>('[aria-label="Mana value to"]');
    await change(manaFrom, "4");
    expect(latest()).toEqual([{ kind: "mana-value", operator: "gte", value: 4 }]);
    await change(manaTo, "2");
    expect(latest()).toEqual([]);
    expect(text()).toContain("The from mana value is greater than the to mana value.");
    await change(manaFrom, "abc");
    expect(latest()).toEqual([]);
    expect(text()).toContain("Mana value must be zero or a positive number.");
  });

  it("loads an old v1 preset, applies its sort, and keeps its negated filter when another row is clicked", async () => {
    const savedFilters: CollectionFilter[] = [
      { kind: "finish", value: "foil", negated: true },
      { kind: "type-line", value: "Elf" },
    ];
    window.localStorage.setItem(
      "mtg-tool.collection-filter-presets.v1",
      JSON.stringify([{ version: 1, name: "Night elves", filters: savedFilters, sort: "rarity", direction: "asc" }]),
    );
    const { latest, sortChanges } = await renderPanel();
    await clickButton("Saved filters");
    await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Night elves");
    await clickButton("Apply saved filter combination");
    await flush();
    expect(latest()).toEqual(savedFilters);
    expect(sortChanges).toEqual([["rarity", "asc"]]);
    expect(text()).toContain("Applied “Night elves”.");

    await clickButton("Rare");
    expect(latest()).toEqual([...savedFilters, { kind: "rarity", value: "rare" }]);
    expect(latest().some((filter) => filter.kind === "finish" && filter.negated === true)).toBe(true);
  });

  it("saves a preset in the shared v3 format with the current filters, sort and direction", async () => {
    const { latest } = await renderPanel({ initialSort: "quantity", initialDirection: "asc" });
    await clickButton("Rare");
    await clickButton("Saved filters");
    expect(container.querySelector('[role="group"][aria-label="Saved filter combinations"]')).not.toBeNull();
    expect(container.querySelector('[role="group"][aria-label="Saved Collection filter combinations"]')).toBeNull();
    await change(field<HTMLInputElement>('[aria-label="Save this combination"]'), "Quantities");
    await clickButton("Save filter combination");
    await flush();
    const stored = JSON.parse(window.localStorage.getItem("mtg-tool.saved-filters.v3") ?? "[]") as Array<
      Record<string, unknown>
    >;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({
      version: 3,
      name: "Quantities",
      filters: latest(),
      sort: "quantity",
      direction: "asc",
    });
    expect(window.localStorage.getItem("mtg-tool.collection-filter-presets.v1")).toBeNull();
  });

  it("lists both old screens' filters after the first open, disables Cards-only ones, and applies a merged common one", async () => {
    const commonFilters: CollectionFilter[] = [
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
          name: "Binder only",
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
    const { latest, sortChanges } = await renderPanel({ initialSort: "name", initialDirection: "asc" });
    await clickButton("Saved filters");
    const options = [
      ...container.querySelectorAll<HTMLOptionElement>('[aria-label="Use a saved combination"] option'),
    ].slice(1);
    expect(options.map((option) => [option.textContent, option.disabled])).toEqual([
      ["Binder only", false],
      ["Card prices (Cards only)", true],
      ["Common", false],
    ]);
    await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "Common");
    await clickButton("Apply saved filter combination");
    await flush();
    expect(latest()).toEqual(commonFilters);
    expect(sortChanges).toEqual([["rarity", "asc"]]);
    expect(text()).toContain("Applied “Common”.");
  });

  it("leaves the binder sort as it is when applying a Cards filter", async () => {
    const savedFilters: CollectionFilter[] = [
      { kind: "rarity", value: "rare" },
      { kind: "color-identity", mode: "including", colors: ["R"] },
      { kind: "set", value: "tst" },
    ];
    window.localStorage.setItem(
      "mtg-tool.catalog-filter-presets.v2",
      JSON.stringify([{ version: 2, name: "No sort", filters: savedFilters, groupPrintings: true }]),
    );
    const { latest, sortChanges } = await renderPanel({ initialSort: "name", initialDirection: "asc" });
    await clickButton("Saved filters");
    await change(field<HTMLSelectElement>('[aria-label="Use a saved combination"]'), "No sort");
    await clickButton("Apply saved filter combination");
    await flush();
    expect(latest()).toEqual(savedFilters);
    expect(sortChanges).toEqual([]);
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

  it("clears every filter and field but leaves the footer and saved area in place", async () => {
    const { latest } = await renderPanel({
      initialFilters: [
        { kind: "finish", value: "foil" },
        { kind: "condition", value: "near_mint" },
        { kind: "language", value: "fr" },
        { kind: "color-identity", mode: "including", colors: ["G"] },
        { kind: "rarity", value: "rare" },
        { kind: "mana-value", operator: "gte", value: 2 },
      ],
    });
    expect(pressed("Foil")).toBe("true");
    expect(pressed("Near Mint")).toBe("true");
    await clickButton("Clear all");
    expect(latest()).toEqual([]);
    expect(pressed("Foil")).toBe("false");
    expect(pressed("Near Mint")).toBe("false");
    expect(pressed("Green")).toBe("false");
    expect(pressed("Rare")).toBe("false");
    expect(field<HTMLSelectElement>("#collection-filters-language").value).toBe("");
    expect(field<HTMLInputElement>('[aria-label="Mana value from"]').value).toBe("");
    expect(text()).not.toContain("Value change and Altered/Misprint");
  });

  it("writes chips in plain words for every kind and keeps legacy range filters", () => {
    const labels = (filters: CollectionFilter[]) => collectionFilterChips(filters).map((chip) => chip.label);
    expect(labels([{ kind: "finish", value: "foil" }])).toEqual(["Foil"]);
    expect(labels([{ kind: "condition", value: "near_mint" }])).toEqual(["Near Mint"]);
    expect(labels([{ kind: "quantity", operator: "gt", value: 1 }])).toEqual(["2 or more copies"]);
    expect(labels([{ kind: "color-identity", mode: "including", colors: ["R"] }])).toEqual(["Red"]);
    expect(labels([{ kind: "type-line", value: "Elf" }])).toEqual(["Type: Elf"]);
    expect(labels([{ kind: "finish", value: "foil", negated: true }])).toEqual(["Not foil"]);
    expect(
      labels([
        { kind: "purchase-price", operator: "gt", value: "0.99999999" },
        { kind: "purchase-price", operator: "lt", value: "5.00000001" },
      ]),
    ).toEqual(["Paid $1 to $5"]);
    expect(labels([{ kind: "purchase-price", operator: "gt", value: "3" }])).toEqual(["Paid more than $3"]);
    expect(labels([{ kind: "mana-value", operator: "gte", value: 3 }])).toEqual(["Mana value 3 or more"]);
    expect(
      labels([
        { kind: "any-of", branches: [[{ kind: "rarity", value: "rare" }], [{ kind: "rarity", value: "mythic" }]] },
      ]),
    ).toEqual(["Rare or Mythic"]);
  });

  it("applies Price you paid From/To inclusively and reads the fields back", async () => {
    const { latest } = await renderPanel();
    const from = field<HTMLInputElement>('[aria-label="$ from"]');
    const to = field<HTMLInputElement>('[aria-label="$ to"]');
    await change(from, "1");
    await change(to, "5");
    expect(latest()).toEqual([
      { kind: "purchase-price", operator: "gt", value: "0.99999999" },
      { kind: "purchase-price", operator: "lt", value: "5.00000001" },
    ]);
    expect(collectionFilterChips(latest())[0]?.label).toBe("Paid $1 to $5");
    await act(async () => root.unmount());
    root = createRoot(container);
    const reopened = await renderPanel({ initialFilters: latest() });
    expect(field<HTMLInputElement>('[aria-label="$ from"]').value).toBe("1");
    expect(field<HTMLInputElement>('[aria-label="$ to"]').value).toBe("5");
    expect(reopened.latest()).toEqual(latest());
  });

  it("applies color mode, language, rarity, text, set validation and Mana value rows at once", async () => {
    const { latest, closes } = await renderPanel();
    await clickButton("Red");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "including", colors: ["R"] }]);
    await clickButton("Exactly");
    expect(latest()).toEqual([{ kind: "color-identity", mode: "exact", colors: ["R"] }]);
    await change(field<HTMLSelectElement>("#collection-filters-language"), "ja");
    expect(latest()).toEqual([
      { kind: "color-identity", mode: "exact", colors: ["R"] },
      { kind: "language", value: "ja" },
    ]);
    await clickButton("Mythic");
    expect(latest()).toEqual([
      { kind: "color-identity", mode: "exact", colors: ["R"] },
      { kind: "language", value: "ja" },
      { kind: "rarity", value: "mythic" },
    ]);
    const typeLine = field<HTMLInputElement>("#collection-filters-type-line");
    await change(typeLine, "Elf");
    await key(typeLine, "Enter");
    expect(latest()).toContainEqual({ kind: "type-line", value: "Elf" });
    expect(typeLine.value).toBe("");
    const oracleText = field<HTMLInputElement>("#collection-filters-oracle-text");
    await change(oracleText, "draw a card");
    await leave(oracleText);
    expect(latest()).toContainEqual({ kind: "oracle-text", value: "draw a card" });
    expect(oracleText.value).toBe("");
    const manaFrom = field<HTMLInputElement>('[aria-label="Mana value from"]');
    const manaTo = field<HTMLInputElement>('[aria-label="Mana value to"]');
    await change(manaFrom, "3");
    await change(manaTo, "4");
    expect(latest()).toContainEqual({ kind: "mana-value", operator: "gte", value: 3 });
    expect(latest()).toContainEqual({ kind: "mana-value", operator: "lte", value: 4 });
    const setCode = field<HTMLInputElement>("#collection-filters-set");
    await change(setCode, "A-B");
    await clickButton("Show 41 cards");
    expect(closes).toEqual([]);
    expect(text()).toContain("A set code has only letters and digits, 20 at most.");
    expect(setCode.value).toBe("A-B");
    await change(setCode, "TST");
    await clickButton("Show 41 cards");
    expect(latest()).toContainEqual({ kind: "set", value: "TST" });
    expect(closes).toHaveLength(1);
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

  it("keeps the same titles and grouped headings as the brief", async () => {
    await renderPanel();
    expect(text()).toContain("Filter this binder");
    expect(text()).toContain("Your copies");
    expect(text()).toContain("The card");
    expect(text()).not.toContain("Value change and Altered/Misprint");
    expect(
      [...container.querySelectorAll('[role="group"][aria-label="Condition"] button')].map((item) => item.textContent),
    ).toEqual(["Mint", "Near Mint", "Excellent", "Good", "Lightly Played", "Played", "Poor"]);
  });
});
