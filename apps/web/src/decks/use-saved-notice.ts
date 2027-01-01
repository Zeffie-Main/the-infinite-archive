import { useEffect, useRef, useState } from "react";
import { type DeckSaveState } from "./edit-buffer.js";

export function useSavedNotice(saveState: DeckSaveState, deckId: string): boolean {
  const [savedNotice, setSavedNotice] = useState(false);
  const previousSaveState = useRef<DeckSaveState>("idle");
  useEffect(() => {
    const previous = previousSaveState.current;
    previousSaveState.current = saveState;
    if (saveState !== "idle") {
      setSavedNotice(false);
      return;
    }
    if (previous !== "waiting" && previous !== "saving") return;
    setSavedNotice(true);
    const timer = window.setTimeout(() => setSavedNotice(false), 4000);
    return () => window.clearTimeout(timer);
  }, [saveState]);
  useEffect(() => {
    setSavedNotice(false);
    previousSaveState.current = "idle";
  }, [deckId]);
  return savedNotice;
}
