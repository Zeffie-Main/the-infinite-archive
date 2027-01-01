import type { CollectionSort } from "../shared/types.js";

export const COLLECTION_DISPLAY_PREFERENCES_KEY = "mtg-tool.collection-display.v1";

export type CollectionBinderSort = {
  sort: CollectionSort;
  direction: "asc" | "desc";
};

export const DEFAULT_BINDER_SORT: CollectionBinderSort = {
  sort: "price",
  direction: "desc",
};

export const DEFAULT_BINDER_GROUP_PRINTINGS = false;

type CollectionBinderPreferences = CollectionBinderSort & {
  groupPrintings: boolean;
};

export type CollectionDisplayPreferences = {
  hideOverviewValues: boolean;
};

export const DEFAULT_COLLECTION_DISPLAY_PREFERENCES: CollectionDisplayPreferences = {
  hideOverviewValues: false,
};

const MAX_SAVED_BINDER_SORTS = 200;
const COLLECTION_SORTS: ReadonlySet<unknown> = new Set<CollectionSort>([
  "name",
  "set",
  "collector-number",
  "rarity",
  "quantity",
  "price",
]);

type StoredRecord = {
  version: 1;
  hideOverviewValues?: unknown;
  binderSorts?: unknown;
  [key: string]: unknown;
};

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRecord(storage: StorageLike): StoredRecord | null {
  const raw = storage.getItem(COLLECTION_DISPLAY_PREFERENCES_KEY);
  if (!raw) return null;
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.version !== 1) return null;
  return value as StoredRecord;
}

function isBinderSort(value: unknown): value is CollectionBinderSort {
  if (!isRecord(value)) return false;
  return COLLECTION_SORTS.has(value.sort) && (value.direction === "asc" || value.direction === "desc");
}

function readBinderPreferences(record: StoredRecord | null): Record<string, CollectionBinderPreferences> {
  if (!record || !isRecord(record.binderSorts)) return {};
  const preferences: Record<string, CollectionBinderPreferences> = {};
  for (const [binderId, value] of Object.entries(record.binderSorts)) {
    if (!isBinderSort(value)) continue;
    const saved = value as Record<string, unknown>;
    preferences[binderId] = {
      sort: value.sort,
      direction: value.direction,
      groupPrintings: typeof saved.groupPrintings === "boolean" ? saved.groupPrintings : false,
    };
  }
  return preferences;
}

function writeBinderPreferences(binderId: string, value: CollectionBinderPreferences, storage: StorageLike): boolean {
  if (!storage || !isBinderSort(value) || typeof value.groupPrintings !== "boolean") return false;
  try {
    const existing = readRecord(storage);
    const preferences = readBinderPreferences(existing);
    delete preferences[binderId];
    preferences[binderId] = {
      sort: value.sort,
      direction: value.direction,
      groupPrintings: value.groupPrintings,
    };
    const keys = Object.keys(preferences);
    for (const key of keys.slice(0, Math.max(0, keys.length - MAX_SAVED_BINDER_SORTS))) {
      delete preferences[key];
    }
    const record: StoredRecord = {
      ...(existing ?? {}),
      version: 1,
      binderSorts: preferences,
    };
    storage.setItem(COLLECTION_DISPLAY_PREFERENCES_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads the overview-only display preference. Missing, malformed, unreadable or
 * incompatible records fall back to the default instead of leaking a partial
 * value into the cards. Storage failure is reported by save/reset, not thrown.
 */
export function loadCollectionDisplayPreferences(
  storage: StorageLike | null = defaultStorage(),
): CollectionDisplayPreferences {
  if (!storage) return { ...DEFAULT_COLLECTION_DISPLAY_PREFERENCES };
  try {
    const record = readRecord(storage);
    return record && typeof record.hideOverviewValues === "boolean"
      ? { hideOverviewValues: record.hideOverviewValues }
      : { ...DEFAULT_COLLECTION_DISPLAY_PREFERENCES };
  } catch {
    return { ...DEFAULT_COLLECTION_DISPLAY_PREFERENCES };
  }
}

/**
 * Reads one binder's sort. Missing, malformed or unavailable storage falls back
 * to price descending, so opening a binder never fails on preference storage.
 */
export function loadBinderSort(binderId: string, storage: StorageLike | null = defaultStorage()): CollectionBinderSort {
  if (!storage) return { ...DEFAULT_BINDER_SORT };
  try {
    const saved = readBinderPreferences(readRecord(storage))[binderId];
    return saved ? { sort: saved.sort, direction: saved.direction } : { ...DEFAULT_BINDER_SORT };
  } catch {
    return { ...DEFAULT_BINDER_SORT };
  }
}

/** Reads one binder's printings choice; a new or old record defaults to Every printing. */
export function loadBinderGroupPrintings(binderId: string, storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return DEFAULT_BINDER_GROUP_PRINTINGS;
  try {
    return readBinderPreferences(readRecord(storage))[binderId]?.groupPrintings ?? DEFAULT_BINDER_GROUP_PRINTINGS;
  } catch {
    return DEFAULT_BINDER_GROUP_PRINTINGS;
  }
}

/**
 * Persists one binder's sort while preserving its printings choice and sibling
 * fields in the versioned record. Re-saving a binder refreshes its recency and
 * keeps the record bounded.
 */
export function saveBinderSort(
  binderId: string,
  value: CollectionBinderSort,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage || !isBinderSort(value)) return false;
  try {
    const saved = readBinderPreferences(readRecord(storage))[binderId];
    return writeBinderPreferences(
      binderId,
      {
        sort: value.sort,
        direction: value.direction,
        groupPrintings: saved?.groupPrintings ?? DEFAULT_BINDER_GROUP_PRINTINGS,
      },
      storage,
    );
  } catch {
    return false;
  }
}

/**
 * Persists one binder's printings choice while preserving its sort and sibling
 * fields in the versioned record.
 */
export function saveBinderGroupPrintings(
  binderId: string,
  groupPrintings: boolean,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage || typeof groupPrintings !== "boolean") return false;
  try {
    const saved = readBinderPreferences(readRecord(storage))[binderId];
    return writeBinderPreferences(
      binderId,
      {
        sort: saved?.sort ?? DEFAULT_BINDER_SORT.sort,
        direction: saved?.direction ?? DEFAULT_BINDER_SORT.direction,
        groupPrintings,
      },
      storage,
    );
  } catch {
    return false;
  }
}

/**
 * Persists only the overview display field while preserving any unrelated
 * fields already stored in this versioned record. Returns false when storage is
 * unavailable so the caller can report a truthful, non-destructive failure.
 */
export function saveCollectionDisplayPreferences(
  preferences: CollectionDisplayPreferences,
  storage: StorageLike | null = defaultStorage(),
): boolean {
  if (!storage) return false;
  try {
    const existing = readRecord(storage);
    const record: StoredRecord = {
      ...(existing ?? {}),
      version: 1,
      hideOverviewValues: preferences.hideOverviewValues,
    };
    storage.setItem(COLLECTION_DISPLAY_PREFERENCES_KEY, JSON.stringify(record));
    return true;
  } catch {
    return false;
  }
}

/**
 * Restores the default overview display while retaining unrelated preferences
 * in the same record. A corrupt record is simply replaced by the default.
 */
export function resetCollectionDisplayPreferences(storage: StorageLike | null = defaultStorage()): boolean {
  if (!storage) return false;
  try {
    const existing = readRecord(storage);
    if (!existing) {
      storage.removeItem(COLLECTION_DISPLAY_PREFERENCES_KEY);
      return true;
    }
    storage.setItem(
      COLLECTION_DISPLAY_PREFERENCES_KEY,
      JSON.stringify({ ...existing, version: 1, hideOverviewValues: false }),
    );
    return true;
  } catch {
    return false;
  }
}

export type CollectionOverviewBoxPreferences = {
  expanded: boolean;
  breakdownBy: "cards" | "value";
};

/** The overview box's remembered More/Less and By cards/By value, in the same record. */
export function loadCollectionOverviewBox(
  storage: StorageLike | null = defaultStorage(),
): CollectionOverviewBoxPreferences {
  let record: StoredRecord | null = null;
  try {
    record = storage && readRecord(storage);
  } catch {
    // Unreadable storage means the defaults.
  }
  return {
    expanded: record?.overviewExpanded === true,
    breakdownBy: record?.breakdownBy === "value" ? "value" : "cards",
  };
}

/** The choice still applies to the open screen when storage refuses it. */
export function saveCollectionOverviewBox(
  { expanded, breakdownBy }: CollectionOverviewBoxPreferences,
  storage: StorageLike | null = defaultStorage(),
): void {
  try {
    const record: StoredRecord = {
      ...DEFAULT_COLLECTION_DISPLAY_PREFERENCES,
      ...(storage && readRecord(storage)),
      version: 1,
      overviewExpanded: expanded,
      breakdownBy,
    };
    storage?.setItem(COLLECTION_DISPLAY_PREFERENCES_KEY, JSON.stringify(record));
  } catch {
    // Nothing to report: the box works without being remembered.
  }
}
