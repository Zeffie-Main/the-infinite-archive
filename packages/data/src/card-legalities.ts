import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

/** Scryfall's own `legalities.modern` per Oracle ID, from the deck builder's installed card file. */
export interface ModernLegalities {
  /** Scryfall's bulk `updated_at`, when `meta.json` carries a valid date. */
  dataDate?: string;
  values: ReadonlyMap<string, string>;
}

async function load(directory: string): Promise<ModernLegalities | undefined> {
  try {
    const parsed = JSON.parse(await readFile(join(directory, "cards.json"), "utf8")) as unknown;
    if (!Array.isArray(parsed)) return undefined;
    const values = new Map<string, string>();
    for (const entry of parsed) {
      const card = entry as { oracle_id?: unknown; legalities?: { modern?: unknown } } | null | undefined;
      const value = card?.legalities?.modern;
      if (typeof card?.oracle_id === "string" && typeof value === "string") values.set(card.oracle_id, value);
    }
    let dataDate: string | undefined;
    try {
      const meta = JSON.parse(await readFile(join(directory, "meta.json"), "utf8")) as { updated_at?: unknown } | null;
      if (typeof meta?.updated_at === "string" && /^\d{4}-\d{2}-\d{2}/u.test(meta.updated_at))
        dataDate = meta.updated_at;
    } catch {
      // A missing or damaged meta file only costs the data date.
    }
    return { ...(dataDate === undefined ? {} : { dataDate }), values };
  } catch {
    return undefined;
  }
}

let current: { key: string; loading: Promise<ModernLegalities | undefined> } | undefined;

/**
 * Reads the installed deck-builder card file once per path, mtime and size and keeps the values in memory
 * until either file changes. Undefined when `cards.json` is missing or damaged, which leaves every card's
 * legality unknown; a missing `meta.json` only omits the data date.
 */
export async function readModernLegalities(directory: string): Promise<ModernLegalities | undefined> {
  let cardStat: Awaited<ReturnType<typeof stat>>;
  let metaStat: Awaited<ReturnType<typeof stat>> | undefined;
  try {
    [cardStat, metaStat] = await Promise.all([
      stat(join(directory, "cards.json")),
      stat(join(directory, "meta.json")).catch(() => undefined),
    ]);
  } catch {
    if (current) current = undefined;
    return undefined;
  }
  const key = `${directory}|${cardStat.mtimeMs}:${cardStat.size}|${metaStat ? `${metaStat.mtimeMs}:${metaStat.size}` : "missing"}`;
  if (current?.key !== key) current = { key, loading: load(directory) };
  const entry = current;
  const loaded = await entry.loading;
  if (!loaded && current === entry) current = undefined;
  return loaded;
}
