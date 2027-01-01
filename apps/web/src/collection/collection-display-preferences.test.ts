import { describe, expect, it } from "vitest";
import {
  COLLECTION_DISPLAY_PREFERENCES_KEY,
  DEFAULT_BINDER_GROUP_PRINTINGS,
  DEFAULT_BINDER_SORT,
  DEFAULT_COLLECTION_DISPLAY_PREFERENCES,
  loadBinderGroupPrintings,
  loadBinderSort,
  loadCollectionDisplayPreferences,
  resetCollectionDisplayPreferences,
  saveBinderGroupPrintings,
  saveBinderSort,
  saveCollectionDisplayPreferences,
  type CollectionDisplayPreferences,
} from "./collection-display-preferences.js";

function memoryStorage(initial?: string) {
  const values = new Map<string, string>();
  if (initial !== undefined) values.set(COLLECTION_DISPLAY_PREFERENCES_KEY, initial);
  return {
    getItem(key: string) {
      return values.get(key) ?? null;
    },
    setItem(key: string, value: string) {
      values.set(key, value);
    },
    removeItem(key: string) {
      values.delete(key);
    },
    raw() {
      return values.get(COLLECTION_DISPLAY_PREFERENCES_KEY) ?? null;
    },
  };
}

function throwingStorage() {
  return {
    getItem() {
      throw new Error("storage unavailable");
    },
    setItem() {
      throw new Error("storage unavailable");
    },
    removeItem() {
      throw new Error("storage unavailable");
    },
  };
}

describe("collection overview display preferences", () => {
  it("defaults to showing values when no stored record exists", () => {
    expect(loadCollectionDisplayPreferences(memoryStorage())).toEqual(DEFAULT_COLLECTION_DISPLAY_PREFERENCES);
    expect(loadCollectionDisplayPreferences(null)).toEqual(DEFAULT_COLLECTION_DISPLAY_PREFERENCES);
  });

  it("loads the validated versioned record", () => {
    const storage = memoryStorage(JSON.stringify({ version: 1, hideOverviewValues: true }));
    expect(loadCollectionDisplayPreferences(storage)).toEqual({ hideOverviewValues: true });
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["unknown version", JSON.stringify({ version: 2, hideOverviewValues: true })],
    ["missing field", JSON.stringify({ version: 1 })],
    ["wrong field type", JSON.stringify({ version: 1, hideOverviewValues: "yes" })],
    ["array", JSON.stringify([1, 2])],
  ])("treats %s as the default without throwing", (_label, raw) => {
    expect(loadCollectionDisplayPreferences(memoryStorage(raw))).toEqual(DEFAULT_COLLECTION_DISPLAY_PREFERENCES);
  });

  it("fails safely when storage cannot be read or written", () => {
    expect(loadCollectionDisplayPreferences(throwingStorage())).toEqual(DEFAULT_COLLECTION_DISPLAY_PREFERENCES);
    const preferences: CollectionDisplayPreferences = { hideOverviewValues: true };
    expect(saveCollectionDisplayPreferences(preferences, throwingStorage())).toBe(false);
    expect(resetCollectionDisplayPreferences(throwingStorage())).toBe(false);
  });

  it("writes a versioned record and preserves unrelated fields in the same record", () => {
    const storage = memoryStorage(JSON.stringify({ version: 1, hideOverviewValues: false, density: "compact" }));
    expect(saveCollectionDisplayPreferences({ hideOverviewValues: true }, storage)).toBe(true);
    expect(JSON.parse(storage.raw()!)).toEqual({
      version: 1,
      hideOverviewValues: true,
      density: "compact",
    });
  });

  it("resets only the overview value preference and keeps other stored preferences", () => {
    const storage = memoryStorage(JSON.stringify({ version: 1, hideOverviewValues: true, density: "compact" }));
    expect(resetCollectionDisplayPreferences(storage)).toBe(true);
    expect(JSON.parse(storage.raw()!)).toEqual({
      version: 1,
      hideOverviewValues: false,
      density: "compact",
    });
  });
});

describe("collection binder sort preferences", () => {
  it("defaults every binder to price descending without stored state", () => {
    expect(loadBinderSort("alpha", memoryStorage())).toEqual(DEFAULT_BINDER_SORT);
    expect(loadBinderSort("alpha", null)).toEqual(DEFAULT_BINDER_SORT);
    expect(DEFAULT_BINDER_SORT).toEqual({ sort: "price", direction: "desc" });
  });

  it("loads one binder's saved sort and leaves other binders on the default", () => {
    const storage = memoryStorage(
      JSON.stringify({
        version: 1,
        hideOverviewValues: false,
        binderSorts: {
          alpha: { sort: "set", direction: "asc" },
          bravo: { sort: "quantity", direction: "desc" },
        },
      }),
    );
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "set", direction: "asc" });
    expect(loadBinderSort("bravo", storage)).toEqual({ sort: "quantity", direction: "desc" });
    expect(loadBinderSort("charlie", storage)).toEqual(DEFAULT_BINDER_SORT);
  });

  it.each([
    ["malformed JSON", "{not-json"],
    ["unknown version", JSON.stringify({ version: 2, binderSorts: { alpha: { sort: "set", direction: "asc" } } })],
    ["non-record binderSorts", JSON.stringify({ version: 1, binderSorts: [] })],
    ["unknown sort", JSON.stringify({ version: 1, binderSorts: { alpha: { sort: "oracle", direction: "asc" } } })],
    [
      "unknown direction",
      JSON.stringify({ version: 1, binderSorts: { alpha: { sort: "set", direction: "sideways" } } }),
    ],
    ["wrong record shape", JSON.stringify({ version: 1, binderSorts: { alpha: "set" } })],
  ])("treats %s as the default without throwing", (_label, raw) => {
    const storage = memoryStorage(raw);
    expect(loadBinderSort("alpha", storage)).toEqual(DEFAULT_BINDER_SORT);
    expect(loadBinderSort("alpha", storage)).not.toBe(DEFAULT_BINDER_SORT);
  });

  it("fails safely when storage cannot be read or written", () => {
    const storage = throwingStorage();
    expect(loadBinderSort("alpha", storage)).toEqual(DEFAULT_BINDER_SORT);
    expect(saveBinderSort("alpha", { sort: "set", direction: "asc" }, storage)).toBe(false);
  });

  it("keeps a record with only binderSorts valid for both readers and preserves each field", () => {
    const storage = memoryStorage(
      JSON.stringify({ version: 1, binderSorts: { alpha: { sort: "set", direction: "asc" } } }),
    );
    expect(loadCollectionDisplayPreferences(storage)).toEqual(DEFAULT_COLLECTION_DISPLAY_PREFERENCES);
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "set", direction: "asc" });

    expect(saveCollectionDisplayPreferences({ hideOverviewValues: true }, storage)).toBe(true);
    expect(loadCollectionDisplayPreferences(storage)).toEqual({ hideOverviewValues: true });
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "set", direction: "asc" });

    expect(saveBinderSort("bravo", { sort: "rarity", direction: "desc" }, storage)).toBe(true);
    expect(loadCollectionDisplayPreferences(storage)).toEqual({ hideOverviewValues: true });
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "set", direction: "asc" });
    expect(loadBinderSort("bravo", storage)).toEqual({ sort: "rarity", direction: "desc" });
  });

  it("keeps hideOverviewValues when only a binder sort is saved into an existing preference record", () => {
    const storage = memoryStorage(JSON.stringify({ version: 1, hideOverviewValues: true }));
    expect(loadBinderSort("alpha", storage)).toEqual(DEFAULT_BINDER_SORT);
    expect(saveBinderSort("alpha", { sort: "set", direction: "asc" }, storage)).toBe(true);
    expect(loadCollectionDisplayPreferences(storage)).toEqual({ hideOverviewValues: true });
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "set", direction: "asc" });
  });

  it("keeps only the 200 most recently saved binders", () => {
    const storage = memoryStorage();
    for (let index = 0; index <= 200; index += 1) {
      expect(
        saveBinderSort(
          `binder-${index}`,
          index % 2 === 0 ? { sort: "set", direction: "asc" } : { sort: "price", direction: "desc" },
          storage,
        ),
      ).toBe(true);
    }
    expect(loadBinderSort("binder-0", storage)).toEqual(DEFAULT_BINDER_SORT);
    expect(loadBinderSort("binder-1", storage)).toEqual({ sort: "price", direction: "desc" });
    expect(loadBinderSort("binder-200", storage)).toEqual({ sort: "set", direction: "asc" });

    expect(saveBinderSort("binder-1", { sort: "rarity", direction: "asc" }, storage)).toBe(true);
    expect(saveBinderSort("binder-201", { sort: "quantity", direction: "desc" }, storage)).toBe(true);
    expect(loadBinderSort("binder-1", storage)).toEqual({ sort: "rarity", direction: "asc" });
    expect(loadBinderSort("binder-2", storage)).toEqual(DEFAULT_BINDER_SORT);
    expect(loadBinderSort("binder-201", storage)).toEqual({ sort: "quantity", direction: "desc" });
    const stored = JSON.parse(storage.raw()!) as { binderSorts: Record<string, unknown> };
    expect(Object.keys(stored.binderSorts)).toHaveLength(200);
  });

  it("defaults the printings choice to Every printing and keeps old sort-only records valid", () => {
    expect(DEFAULT_BINDER_GROUP_PRINTINGS).toBe(false);
    expect(loadBinderGroupPrintings("alpha", memoryStorage())).toBe(false);
    expect(loadBinderGroupPrintings("alpha", null)).toBe(false);
    const storage = memoryStorage(
      JSON.stringify({ version: 1, binderSorts: { alpha: { sort: "set", direction: "asc" } } }),
    );
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "set", direction: "asc" });
    expect(loadBinderGroupPrintings("alpha", storage)).toBe(false);
    expect(loadBinderGroupPrintings("bravo", storage)).toBe(false);
  });

  it("keeps the printings choice when a sort is saved and the sort when the choice is saved", () => {
    const storage = memoryStorage();
    expect(saveBinderGroupPrintings("alpha", true, storage)).toBe(true);
    expect(loadBinderGroupPrintings("alpha", storage)).toBe(true);
    expect(loadBinderSort("alpha", storage)).toEqual(DEFAULT_BINDER_SORT);

    expect(saveBinderSort("alpha", { sort: "rarity", direction: "asc" }, storage)).toBe(true);
    expect(loadBinderGroupPrintings("alpha", storage)).toBe(true);
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "rarity", direction: "asc" });
    expect(loadBinderGroupPrintings("bravo", storage)).toBe(false);

    expect(saveBinderGroupPrintings("alpha", false, storage)).toBe(true);
    expect(loadBinderSort("alpha", storage)).toEqual({ sort: "rarity", direction: "asc" });
    expect(loadBinderGroupPrintings("alpha", storage)).toBe(false);
  });

  it("fails safely for the printings choice when storage cannot be read or written", () => {
    const storage = throwingStorage();
    expect(loadBinderGroupPrintings("alpha", storage)).toBe(false);
    expect(saveBinderGroupPrintings("alpha", true, storage)).toBe(false);
  });
});
