import { catalogExplorerFilterSchema, collectionExplorerFilterSchema } from "@mtg-tool/shared";
import { useState } from "react";
import type { CollectionSort } from "./types.js";

const SAVED_FILTER_STORAGE_KEY = "mtg-tool.saved-filters.v3";
const CATALOG_PRESET_STORAGE_KEY = "mtg-tool.catalog-filter-presets.v2";
const COLLECTION_PRESET_STORAGE_KEY = "mtg-tool.collection-filter-presets.v1";

export type SavedFilter = {
  version: 3;
  name: string;
  filters: unknown[];
  groupPrintings?: boolean;
  sort?: CollectionSort;
  direction?: "asc" | "desc";
};

type CatalogPreset = {
  version: 2;
  name: string;
  filters: unknown[];
  groupPrintings: boolean;
};

type CollectionPreset = {
  version: 1;
  name: string;
  filters: unknown[];
  sort: CollectionSort;
  direction: "asc" | "desc";
};

const COLLECTION_SORTS: readonly CollectionSort[] = ["name", "set", "collector-number", "rarity", "quantity", "price"];

function isCollectionSort(value: unknown): value is CollectionSort {
  return typeof value === "string" && (COLLECTION_SORTS as readonly string[]).includes(value);
}

function isCatalogPreset(value: unknown): value is CatalogPreset {
  if (!value || typeof value !== "object") return false;
  const preset = value as Partial<CatalogPreset>;
  return (
    preset.version === 2 &&
    typeof preset.name === "string" &&
    preset.name.trim().length > 0 &&
    typeof preset.groupPrintings === "boolean" &&
    Array.isArray(preset.filters) &&
    preset.filters.every((filter) => catalogExplorerFilterSchema.safeParse(filter).success)
  );
}

function isCollectionPreset(value: unknown): value is CollectionPreset {
  if (!value || typeof value !== "object") return false;
  const preset = value as Partial<CollectionPreset>;
  return (
    preset.version === 1 &&
    typeof preset.name === "string" &&
    Array.isArray(preset.filters) &&
    isCollectionSort(preset.sort) &&
    (preset.direction === "asc" || preset.direction === "desc") &&
    preset.filters.every((filter) => collectionExplorerFilterSchema.safeParse(filter).success)
  );
}

function isSavedFilter(value: unknown): value is SavedFilter {
  if (!value || typeof value !== "object") return false;
  const preset = value as Partial<SavedFilter>;
  return (
    preset.version === 3 &&
    typeof preset.name === "string" &&
    Array.isArray(preset.filters) &&
    (preset.groupPrintings === undefined || typeof preset.groupPrintings === "boolean") &&
    (preset.sort === undefined || isCollectionSort(preset.sort)) &&
    (preset.direction === undefined || preset.direction === "asc" || preset.direction === "desc")
  );
}

function readLegacy(key: string): unknown[] {
  try {
    const parsed = JSON.parse(window.localStorage.getItem(key) ?? "[]") as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function migrateLegacy(): SavedFilter[] {
  const cards = readLegacy(CATALOG_PRESET_STORAGE_KEY).filter(isCatalogPreset);
  const collection = readLegacy(COLLECTION_PRESET_STORAGE_KEY).filter(isCollectionPreset);
  const migrated: SavedFilter[] = [];
  const byName = new Map<string, SavedFilter>();
  const used = new Set<string>();
  for (const preset of cards) {
    const entry: SavedFilter = {
      version: 3,
      name: preset.name,
      filters: preset.filters,
      groupPrintings: preset.groupPrintings,
    };
    migrated.push(entry);
    const lower = preset.name.toLocaleLowerCase("en-US");
    if (!byName.has(lower)) byName.set(lower, entry);
    used.add(lower);
  }
  for (const preset of collection) {
    const lower = preset.name.toLocaleLowerCase("en-US");
    const existing = byName.get(lower);
    if (existing && JSON.stringify(existing.filters) === JSON.stringify(preset.filters)) {
      existing.sort = preset.sort;
      existing.direction = preset.direction;
      continue;
    }
    let name = preset.name;
    if (used.has(lower)) {
      for (let suffix = 1; ; suffix += 1) {
        const candidate = suffix === 1 ? `${preset.name} (binder)` : `${preset.name} (binder ${suffix})`;
        if (!used.has(candidate.toLocaleLowerCase("en-US"))) {
          name = candidate;
          break;
        }
      }
    }
    const entry: SavedFilter = {
      version: 3,
      name,
      filters: preset.filters,
      sort: preset.sort,
      direction: preset.direction,
    };
    migrated.push(entry);
    used.add(name.toLocaleLowerCase("en-US"));
  }
  return migrated.sort(compareEntries);
}

function readEntries(): unknown[] {
  try {
    const raw = window.localStorage.getItem(SAVED_FILTER_STORAGE_KEY);
    if (raw !== null) {
      const parsed = JSON.parse(raw) as unknown;
      return Array.isArray(parsed) ? parsed : [];
    }
  } catch {
    return [];
  }
  return migrateLegacy();
}

function entryName(value: unknown): string | null {
  if (!value || typeof value !== "object") return null;
  const name = (value as { name?: unknown }).name;
  return typeof name === "string" ? name : null;
}

function compareEntries(left: unknown, right: unknown) {
  const leftName = entryName(left) ?? "";
  const rightName = entryName(right) ?? "";
  return leftName.localeCompare(rightName, "en-US", { sensitivity: "base" });
}

/** Named filter combinations kept in this browser's local storage. */
export function useFilterPresets(fits: (preset: SavedFilter) => boolean, setMessage: (message: string) => void) {
  const [entries, setEntries] = useState<unknown[]>(() => readEntries());
  const [presetName, setPresetName] = useState("");
  const [selectedPreset, setSelectedPreset] = useState("");
  const presets = entries.filter(isSavedFilter).map((preset) => ({ ...preset, fits: fits(preset) }));
  const savePreset = (build: (name: string) => SavedFilter) => {
    const name = presetName.trim();
    if (!name) {
      setMessage("Enter a name before saving this combination.");
      return;
    }
    const lower = name.toLocaleLowerCase("en-US");
    try {
      const current = readEntries();
      const next = [
        ...current.filter((entry) => entryName(entry)?.toLocaleLowerCase("en-US") !== lower),
        build(name),
      ].sort(compareEntries);
      window.localStorage.setItem(SAVED_FILTER_STORAGE_KEY, JSON.stringify(next));
      setEntries(next);
      setSelectedPreset(name);
      setPresetName("");
      setMessage(`Saved “${name}” on this computer.`);
    } catch {
      setMessage("This browser could not save the filter combination locally.");
    }
  };
  const applyPreset = (apply: (preset: SavedFilter) => void) => {
    const preset = presets.find((current) => current.name === selectedPreset);
    if (!preset || !preset.fits) return;
    apply(preset);
    setMessage(`Applied “${preset.name}”.`);
  };
  const deletePreset = () => {
    try {
      const current = readEntries();
      const next = current.filter((entry) => entryName(entry) !== selectedPreset);
      window.localStorage.setItem(SAVED_FILTER_STORAGE_KEY, JSON.stringify(next));
      setEntries(next);
      setSelectedPreset("");
      setMessage("Saved combination removed.");
    } catch {
      setMessage("This browser could not update saved combinations.");
    }
  };
  return {
    presets,
    presetName,
    setPresetName,
    selectedPreset,
    setSelectedPreset,
    savePreset,
    applyPreset,
    deletePreset,
  };
}
