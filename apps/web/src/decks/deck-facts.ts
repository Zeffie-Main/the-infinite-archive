import type { DeckEntry, DeckEntryCatalogFactsResponse, DeckPrintingOption } from "@mtg-tool/shared";

export type DeckEntryFacts = DeckEntryCatalogFactsResponse["facts"][number];
export type DeckFactsIndex = { deckId: string; byIdentity: ReadonlyMap<string, DeckEntryFacts> };

function deckEntryFactKey(entry: DeckEntry): string {
  const identity =
    entry.identity.state === "known" ? `known:${entry.identity.oracleId}` : `unknown:${entry.identity.unresolvedId}`;
  const printing =
    entry.printing.state === "unlocked"
      ? "unlocked"
      : `${entry.printing.printingId}:${entry.printing.finish.state === "any" ? "any" : entry.printing.finish.value}`;
  return `${identity}|${printing}`;
}

/** Index a version's facts by card identity, added to the same deck's earlier index, so a card that was
 * removed and restored (Undo) keeps its art while its new facts load. */
export function indexDeckFacts(
  deckId: string,
  entries: readonly DeckEntry[],
  facts: readonly DeckEntryFacts[],
  previous?: DeckFactsIndex,
): DeckFactsIndex {
  const byEntry = new Map(facts.map((fact) => [fact.entryId, fact] as const));
  const byIdentity = new Map(previous?.deckId === deckId ? previous.byIdentity : []);
  for (const entry of entries) {
    const fact = byEntry.get(entry.entryId);
    if (fact) byIdentity.set(deckEntryFactKey(entry), fact);
  }
  return { deckId, byIdentity };
}

/** Facts by entry ID, looked up only by card identity, printing and finish (saves keep entry IDs, so an ID alone
 * could show a changed row the old printing's facts). */
export function deckFactsByEntry(
  deckId: string,
  entries: readonly DeckEntry[],
  index: DeckFactsIndex | undefined,
): Map<string, DeckEntryFacts> {
  const byEntry = new Map<string, DeckEntryFacts>();
  if (index?.deckId !== deckId) return byEntry;
  for (const entry of entries) {
    const fact = index.byIdentity.get(deckEntryFactKey(entry));
    if (fact) byEntry.set(entry.entryId, fact);
  }
  return byEntry;
}

/** Offer the Commander menu action only for a source-backed eligible card; missing or unknown facts offer nothing (D127). */
export function commanderEligible(facts: DeckEntryFacts | undefined): boolean {
  return facts?.commanderEligibility?.state === "known" && facts.commanderEligibility.value;
}

/** Optimistic fact for a draft entry whose printing/finish just changed, so its row keeps its type and art
 * until the saved revision's own facts arrive. An entry with no current fact gets none, so an unknown key
 * still stays Unknown. */
export function indexDeckPrintingFact(
  deckId: string,
  entry: DeckEntry,
  currentEntry: DeckEntry,
  option: DeckPrintingOption,
  index: DeckFactsIndex | undefined,
): DeckFactsIndex | undefined {
  const current = deckFactsByEntry(deckId, [currentEntry], index).get(currentEntry.entryId);
  if (!current) return index;
  const image =
    option.images?.find((item) => item.normalUri.state === "known") ??
    option.images?.find((item) => item.smallUri?.state === "known");
  return indexDeckFacts(
    deckId,
    [entry],
    [
      {
        ...current,
        entryId: entry.entryId,
        set: { state: "known", value: option.setCode },
        art: image
          ? {
              state: "known",
              printingId: option.printingId,
              faceIndex: image.faceIndex,
              setCode: option.setCode,
              collectorNumber: option.collectorNumber,
              rarity: current.rarity,
              previewKind: "assigned",
              smallImage: image.smallUri?.state === "known",
            }
          : { state: "unknown", reason: "not-in-source" },
      },
    ],
    index,
  );
}
