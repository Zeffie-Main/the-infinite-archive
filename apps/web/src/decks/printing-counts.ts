import type { Finish } from "@mtg-tool/shared";
import type { DeckCardNavigation } from "../decks.js";

/** Saved requirements across every board of the displayed immutable version. */
export function deckPrintingCounts(items: readonly DeckCardNavigation[] | undefined, oracleId: string) {
  if (!items) return undefined;
  const counts = new Map<string, number>();
  let unassigned = 0;
  for (const item of items) {
    if (item.oracleId !== oracleId) continue;
    if (!item.printingLocked || !item.printingId || !item.finish) {
      unassigned += item.quantity;
      continue;
    }
    const key = printingFinishKey(item.printingId, item.finish);
    counts.set(key, (counts.get(key) ?? 0) + item.quantity);
  }
  return { counts, unassigned };
}

export function printingFinishKey(printingId: string, finish: Finish | null): string {
  return `${printingId}:${finish ?? "unknown"}`;
}
