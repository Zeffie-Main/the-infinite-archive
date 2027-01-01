import type { DeckEntryCatalogFactsResponse, DeckEntryQuantityChange } from "@mtg-tool/shared";
import { finishLabel } from "../shared/formatting.js";

export const comparisonBoardLabels = {
  commander: "Commander",
  mainboard: "Mainboard",
  sideboard: "Sideboard",
  companion: "Companion",
  considering: "Considering",
  maybeboard: "Maybeboard",
};
export type ComparisonFactIndex = ReadonlyMap<string, DeckEntryCatalogFactsResponse["facts"][number]>;
export function indexComparisonFacts(facts?: DeckEntryCatalogFactsResponse): ComparisonFactIndex {
  return new Map(facts?.facts.map((fact) => [fact.entryId, fact]));
}
export function requirementPrintingLabel(
  change: DeckEntryQuantityChange,
  beforeFacts?: ComparisonFactIndex,
  afterFacts?: ComparisonFactIndex,
): string {
  if (change.printing.state === "unlocked") return "Printing not specified";
  const printing = change.printing;
  const finish = printing.finish.state === "exact" ? finishLabel(printing.finish.value) : "Any finish";
  const candidates = [
    change.afterEntryId ? afterFacts?.get(change.afterEntryId) : undefined,
    change.beforeEntryId ? beforeFacts?.get(change.beforeEntryId) : undefined,
  ];
  const exact = candidates.find(
    (fact) =>
      fact?.art.state === "known" && fact.art.previewKind === "assigned" && fact.art.printingId === printing.printingId,
  )?.art;
  return exact?.state === "known"
    ? `${exact.setCode.toUpperCase()} · #${exact.collectorNumber} · ${finish}`
    : `Exact printing details unavailable · ${finish}`;
}
export function requirementChangeLabel(change: DeckEntryQuantityChange) {
  return change.beforeQuantity === 0 ? "Added" : change.afterQuantity === 0 ? "Removed" : "Quantity changed";
}
