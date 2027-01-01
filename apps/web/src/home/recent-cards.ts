export const RECENT_CARDS_KEY = "mtg-tool.recent-cards.v1";
export const RECENT_CARDS_LIMIT = 12;

type RecentCardRecord = {
  oracleId: string;
  printingId: string;
  name: string;
};

export type RecentTokenRecord = {
  printingId: string;
  name: string;
  typeLine?: string;
};

export type RecentCard = RecentCardRecord | RecentTokenRecord;

type StorageLike = Pick<Storage, "getItem" | "setItem">;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function defaultStorage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function normalizeRecentCard(value: unknown): RecentCard | undefined {
  if (!value || typeof value !== "object") return undefined;
  const card = value as Record<string, unknown>;
  if (typeof card.printingId !== "string" || !UUID.test(card.printingId)) return undefined;
  if (typeof card.name !== "string" || card.name.trim().length === 0 || card.name.length > 500) return undefined;
  if ("oracleId" in card) {
    if (typeof card.oracleId !== "string" || !UUID.test(card.oracleId)) return undefined;
    return { oracleId: card.oracleId, printingId: card.printingId, name: card.name };
  }
  if (card.typeLine !== undefined && (typeof card.typeLine !== "string" || card.typeLine.length > 500))
    return undefined;
  return {
    printingId: card.printingId,
    name: card.name,
    ...(card.typeLine === undefined ? {} : { typeLine: card.typeLine }),
  };
}

/** The last distinct viewed printings, newest first; a missing, blocked or rubbish record reads as empty. */
export function loadRecentCards(storage: StorageLike | null = defaultStorage()): RecentCard[] {
  if (!storage) return [];
  try {
    const raw = storage.getItem(RECENT_CARDS_KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const seen = new Set<string>();
    const cards: RecentCard[] = [];
    for (const item of parsed) {
      const card = normalizeRecentCard(item);
      if (!card || seen.has(card.printingId)) continue;
      seen.add(card.printingId);
      cards.push(card);
      if (cards.length === RECENT_CARDS_LIMIT) break;
    }
    return cards;
  } catch {
    return [];
  }
}

/** Puts one shown printing at the front, once, and keeps the newest distinct twelve. */
export function recordRecentCard(card: RecentCard, storage: StorageLike | null = defaultStorage()): void {
  const normalized = normalizeRecentCard(card);
  if (!storage || !normalized) return;
  try {
    const current = loadRecentCards(storage);
    if (current[0] && JSON.stringify(current[0]) === JSON.stringify(normalized)) return;
    const next = [normalized, ...current.filter((item) => item.printingId !== normalized.printingId)].slice(
      0,
      RECENT_CARDS_LIMIT,
    );
    storage.setItem(RECENT_CARDS_KEY, JSON.stringify(next));
  } catch {
    /* Storage can be blocked or full; the view still works without history. */
  }
}
