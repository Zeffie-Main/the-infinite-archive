export interface KitRefDeck {
  source?: string;
  name?: string;
  commanders?: string[];
  cards?: unknown;
}

export interface KitRefs {
  decks?: KitRefDeck[];
  fetched_at?: string | null;
}

export const CACHED_PRECON_SOURCES: readonly string[];

export function matchRefDecks(
  decks: KitRefDeck[],
  wantedNames: string[],
  options?: { exactSet?: boolean },
): KitRefDeck[];

/** The reference decks in `dataDir`, or null when absent; malformed data throws. */
export function loadRefs(dataDir?: string): Promise<KitRefs | null>;
