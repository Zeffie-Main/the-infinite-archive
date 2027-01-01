import { type DeckBoard, type DeckEntry, deckEntrySchema, type Finish } from "@mtg-tool/shared";

/**
 * A catalog card selection carries the printing the service picked for the
 * Add-card action. A printed-name match without one keeps its exact printing;
 * otherwise the card adds by Oracle identity with the deck's unlocked (app
 * default) printing, so a printing lookup never blocks the add.
 */
export type ConstructionCard = {
  oracleId: string;
  canonicalName: string;
  quantity?: number;
  printingId?: string;
  defaultFinish?: Finish;
  addPrinting?: {
    printingId: string;
    finish: Finish;
    faceIndex: number;
    imageSize: "small" | "normal";
    smallImage: boolean;
  };
  preview?: { printingId: string };
};

export function buildConstructionEntry(match: ConstructionCard, board: DeckBoard, entryId: string): DeckEntry {
  const candidate = match.addPrinting ?? fallbackPrinting(match);
  return deckEntrySchema.parse({
    entryId,
    board,
    quantity: match.quantity ?? 1,
    name: match.canonicalName,
    identity: { state: "known", oracleId: match.oracleId },
    printing: candidate
      ? { state: "printing", printingId: candidate.printingId, finish: { state: "exact", value: candidate.finish } }
      : { state: "unlocked" },
  });
}

function samePrinting(left: DeckEntry["printing"], right: DeckEntry["printing"]): boolean {
  if (left.state !== right.state) return false;
  if (left.state === "unlocked") return true;
  if (right.state !== "printing") return false;
  return (
    left.printingId === right.printingId &&
    left.finish.state === right.finish.state &&
    (left.finish.state !== "exact" || (right.finish.state === "exact" && left.finish.value === right.finish.value))
  );
}

export function addOrRaiseEntry(
  entries: readonly DeckEntry[],
  entry: DeckEntry,
): { entries: DeckEntry[]; raised: DeckEntry | null } {
  if (entry.board === "commander" || entry.identity.state !== "known") {
    return { entries: [...entries, entry], raised: null };
  }
  const oracleId = entry.identity.oracleId;
  const candidates = entries.filter(
    (item) => item.board === entry.board && item.identity.state === "known" && item.identity.oracleId === oracleId,
  );
  if (!candidates.length) return { entries: [...entries, entry], raised: null };
  const target = candidates.find((item) => samePrinting(item.printing, entry.printing)) ?? candidates[0]!;
  const raised = { ...target, quantity: target.quantity + entry.quantity };
  return {
    entries: entries.map((item) => (item.entryId === target.entryId ? raised : item)),
    raised,
  };
}

function fallbackPrinting(match: ConstructionCard): { printingId: string; finish: Finish } | undefined {
  const printingId = match.preview?.printingId ?? match.printingId;
  return printingId && match.defaultFinish ? { printingId, finish: match.defaultFinish } : undefined;
}

/** The saved document still needs a single-copy Commander; several Commanders are allowed. */
export function commanderMoveRefusal(entry: Pick<DeckEntry, "board" | "quantity">): string | null {
  if (entry.board === "commander") return null;
  return entry.quantity === 1 ? null : "quantity must be 1";
}

export type CommanderReplacement =
  | { ok: true; entries: DeckEntry[]; replacedName: string }
  | { ok: false; error: string };

/**
 * Replace exactly one chosen Commander with the moving card. The other
 * Commanders stay untouched, and a stale or vanished choice is refused before
 * any entry is changed.
 */
export function replaceCommanderEntry(
  entries: DeckEntry[],
  entryId: string,
  commanderId: string,
): CommanderReplacement {
  const moving = entries.find((entry) => entry.entryId === entryId);
  if (!moving) return { ok: false, error: "This card is no longer in the active deck." };
  if (moving.board === "commander") return { ok: false, error: "This card is already the Commander." };
  const commander = entries.find((entry) => entry.entryId === commanderId);
  if (!commander || commander.board !== "commander")
    return { ok: false, error: "The Commander changed. Reopen the menu and choose again." };
  return {
    ok: true,
    replacedName: commander.name,
    entries: entries.map((entry) => {
      if (entry.entryId === entryId) return { ...entry, board: "commander" };
      if (entry.entryId === commanderId) return { ...entry, board: "mainboard" };
      return entry;
    }),
  };
}
