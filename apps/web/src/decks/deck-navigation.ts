import { type DeckDocument, type DeckEntry, type DeckTokenCard, type Finish } from "@mtg-tool/shared";
import { type DeckEntryFacts } from "./deck-facts.js";

export type DeckCardNavigation = {
  entryId: string;
  name: string;
  oracleId: string;
  quantity: number;
  printingLocked: boolean;
  editable: boolean;
  board: DeckEntry["board"];
  printingId?: string;
  finish?: Finish;
  /** A token reference stays on its own sequence across the deck reload the overlay route triggers. */
  token?: true;
  /** A token's relation type line narrows its name-based printing list. */
  typeLine?: string;
  /** The derived token id a stored token choice replaced, kept in its printing row. */
  replaces?: string;
  /** The deck is editable, so the token's expanded view offers a printing choice. */
  tokenEditable?: boolean;
};
export function deckEntryNavigationEntries(entries: readonly DeckEntry[], editable = true): DeckCardNavigation[] {
  return entries.flatMap((entry) => {
    const reference = deckEntryReference(entry);
    return reference
      ? [
          {
            entryId: entry.entryId,
            name: entry.name,
            quantity: entry.quantity,
            board: entry.board,
            printingLocked: entry.printing.state === "printing",
            editable,
            ...reference,
          },
        ]
      : [];
  });
}

export function deckCardNavigationEntries(document: DeckDocument): DeckCardNavigation[] {
  const boards = ["commander", "mainboard", "sideboard", "companion", "maybeboard"] as const;
  return boards.flatMap((board) =>
    deckEntryNavigationEntries(
      document.version.entries
        .filter((entry) => entry.board === board || (board === "maybeboard" && entry.board === "considering"))
        .sort(
          (left, right) =>
            left.name.localeCompare(right.name, "en-US", { sensitivity: "base" }) ||
            left.entryId.localeCompare(right.entryId),
        ),
    ),
  );
}

/** Freshly loaded deck rows in the card view's shown order, adding only rows split off the same oracle (#2080). */
export function keepShownOrder(
  current: readonly DeckCardNavigation[],
  loaded: readonly DeckCardNavigation[],
): DeckCardNavigation[] {
  if (!current.length) return [...loaded];
  const loadedById = new Map(loaded.map((item) => [item.entryId, item]));
  const currentIds = new Set(current.map((item) => item.entryId));
  const currentOracleIds = new Set(current.map((item) => item.oracleId));
  const slots = current.map((item) => ({
    current: item,
    fresh: loadedById.get(item.entryId),
    additions: [] as DeckCardNavigation[],
  }));
  const keptOracleAnchor = new Map<string, number>();
  const currentOracleAnchor = new Map<string, number>();
  slots.forEach((slot, index) => {
    currentOracleAnchor.set(slot.current.oracleId, index);
    if (slot.fresh) keptOracleAnchor.set(slot.current.oracleId, index);
  });
  for (const item of loaded) {
    if (currentIds.has(item.entryId) || !currentOracleIds.has(item.oracleId)) continue;
    const anchor = keptOracleAnchor.get(item.oracleId) ?? currentOracleAnchor.get(item.oracleId);
    if (anchor !== undefined) slots[anchor]!.additions.push(item);
  }
  return slots.flatMap((slot) => [...(slot.fresh ? [slot.fresh] : []), ...slot.additions]);
}

/** The deck reload keeps the shown order only while this deck's card view is open. */
export function keepShownOrderForDeck(
  current: { owner: { kind: string; id: string }; items: readonly DeckCardNavigation[] } | null,
  loadedDeckId: string,
  loaded: readonly DeckCardNavigation[],
  cardViewOpen: boolean,
): DeckCardNavigation[] {
  if (!cardViewOpen || !current || current.owner.kind !== "deck" || current.owner.id !== loadedDeckId)
    return [...loaded];
  return keepShownOrder(current.items, loaded);
}

/** Image-bearing tokens as read-only card references, so the expanded card view's next/previous walks them. */
export function deckTokenNavigationEntries(tokens: readonly DeckTokenCard[], editable = false): DeckCardNavigation[] {
  return tokens.flatMap((token) =>
    token.image
      ? [
          {
            entryId: token.relatedScryfallId,
            name: token.name,
            oracleId: token.relatedScryfallId,
            quantity: 1,
            printingLocked: true,
            editable: false,
            board: "mainboard" as const,
            printingId: token.image.printingId,
            token: true as const,
            tokenEditable: editable,
            ...(token.typeLine ? { typeLine: token.typeLine } : {}),
            ...(token.replaces ? { replaces: token.replaces } : {}),
          },
        ]
      : [],
  );
}

export function deckEntryReference(
  entry: DeckEntry,
): { oracleId: string; printingId?: string; finish?: Finish } | null {
  if (entry.identity.state !== "known") return null;
  return {
    oracleId: entry.identity.oracleId,
    ...(entry.printing.state === "printing" ? { printingId: entry.printing.printingId } : {}),
    ...(entry.printing.state === "printing" && entry.printing.finish.state === "exact"
      ? { finish: entry.printing.finish.value }
      : {}),
  };
}

// The exact printing the hover preview will show: the entry's own printing, or
// the source's illustrative artwork when the entry is unresolved.
export function deckPreviewTarget(
  entry: DeckEntry,
  facts?: DeckEntryFacts,
): { printingId: string; finish?: Finish } | null {
  const reference = deckEntryReference(entry);
  const illustrativeArt = facts?.art.state === "known" ? facts.art : undefined;
  const printingId = reference?.printingId ?? illustrativeArt?.printingId;
  return printingId ? { printingId, finish: reference?.finish } : null;
}
