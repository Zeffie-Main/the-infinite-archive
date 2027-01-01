import type Database from "better-sqlite3";

export type BoosterKind = "regular" | "collector" | "other" | "none" | "unknown";

export interface BoosterContentsLookup {
  /** 1 for a readable current-format file; null when missing or invalid. */
  readonly format: number | null;
  kindOf(setCode: string, collectorNumber: string): BoosterKind;
}

// A stable global symbol shares the holder across source/built package copies,
// matching the catalog read-view marker.
const boosterContentsHolder = Symbol.for("mtg-tool.booster-contents");

interface BoosterContentsHolder {
  [boosterContentsHolder]?: BoosterContentsLookup | null;
}

function currentBoosterContents(): BoosterContentsLookup | null {
  return (globalThis as BoosterContentsHolder)[boosterContentsHolder] ?? null;
}

export function setBoosterContents(lookup: BoosterContentsLookup | null): void {
  (globalThis as BoosterContentsHolder)[boosterContentsHolder] = lookup;
}

function filterBoosterKind(kind: BoosterKind): "regular" | "collector" | "not-in-boosters" | "unknown" {
  if (kind === "other" || kind === "none") return "not-in-boosters";
  return kind;
}

export function registerBoosterKind(sqlite: Database.Database): void {
  sqlite.function("booster_kind", (setCode: unknown, collectorNumber: unknown) => {
    if (typeof setCode !== "string" || typeof collectorNumber !== "string") return "unknown";
    return filterBoosterKind(currentBoosterContents()?.kindOf(setCode, collectorNumber) ?? "unknown");
  });
}
