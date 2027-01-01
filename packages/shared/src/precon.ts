import type { z } from "zod";
import type { colorSchema } from "./cards.js";
import type { DeckTokenCard, DeckTokenRelation } from "./deck-tokens.js";
import type { DeckArtworkRef } from "./decks.js";
import type { DeckEntry } from "./decks.js";
import type { DeckEntryCatalogFactsResponse } from "./wire.js";

interface PreconPrintedEntry {
  name: string;
  setCode: string;
  number: string;
  count: number;
  scryfallId: string | null;
  /** Source finish flag; absent when unspecified. */
  foil?: boolean;
  /** Finish established by the catalog when the source does not specify one. */
  finish?: "nonfoil" | "foil" | "etched";
}

export type PreconEntry = PreconPrintedEntry &
  ({ identity: "known"; printingId: string; oracleId: string | null } | { identity: "unknown" });

/** Only the fields the Explore grid renders; detail carries the summary-only facts. */
export interface PreconListItem {
  id: string;
  name: string;
  setCode: string;
  setName: string | null;
  releaseDate: string;
  commanderName: string | null;
  commanderImage: DeckArtworkRef | null;
  /** Front-face Oracle type line; null leaves the default art crop. */
  commanderTypeLine: string | null;
  colorIdentity: z.infer<typeof colorSchema>[] | null;
}

export interface PreconToken extends DeckTokenCard {
  /** The exact printing is in the active catalog; a resolved printing may still have no sourced image. */
  printingResolved: boolean;
}

export interface PreconDetail extends PreconListItem {
  type: "Commander Deck";
  cardCount: number;
  /** USD, only when every card has a known price (D127: a firm value or nothing). */
  marketPriceUsd?: number;
  commanders: PreconEntry[];
  mainBoard: PreconEntry[];
  /** Exact printings from the pinned MTGJSON deck's token list. */
  tokens: PreconToken[];
}

/** A copied precon is a new independent deck; `copied`/`unresolved` count cards, not rows. */
export interface PreconCopyResponse {
  deckId: string;
  copied: number;
  unresolved: number;
}

export interface PreconFactsResponse {
  entries: DeckEntry[];
  facts: DeckEntryCatalogFactsResponse["facts"];
  tokens: DeckTokenRelation[];
}
