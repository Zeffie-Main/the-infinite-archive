export interface CommanderCardsStore {
  source: string;
  byName: ReadonlyMap<string, readonly string[]>;
  manaLimits: ReadonlyMap<string, number>;
}

export interface KitWrittenDeck {
  source: 'written';
  name: string;
  commanders: string[];
  cards: { name: string; quantity: number }[];
}

export const COMMANDER_CARDS_FILE: URL;

/** The shipped written card lists; a missing file is empty, anything else malformed throws. */
export function loadCommanderCards(file?: string | URL): CommanderCardsStore;

export function writtenDecks(
  store: CommanderCardsStore | null | undefined,
  commanders: (string | { name?: string })[],
): KitWrittenDeck[];

export function referenceDecksFor<T extends { source?: string; provenance?: string[] }>(
  realDecks: T[],
  store: CommanderCardsStore | null | undefined,
  commanders: (string | { name?: string })[],
): { decks: (T | KitWrittenDeck)[]; written: KitWrittenDeck[] };

export function manaLimitFor(
  store: CommanderCardsStore | null | undefined,
  commanders: (string | { name?: string })[],
): number | null;
