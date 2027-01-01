import { randomUUID } from "node:crypto";
import {
  type DeckDocument,
  deckDocumentSchema,
  type DeckEntry,
  deckEntryIdSchema,
  deckIdSchema,
  deckVersionIdSchema,
  type Finish,
  finishSchema,
  oracleIdSchema,
  printingIdSchema,
} from "@mtg-tool/shared";
import { catalogLookupTables } from "./catalog-active-lookup.js";
import { catalogForUserWrite } from "./catalog-user-write-context.js";
import type { DatabaseConnection } from "./database.js";
import { appendDeckVersion, artworkFaceReader, getActiveDeck } from "./deck-store.js";
import { RegisteredDeckError } from "./registered-deck-error.js";
import { type DeckOwnedCopy, readDeckOwnedCopies } from "./registered-deck-read.js";

export interface ChildDeckIdentity {
  deckId: DeckDocument["deckId"];
  versionId: DeckDocument["version"]["versionId"];
  at: string;
}

const boardRank: Record<DeckEntry["board"], number> = {
  commander: 0,
  mainboard: 1,
  sideboard: 2,
  companion: 3,
  considering: 4,
  maybeboard: 5,
};

function isExactEntry(entry: DeckEntry, owned: Pick<DeckOwnedCopy, "printingId" | "finish">): boolean {
  return (
    entry.printing.state === "printing" &&
    entry.printing.printingId === owned.printingId &&
    entry.printing.finish.state === "exact" &&
    entry.printing.finish.value === owned.finish
  );
}

/** A physical copy a registered deck holds, reduced to what its list can show. */
export interface SwitchCopy {
  oracleId: string;
  printingId: string;
  finish: Finish;
  quantity: number;
}

/**
 * The list a deck shows for the copies it holds: exact matches stay, then the
 * same printing, then any entry of the card takes the copy's printing and finish
 * on its own board. Totals never change and surplus copies are ignored. With
 * nothing to change, every entry is returned as the same object.
 */
export function entriesShowingCopies(entries: readonly DeckEntry[], copies: readonly SwitchCopy[]): DeckEntry[] {
  const takers = entries
    .filter((entry) => entry.identity.state === "known" && boardRank[entry.board] < boardRank.considering)
    .sort((a, b) => boardRank[a.board] - boardRank[b.board] || a.entryId.localeCompare(b.entryId));
  const wanted = [...copies]
    .sort((a, b) =>
      `${a.oracleId}|${a.printingId}|${a.finish}`.localeCompare(`${b.oracleId}|${b.printingId}|${b.finish}`),
    )
    .map((copy) => ({ ...copy }));
  const open = new Map(takers.map((entry) => [entry, entry.quantity]));
  const moves = new Map<DeckEntry, Array<Omit<SwitchCopy, "oracleId">>>();
  const passes: Array<(entry: DeckEntry, copy: SwitchCopy) => boolean> = [
    isExactEntry,
    (entry, copy) => entry.printing.state === "printing" && entry.printing.printingId === copy.printingId,
    () => true,
  ];
  for (const [pass, accepts] of passes.entries()) {
    for (const copy of wanted) {
      for (const entry of takers) {
        if (entry.identity.state !== "known" || entry.identity.oracleId !== copy.oracleId) continue;
        // The store refuses a changed Commander, so an older one with several copies is never split.
        if (pass > 0 && entry.board === "commander" && entry.quantity !== 1) continue;
        const take = accepts(entry, copy) ? Math.min(copy.quantity, open.get(entry)!) : 0;
        if (take === 0) continue;
        copy.quantity -= take;
        open.set(entry, open.get(entry)! - take);
        if (pass === 0) continue;
        const parts = moves.get(entry) ?? [];
        const part = parts.find((item) => item.printingId === copy.printingId && item.finish === copy.finish);
        if (part) part.quantity += take;
        else parts.push({ printingId: copy.printingId, finish: copy.finish, quantity: take });
        moves.set(entry, parts);
      }
    }
  }

  const kept = (entry: DeckEntry) =>
    entry.quantity - (moves.get(entry)?.reduce((total, part) => total + part.quantity, 0) ?? 0);
  // Commander entries never merge: two single Commanders of one card must stay single.
  const mergeKey = (entry: DeckEntry) =>
    entry.board !== "commander" &&
    entry.identity.state === "known" &&
    entry.printing.state === "printing" &&
    entry.printing.finish.state === "exact"
      ? JSON.stringify([entry.board, entry.identity.oracleId, entry.printing.printingId, entry.printing.finish.value])
      : null;
  const result: DeckEntry[] = [];
  const mergeAt = new Map<string, number>();
  const add = (entry: DeckEntry) => {
    const key = mergeKey(entry);
    if (key !== null && !mergeAt.has(key)) mergeAt.set(key, result.length);
    result.push(entry);
  };
  for (const entry of entries) {
    const quantity = kept(entry);
    if (quantity > 0) add(quantity === entry.quantity ? entry : { ...entry, quantity });
  }
  for (const entry of takers) {
    let spareId = kept(entry) === 0 ? entry.entryId : null;
    for (const part of moves.get(entry) ?? []) {
      const moved: DeckEntry = {
        ...entry,
        quantity: part.quantity,
        printing: {
          state: "printing",
          printingId: printingIdSchema.parse(part.printingId),
          finish: { state: "exact", value: part.finish },
        },
      };
      const at = mergeAt.get(mergeKey(moved) ?? "");
      if (at === undefined) {
        add({ ...moved, entryId: spareId ?? deckEntryIdSchema.parse(randomUUID()) });
        spareId = null;
      } else result[at] = { ...result[at]!, quantity: result[at]!.quantity + part.quantity };
    }
  }
  return result;
}

/**
 * The owned copies a list may show: a known printing and finish the catalog has.
 * Anything else is skipped, never guessed. The card comes from the catalog
 * printing because a lot's own Oracle id can be empty.
 */
export function switchableCopies(
  catalog: DatabaseConnection,
  copies: ReadonlyArray<{ printingId: string | null; finish: string | null; quantity: number }>,
): SwitchCopy[] {
  if (copies.length === 0) return [];
  // One lookup per copy: a join walks every row of the combined card views (about 10 s on real card data).
  const finder = (table: string, sql: (name: string) => string) => {
    const statements = catalogLookupTables(catalog, table).map((name) => catalog.sqlite.prepare<unknown[]>(sql(name)));
    return (...params: string[]) => {
      for (const statement of statements) {
        const row = statement.get(...params);
        if (row) return row;
      }
      return undefined;
    };
  };
  const printing = finder("printings", (name) => `SELECT oracle_id AS oracleId FROM ${name} WHERE printing_id = ?`);
  const finish = finder("printing_finishes", (name) => `SELECT 1 FROM ${name} WHERE printing_id = ? AND finish = ?`);
  return copies.flatMap(({ printingId, finish: held, quantity }) => {
    if (printingId === null || held === null || !finish(printingId, held)) return [];
    const row = printing(printingId) as { oracleId: string | null } | undefined;
    return row?.oracleId ? [{ oracleId: row.oracleId, printingId, finish: finishSchema.parse(held), quantity }] : [];
  });
}

/**
 * Appends a deck version that shows the deck's own copies and makes it the built
 * version. Writes nothing when the list already does. The tile keeps showing the
 * same card: registering never adds or moves a cover by itself.
 */
export function switchDeckToOwnedCopies(connection: DatabaseConnection, deckId: string, at: string): void {
  const active = getActiveDeck(connection, deckIdSchema.parse(deckId));
  if (!active) throw new RegisteredDeckError("Deck document is absent.", "deck-not-found");
  const catalog = catalogForUserWrite(connection);
  const before = active.version.entries;
  const entries = entriesShowingCopies(before, switchableCopies(catalog, readDeckOwnedCopies(connection, deckId)));
  if (entries.length === before.length && entries.every((entry, index) => entry === before[index])) return;

  const cover = connection.sqlite
    .prepare("SELECT artwork_printing_id AS printingId FROM deck_presentations WHERE deck_id = ?")
    .get(deckId) as { printingId: string | null } | undefined;
  const versionId = deckVersionIdSchema.parse(randomUUID());
  appendDeckVersion(
    connection,
    {
      ...active,
      version: {
        ...active.version,
        versionId,
        revision: active.version.revision + 1,
        previousVersionId: active.version.versionId,
        createdAt: at,
        entries,
      },
    },
    active.version.versionId,
  );
  connection.sqlite
    .prepare("UPDATE registered_decks SET built_version_id = ? WHERE deck_id = ?")
    .run(versionId, deckId);

  if (!cover) {
    connection.sqlite.prepare("DELETE FROM deck_presentations WHERE deck_id = ?").run(deckId);
    return;
  }
  const shows = (entry: DeckEntry, printingId: string | null) =>
    entry.printing.state === "printing" && entry.printing.printingId === printingId;
  if (entries.some((entry) => shows(entry, cover.printingId))) return;
  const old = before.find((entry) => shows(entry, cover.printingId));
  if (old?.identity.state !== "known") return;
  const { oracleId } = old.identity;
  const replacement =
    entries.find((entry) => entry.entryId === old.entryId) ??
    entries.find(
      (entry) => entry.board === old.board && entry.identity.state === "known" && entry.identity.oracleId === oracleId,
    );
  if (replacement?.printing.state !== "printing") return;
  const { printingId } = replacement.printing;
  const faceIndex = artworkFaceReader(connection)(printingId);
  if (faceIndex === undefined) return;
  connection.sqlite
    .prepare("UPDATE deck_presentations SET artwork_printing_id = ?, artwork_face_index = ? WHERE deck_id = ?")
    .run(printingId, faceIndex, deckId);
}

function boardCandidates(
  entries: readonly DeckEntry[],
  owned: DeckOwnedCopy,
  reservedExactEntries: ReadonlySet<string>,
): DeckEntry[] {
  const candidates = entries.filter(
    (entry) =>
      entry.identity.state === "known" &&
      entry.identity.oracleId === owned.oracleId &&
      // An exact entry keeps its quantity for the copies that match it; an
      // unlocked group must not consume that capacity first.
      (!reservedExactEntries.has(entry.entryId) || isExactEntry(entry, owned)),
  );
  const byBoard = (left: DeckEntry, right: DeckEntry) =>
    boardRank[left.board] - boardRank[right.board] || left.entryId.localeCompare(right.entryId);
  // The exact printing/finish entry wins before an unlocked or differently
  // printed entry, but both keep the source board's quantity for this copy.
  return [
    ...candidates.filter((entry) => isExactEntry(entry, owned)).sort(byBoard),
    ...candidates.filter((entry) => !isExactEntry(entry, owned)).sort(byBoard),
  ];
}

/**
 * Splits one owned copy group across the source entries for its Oracle by each
 * entry's remaining quantity. Same-Oracle mainboard and sideboard entries with
 * no exact printing therefore keep their quantities instead of all landing on
 * the first board. Anything beyond the source requirement stays on the matching exact board, or the first source Oracle board, so the child
 * still covers every owned copy.
 */
function allocateBoards(
  entries: readonly DeckEntry[],
  owned: DeckOwnedCopy,
  quantity: number,
  remaining: Map<string, number>,
  reservedExactEntries: ReadonlySet<string>,
): Array<Pick<DeckEntry, "board" | "quantity">> {
  const candidates = boardCandidates(entries, owned, reservedExactEntries);
  const source = entries
    .filter((entry) => entry.identity.state === "known" && entry.identity.oracleId === owned.oracleId)
    .sort(
      (a, b) =>
        Number(isExactEntry(b, owned)) - Number(isExactEntry(a, owned)) ||
        boardRank[a.board] - boardRank[b.board] ||
        a.entryId.localeCompare(b.entryId),
    );
  const fallback = source.find((entry) => entry.board !== "commander")?.board ?? "mainboard";
  if (candidates.length === 0) return [{ board: fallback, quantity }];
  const allocations: Array<Pick<DeckEntry, "board" | "quantity">> = [];
  let left = quantity;
  for (const entry of candidates) {
    if (left === 0) break;
    const capacity = remaining.get(entry.entryId) ?? entry.quantity;
    if (capacity <= 0) continue;
    const take = Math.min(left, capacity);
    remaining.set(entry.entryId, capacity - take);
    allocations.push({ board: entry.board, quantity: take });
    left -= take;
  }
  if (left > 0) allocations.push({ board: fallback, quantity: left });
  return allocations;
}

/**
 * Builds the new deck document for "Build a new deck": every owned copy becomes
 * one exact demand entry, so the move that follows can fit the whole collection.
 * A copy with unknown identity/printing/finish has no valid requirement and is
 * refused instead of being invented. Preferences and format stay as the source
 * deck's; historical version/entry identities are fresh.
 */
export function materializeRegisteredDeckChildDocument(
  connection: DatabaseConnection,
  sourceDeckId: DeckDocument["deckId"],
  title: string,
  identity: ChildDeckIdentity,
): DeckDocument {
  const source = getActiveDeck(connection, sourceDeckId);
  if (!source) throw new RegisteredDeckError("Deck document is absent.", "deck-not-found");
  const owned = readDeckOwnedCopies(connection, sourceDeckId);
  const nameFor = catalogForUserWrite(connection).sqlite.prepare(`
    SELECT COALESCE(oracle.name, printing.name) AS name FROM printings printing
    LEFT JOIN oracle_cards oracle ON oracle.oracle_id = printing.oracle_id
    WHERE printing.printing_id = ? AND printing.oracle_id = ?
  `);
  const groups = new Map<string, Omit<DeckEntry, "entryId">>();
  const remaining = new Map<string, number>();
  const reservedExactEntries = new Set<string>();
  for (const entry of source.version.entries) {
    if (entry.identity.state !== "known" || entry.printing.state !== "printing") continue;
    if (entry.printing.finish.state !== "exact") continue;
    const { oracleId } = entry.identity;
    const { printingId } = entry.printing;
    const { value: finish } = entry.printing.finish;
    if (owned.some((copy) => copy.oracleId === oracleId && copy.printingId === printingId && copy.finish === finish)) {
      reservedExactEntries.add(entry.entryId);
    }
  }
  // Allocate by card attributes so lot UUID order cannot change the child boards.
  const ordered = [...owned].sort((a, b) =>
    `${a.oracleId}|${a.printingId}|${a.finish}`.localeCompare(`${b.oracleId}|${b.printingId}|${b.finish}`),
  );
  for (const copy of ordered) {
    if (copy.oracleId === null || copy.printingId === null || copy.finish === null) {
      throw new RegisteredDeckError(
        `Owned copy ${copy.lotId} has no exact identity, printing and finish; it cannot build a new deck.`,
        "invalid-copy",
      );
    }
    const name = (nameFor.get(copy.printingId, copy.oracleId) as { name: string | null } | undefined)?.name;
    if (!name) throw new RegisteredDeckError(`Owned copy ${copy.lotId} has no card name.`, "invalid-copy");
    for (const allocation of allocateBoards(
      source.version.entries,
      copy,
      copy.quantity,
      remaining,
      reservedExactEntries,
    )) {
      const key = JSON.stringify([allocation.board, copy.oracleId, copy.printingId, copy.finish]);
      const existing = groups.get(key);
      if (existing) {
        existing.quantity += allocation.quantity;
        continue;
      }
      groups.set(key, {
        ...allocation,
        name,
        identity: { state: "known", oracleId: oracleIdSchema.parse(copy.oracleId) },
        printing: {
          state: "printing",
          printingId: printingIdSchema.parse(copy.printingId),
          finish: { state: "exact", value: finishSchema.parse(copy.finish) },
        },
      });
    }
  }
  return deckDocumentSchema.parse({
    schemaVersion: 1,
    deckId: identity.deckId,
    createdAt: identity.at,
    version: {
      ...source.version,
      versionId: identity.versionId,
      revision: 1,
      previousVersionId: null,
      title: title.trim(),
      createdAt: identity.at,
      entries: [...groups.values()].map((entry) => ({ ...entry, entryId: randomUUID() })),
    },
  });
}
