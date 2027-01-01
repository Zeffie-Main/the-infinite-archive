import type { DeckKitReadRequestQuestion, Finish } from "@mtg-tool/shared";
import type { DeckEditorActions } from "../decks/deck-screen-types.js";
import type { ChatIntent } from "./intent.js";

export type ChatCard = {
  oracleId: string;
  name: string;
  printingId?: string;
  finish?: Finish;
  /** The small line under the name, such as "8 mana · Creature · own 0". */
  detail: string;
  /** Already formatted, such as "$1.25". Absent when no price is known. */
  price?: string;
  quantity?: number;
};

export type ChatTableRow = {
  label: string;
  value: string;
  share?: number;
  card?: ChatCard;
  valueCard?: ChatCard;
};

export type ChatBlock =
  | { kind: "text"; text: string }
  /** `search` marks results of a name search, where typing more of the name helps. */
  | { kind: "cards"; cards: ChatCard[]; more: number | null; search?: true }
  | { kind: "table"; caption: string; rows: ChatTableRow[]; total?: { label: string; value: string } }
  | { kind: "choices"; choices: { label: string; intent: ChatIntent }[] }
  | {
      kind: "review";
      title: string;
      facts?: ChatTableRow[];
      rows: { delta: string; label: string; card?: ChatCard }[];
      notes: string[];
      confirm: string;
      cancel?: { label: string; text: string };
      run: () => Promise<ChatAnswer>;
    }
  | { kind: "undo"; run: () => Promise<ChatAnswer> }
  | { kind: "link"; label: string; hash: string };

/** Two cards whose prices were just compared, for "and the cheaper one?". Amounts are USD decimals. */
export type ComparedCard = { card: ChatCard; amount: string | null };

export type ChatAnswer = {
  blocks: ChatBlock[];
  compared?: [ComparedCard, ComparedCard];
  /** Cards the answer is about when it shows no cards block. */
  about?: ChatCard[];
  /** The sentence was read but matched nothing, and nothing was changed: the local AI may read it better. */
  foundNothing?: true;
  /** Build questions awaiting a typed reply. Cleared by any newer answer or clear chat. */
  buildQuestions?: DeckKitReadRequestQuestion[];
  /** The new deck waits for its name; cleared by any newer answer or Clear chat. */
  nameQuestion?: { request: string; suggested: string; names: string[] };
};

export type ChatPlace =
  | { kind: "deck"; deckId: string; unsaved: boolean }
  | { kind: "precon"; preconId: string }
  | { kind: "wishlist"; wishlistId: string }
  | { kind: "binder"; collectionId: string | null }
  | null;

export type ChatContext = {
  place: ChatPlace;
  /** The cards of the last answer, in the order shown. */
  cards: readonly ChatCard[];
  compared: [ComparedCard, ComparedCard] | null;
  signal: AbortSignal;
  writeToken: string;
  deckEditor: { deckId: string; actions: DeckEditorActions } | null;
};
