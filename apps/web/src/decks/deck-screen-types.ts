import {
  type DeckDocument,
  type DeckEntry,
  type DeckPrintingOption,
  type DeckSummary,
  type DeckToken,
  type DeckTokenCard,
  type Finish,
} from "@mtg-tool/shared";
import { type DeckCardNavigation } from "./deck-navigation.js";
import { type DeckSaveState } from "./edit-buffer.js";

export type DeletableDeck = Pick<DeckSummary, "deckId" | "title" | "versionId">;
/** The token fields a printing choice needs: its identity by name and current printing id. */
export type TokenPrintingTarget = Pick<DeckTokenCard, "relatedScryfallId" | "name" | "typeLine">;
/** Resolves to "" when the revision or draft edit was accepted, or the message to show on failure. */
export type SaveTokenPrinting = (token: TokenPrintingTarget, replacement: DeckToken) => Promise<string>;
export type DeckEditorActions = {
  editFrom: {
    deckId: string;
    buildMode: boolean;
    entries: () => readonly DeckEntry[] | null;
    apply: (reviewed: readonly DeckEntry[], next: DeckEntry[], success: string) => Promise<string>;
  };
  saveState?: DeckSaveState;
  changeQuantity: (entryId: string, delta: number) => Promise<string>;
  remove: (entryId: string) => Promise<string>;
  /** Resolves with the row to show next, or without one when nothing changed. */
  moveCopy: (entryId: string, option: DeckPrintingOption) => Promise<{ message: string; entryId?: string }>;
  moveBoard: (entryId: string, board: DeckEntry["board"]) => Promise<string>;
  saveTokenPrinting: SaveTokenPrinting;
  retrySave: () => Promise<boolean>;
};

export type DeckEditStep = {
  kind: "entries" | "document";
  label: string;
  before: DeckDocument;
  after: DeckDocument;
};
export type DeckEditSteps = { undo: DeckEditStep[]; redo: DeckEditStep[] };
export const emptyEditSteps = (): DeckEditSteps => ({ undo: [], redo: [] });

export type DecksScreenProps = {
  /** First run: no card data yet, so deck writes would be refused. */
  catalogRequired?: boolean;
  onSaved?: () => void;
  writeToken: string;
  validationReloadSignal?: number;
  deckId?: string;
  /** The deck entry whose expanded card view is open above this screen, if any. */
  openCardEntryId?: string;
  onOpenDeck?: (deckId: string) => void;
  onBackToDecks?: () => void;
  onOpenCard?: (
    reference: { oracleId: string; printingId?: string; finish?: Finish },
    sequence: DeckCardNavigation[],
    index: number,
  ) => void;
  onDeckEntriesLoaded?: (deckId: string, sequence: DeckCardNavigation[]) => void;
  onEditorActionsReady?: (actions: DeckEditorActions | null) => void;
};

export type DeckScreenRoute = DecksScreenProps & { deckId: string };
