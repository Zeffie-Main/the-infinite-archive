import type { DecksScreenProps } from "./deck-screen-types.js";
import { useDeckEdits } from "./use-deck-edits.js";
import { useDeckPresentation } from "./use-deck-presentation.js";
import { useDeckSession } from "./use-deck-session.js";

export function useDeckWorkspace({ deckId = "", validationReloadSignal = 0, ...props }: DecksScreenProps) {
  const route = { ...props, deckId, validationReloadSignal };
  const session = useDeckSession(route);
  const edits = useDeckEdits(route, session);
  const presentation = useDeckPresentation(route, session, edits);
  return { ...route, ...session, ...edits, ...presentation };
}

export type DeckWorkspace = ReturnType<typeof useDeckWorkspace>;
