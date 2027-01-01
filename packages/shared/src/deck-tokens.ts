/** One exact token, emblem or game piece printing. */
export interface DeckTokenCard {
  /** Scryfall printing ID. */
  relatedScryfallId: string;
  /** A stored token's replaced derived token id, so its creator list stays on the replacement. */
  replaces?: string;
  name: string;
  typeLine?: string;
  /** The related part's own sourced image (printing and face), only when it is in the catalog; otherwise there is no image. */
  image?: { printingId: string; faceIndex: number };
}

/** A token or extra the deck's cards create, per Scryfall's stored `token` relations. */
export interface DeckTokenRelation extends DeckTokenCard {
  /** The requested Oracle cards that create it. */
  creators: Array<{ oracleId: string; name: string }>;
}

export interface DeckTokensResponse {
  tokens: DeckTokenRelation[];
}
