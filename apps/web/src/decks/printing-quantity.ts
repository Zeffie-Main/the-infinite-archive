import { type DeckEntry, type DeckPrintingOption, deckEntrySchema } from "@mtg-tool/shared";

/** Exact-finish totals span all boards. Add on the selected board; reduce it first,
 * then other matching rows in saved order. Never move or replace another finish. */
export function setPrintingQuantity(
  entries: readonly DeckEntry[],
  selectedEntryId: string,
  option: DeckPrintingOption,
  quantity: number,
  newEntryId: string,
): DeckEntry[] {
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 10_000)
    throw new Error("Quantity must be a whole number between 0 and 10,000.");
  if (option.finish === null || !option.eligible) throw new Error("This printing is unavailable.");
  const selected = entries.find((entry) => entry.entryId === selectedEntryId);
  if (!selected || selected.identity.state !== "known") throw new Error("This card is no longer in the active deck.");
  const oracleId = selected.identity.oracleId;
  const matches = entries.filter(
    (entry) =>
      entry.identity.state === "known" &&
      entry.identity.oracleId === oracleId &&
      entry.printing.state === "printing" &&
      entry.printing.printingId === option.printingId &&
      entry.printing.finish.state === "exact" &&
      entry.printing.finish.value === option.finish,
  );
  const current = matches.reduce((sum, entry) => sum + entry.quantity, 0);
  if (quantity === current) return [...entries];
  const onBoard = matches.find((entry) => entry.board === selected.board);
  if (quantity > current) {
    const added = quantity - current;
    // Pin this card's no-printing copies on the board first, so choosing a printing replaces them (count unchanged).
    let unpinned = added;
    const rest = entries.flatMap((entry) => {
      const unlocked =
        entry.board === selected.board &&
        entry.identity.state === "known" &&
        entry.identity.oracleId === oracleId &&
        entry.printing.state === "unlocked";
      const taken = unlocked ? Math.min(entry.quantity, unpinned) : 0;
      unpinned -= taken;
      return entry.quantity === taken ? [] : [{ ...entry, quantity: entry.quantity - taken }];
    });
    if (onBoard)
      return rest.map((entry) =>
        entry.entryId === onBoard.entryId ? { ...entry, quantity: entry.quantity + added } : entry,
      );
    return [
      ...rest,
      deckEntrySchema.parse({
        ...selected,
        entryId: newEntryId,
        quantity: added,
        printing: {
          state: "printing",
          printingId: option.printingId,
          finish: { state: "exact", value: option.finish },
        },
      }),
    ];
  }
  let remaining = current - quantity;
  const reductions = new Map<string, number>();
  for (const entry of [
    ...matches.filter((entry) => entry.board === selected.board),
    ...matches.filter((entry) => entry.board !== selected.board),
  ]) {
    const removed = Math.min(entry.quantity, remaining);
    reductions.set(entry.entryId, removed);
    remaining -= removed;
  }
  return entries.flatMap((entry) => {
    const next = entry.quantity - (reductions.get(entry.entryId) ?? 0);
    return next === 0 ? [] : [{ ...entry, quantity: next }];
  });
}

/** Another row of the same card on the same board that already has exactly this printing and finish. */
function exactPrintingRow(
  entries: readonly DeckEntry[],
  selected: DeckEntry,
  option: DeckPrintingOption,
): DeckEntry | undefined {
  const { identity } = selected;
  if (identity.state !== "known") return undefined;
  return entries.find(
    (entry) =>
      entry.entryId !== selected.entryId &&
      entry.board === selected.board &&
      entry.identity.state === "known" &&
      entry.identity.oracleId === identity.oracleId &&
      entry.printing.state === "printing" &&
      entry.printing.printingId === option.printingId &&
      entry.printing.finish.state === "exact" &&
      entry.printing.finish.value === option.finish,
  );
}

/** Moves one copy of a row to another printing on its own board. `entryId` is the row to show next:
 * the same one while it has copies left, else the row that took its last copy. */
export function moveOnePrintingCopy(
  entries: readonly DeckEntry[],
  entryId: string,
  option: DeckPrintingOption,
  newEntryId: string,
): { entries: DeckEntry[]; entryId: string } {
  if (option.finish === null || !option.eligible) throw new Error("This printing is unavailable.");
  const selected = entries.find((entry) => entry.entryId === entryId);
  if (!selected || selected.identity.state !== "known") throw new Error("This card is no longer in the active deck.");
  const { printing } = selected;
  if (
    printing.state === "printing" &&
    printing.printingId === option.printingId &&
    printing.finish.state === "exact" &&
    printing.finish.value === option.finish
  )
    return { entries: [...entries], entryId };
  const match = exactPrintingRow(entries, selected, option);
  const last = selected.quantity === 1;
  const moved = deckEntrySchema.parse({
    ...selected,
    entryId: last ? entryId : newEntryId,
    quantity: 1,
    printing: { state: "printing", printingId: option.printingId, finish: { state: "exact", value: option.finish } },
  });
  return {
    entryId: last && match ? match.entryId : entryId,
    entries: entries.flatMap((entry) => {
      if (entry.entryId === match?.entryId) return [{ ...entry, quantity: entry.quantity + 1 }];
      if (entry.entryId !== entryId) return [entry];
      return [...(last ? [] : [{ ...entry, quantity: entry.quantity - 1 }]), ...(match ? [] : [moved])];
    }),
  };
}

export function pinEntryPrinting(
  entries: readonly DeckEntry[],
  entryId: string,
  option: DeckPrintingOption,
  _newEntryId: string,
): DeckEntry[] {
  const selected = entries.find((entry) => entry.entryId === entryId);
  if (!selected || selected.identity.state !== "known" || option.finish === null || !option.eligible)
    throw new Error("This printing is unavailable.");
  const match = exactPrintingRow(entries, selected, option);
  return entries.flatMap((entry) => {
    if (entry.entryId === entryId)
      return match
        ? []
        : [
            deckEntrySchema.parse({
              ...entry,
              printing: {
                state: "printing",
                printingId: option.printingId,
                finish: { state: "exact", value: option.finish },
              },
            }),
          ];
    return [{ ...entry, quantity: entry.quantity + (entry.entryId === match?.entryId ? selected.quantity : 0) }];
  });
}
