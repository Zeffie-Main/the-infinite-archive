// @vitest-environment happy-dom
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type SavedFilter, useFilterPresets } from "./filter-presets.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const V3_KEY = "mtg-tool.saved-filters.v3";
const CARDS_KEY = "mtg-tool.catalog-filter-presets.v2";
const BINDERS_KEY = "mtg-tool.collection-filter-presets.v1";

const commonFilters = [
  { kind: "rarity", value: "rare" },
  { kind: "color-identity", mode: "including", colors: ["R"] },
  { kind: "set", value: "tst" },
];

let container: HTMLDivElement;
let root: Root;
let current: (ReturnType<typeof useFilterPresets> & { message: string }) | null = null;

function Harness({ fits }: { fits?: (preset: SavedFilter) => boolean }) {
  const [message, setMessage] = useState("");
  const hook = useFilterPresets(fits ?? (() => true), setMessage);
  current = { ...hook, message };
  return null;
}

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  current = null;
  window.localStorage.clear();
  vi.restoreAllMocks();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  window.localStorage.clear();
  vi.restoreAllMocks();
});

async function renderHook(fits?: (preset: SavedFilter) => boolean) {
  await act(async () => root.render(<Harness fits={fits} />));
  return current!;
}

const typeName = async (name: string) => {
  await act(async () => current!.setPresetName(name));
};
const save = async (build: (name: string) => SavedFilter) => {
  await act(async () => current!.savePreset(build));
};
const select = async (name: string) => {
  await act(async () => current!.setSelectedPreset(name));
};
const apply = async (applyPreset: (preset: SavedFilter) => void) => {
  await act(async () => current!.applyPreset(applyPreset));
};
const remove = async () => {
  await act(async () => current!.deletePreset());
};

describe("shared saved filter hook", () => {
  it("builds one in-memory list from both old keys, merging equal filters and renaming colliding binder presets", async () => {
    const cards = [
      { version: 2, name: "Rare", filters: commonFilters, groupPrintings: false },
      { version: 2, name: "Same", filters: [{ kind: "rarity", value: "mythic" }], groupPrintings: true },
      { version: 2, name: "Same (binder)", filters: [{ kind: "rarity", value: "rare" }], groupPrintings: true },
      { version: 2, name: "Broken cards", filters: [{ kind: "nope" }], groupPrintings: true },
    ];
    const binders = [
      { version: 1, name: "rare", filters: commonFilters, sort: "rarity", direction: "asc" },
      {
        version: 1,
        name: "Same",
        filters: [{ kind: "condition", value: "good" }],
        sort: "quantity",
        direction: "desc",
      },
      {
        version: 1,
        name: "Only binder",
        filters: [{ kind: "quantity", operator: "gt", value: 1 }],
        sort: "price",
        direction: "desc",
      },
      { version: 1, name: "Broken binder", filters: [{ kind: "nope" }], sort: "price", direction: "desc" },
    ];
    window.localStorage.setItem(CARDS_KEY, JSON.stringify(cards));
    window.localStorage.setItem(BINDERS_KEY, JSON.stringify(binders));

    await renderHook();
    const storedNames = current!.presets.map(({ fits, ...preset }) => ({ ...preset }));

    expect(storedNames.map((preset) => preset.name).sort()).toEqual([
      "Only binder",
      "Rare",
      "Same",
      "Same (binder 2)",
      "Same (binder)",
    ]);
    expect(storedNames.find((preset) => preset.name === "Rare")).toEqual({
      version: 3,
      name: "Rare",
      filters: commonFilters,
      groupPrintings: false,
      sort: "rarity",
      direction: "asc",
    });
    expect(storedNames.find((preset) => preset.name === "Same (binder 2)")).toEqual({
      version: 3,
      name: "Same (binder 2)",
      filters: [{ kind: "condition", value: "good" }],
      sort: "quantity",
      direction: "desc",
    });
    expect(window.localStorage.getItem(V3_KEY)).toBeNull();
    expect(window.localStorage.getItem(CARDS_KEY)).toBe(JSON.stringify(cards));
    expect(window.localStorage.getItem(BINDERS_KEY)).toBe(JSON.stringify(binders));
  });

  it("reports fits for each preset, replaces a matching name in another case on save, and leaves old keys untouched", async () => {
    const cardsRaw = JSON.stringify([{ version: 2, name: "Rare", filters: commonFilters, groupPrintings: true }]);
    const bindersRaw = JSON.stringify([
      { version: 1, name: "Rare", filters: commonFilters, sort: "rarity", direction: "asc" },
    ]);
    window.localStorage.setItem(CARDS_KEY, cardsRaw);
    window.localStorage.setItem(BINDERS_KEY, bindersRaw);

    await renderHook((preset) => preset.filters.every((filter) => (filter as { kind: string }).kind === "set"));
    expect(current!.presets.map((preset) => [preset.name, preset.fits])).toEqual([["Rare", false]]);

    await typeName("  rArE  ");
    await save((name) => ({ version: 3, name, filters: [{ kind: "set", value: "two" }], groupPrintings: false }));

    const stored = JSON.parse(window.localStorage.getItem(V3_KEY) ?? "[]") as SavedFilter[];
    expect(stored).toEqual([
      { version: 3, name: "rArE", filters: [{ kind: "set", value: "two" }], groupPrintings: false },
    ]);
    expect(current!.presets.map((preset) => [preset.name, preset.fits])).toEqual([["rArE", true]]);
    expect(current!.message).toBe("Saved “rArE” on this computer.");
    expect(window.localStorage.getItem(CARDS_KEY)).toBe(cardsRaw);
    expect(window.localStorage.getItem(BINDERS_KEY)).toBe(bindersRaw);
  });

  it("re-reads storage on save and delete so a change from the other screen is kept", async () => {
    const first = { version: 3, name: "A", filters: [], groupPrintings: true };
    window.localStorage.setItem(V3_KEY, JSON.stringify([first]));
    await renderHook();
    const other = { version: 3, name: "B", filters: [], sort: "rarity", direction: "asc" };
    window.localStorage.setItem(V3_KEY, JSON.stringify([first, other]));

    await typeName("C");
    await save((name) => ({ version: 3, name, filters: [] }));
    let stored = JSON.parse(window.localStorage.getItem(V3_KEY) ?? "[]") as SavedFilter[];
    expect(stored.map((preset) => preset.name)).toEqual(["A", "B", "C"]);

    const addedMeanwhile = { version: 3, name: "D", filters: [], sort: "price", direction: "desc" };
    window.localStorage.setItem(V3_KEY, JSON.stringify([...stored, addedMeanwhile]));
    await select("B");
    await remove();
    stored = JSON.parse(window.localStorage.getItem(V3_KEY) ?? "[]") as SavedFilter[];
    expect(stored.map((preset) => preset.name)).toEqual(["A", "C", "D"]);
    expect(current!.message).toBe("Saved combination removed.");
  });

  it("returns an empty list without throwing on damaged JSON in the new or old keys", async () => {
    window.localStorage.setItem(V3_KEY, "{not json");
    await expect(renderHook()).resolves.toBeDefined();
    expect(current!.presets).toEqual([]);

    await act(async () => root.unmount());
    root = createRoot(container);
    window.localStorage.clear();
    window.localStorage.setItem(CARDS_KEY, "{not json");
    window.localStorage.setItem(BINDERS_KEY, "also not json");
    await renderHook();
    expect(current!.presets).toEqual([]);
  });

  it("keeps a wrong-shaped stored entry when a later save writes the list", async () => {
    const good = { version: 3, name: "Good", filters: [], groupPrintings: true };
    const oldShape = { version: 2, name: "Old shape", filters: [] };
    const nonsense = { nonsense: true };
    window.localStorage.setItem(V3_KEY, JSON.stringify([good, oldShape, nonsense]));

    await renderHook();
    expect(current!.presets.map((preset) => preset.name)).toEqual(["Good"]);

    await typeName("Fresh");
    await save((name) => ({ version: 3, name, filters: [], sort: "rarity", direction: "asc" }));

    const stored = JSON.parse(window.localStorage.getItem(V3_KEY) ?? "[]") as unknown[];
    expect(stored).toHaveLength(4);
    expect(stored).toContainEqual(good);
    expect(stored).toContainEqual(oldShape);
    expect(stored).toContainEqual(nonsense);
  });

  it("shows the existing failure message and keeps the list when storage is full", async () => {
    const existing = { version: 3, name: "Existing", filters: [], groupPrintings: true };
    window.localStorage.setItem(V3_KEY, JSON.stringify([existing]));
    await renderHook();
    const spy = vi.spyOn(window.localStorage, "setItem").mockImplementation(() => {
      throw new Error("full");
    });

    await typeName("New one");
    await save((name) => ({ version: 3, name, filters: [] }));
    expect(current!.message).toBe("This browser could not save the filter combination locally.");
    expect(current!.presets.map((preset) => preset.name)).toEqual(["Existing"]);
    expect(JSON.parse(window.localStorage.getItem(V3_KEY) ?? "[]")).toEqual([existing]);

    await select("Existing");
    await remove();
    expect(current!.message).toBe("This browser could not update saved combinations.");
    expect(current!.presets.map((preset) => preset.name)).toEqual(["Existing"]);
    expect(JSON.parse(window.localStorage.getItem(V3_KEY) ?? "[]")).toEqual([existing]);
    spy.mockRestore();
  });

  it("returns each preset with the fits answer and applies only a fitting one", async () => {
    window.localStorage.setItem(
      V3_KEY,
      JSON.stringify([
        { version: 3, name: "Does not fit", filters: [{ kind: "quantity", operator: "gt", value: 1 }] },
        { version: 3, name: "Fits", filters: [{ kind: "rarity", value: "rare" }] },
      ]),
    );
    await renderHook((preset) => preset.filters.every((filter) => (filter as { kind: string }).kind !== "quantity"));
    expect(current!.presets.map((preset) => [preset.name, preset.fits])).toEqual([
      ["Does not fit", false],
      ["Fits", true],
    ]);

    const applied: string[] = [];
    await select("Does not fit");
    await apply((preset) => applied.push(preset.name));
    expect(applied).toEqual([]);
    expect(current!.message).toBe("");

    await select("Fits");
    await apply((preset) => applied.push(preset.name));
    expect(applied).toEqual(["Fits"]);
    expect(current!.message).toBe("Applied “Fits”.");
  });
});
