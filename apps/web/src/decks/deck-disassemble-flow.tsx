import { useEffect, useRef, useState } from "react";
import {
  DeleteRegisteredCardsSheet,
  DisassembleOptionsSheet,
  MoveCardsToBinderSheet,
  NewDeckFromRegisteredCardsSheet,
  probeDeckDeletion,
  type RegistrationDeck,
} from "./registration-sheets.js";

type Step = "options" | "move" | "new-deck" | "delete-cards";

/**
 * A registered deck's right-click Disassemble entry. It reuses the same sheets
 * and data calls as the deck screen's registration flow; the deck stays and
 * becomes unregistered once its copies are placed. #350 owns the final entry.
 */
export function DeckDisassembleFlow({
  deck,
  writeToken,
  onDone,
  onClose,
  onError,
}: {
  deck: RegistrationDeck;
  writeToken: string;
  onDone: () => void;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [flow, setFlow] = useState<{ step: Step; copies: number; model: "copies" } | null>(null);
  const callbacks = useRef({ onClose, onError });
  callbacks.current = { onClose, onError };

  useEffect(() => {
    let cancelled = false;
    void probeDeckDeletion({ deckId: deck.deckId, title: deck.title }).then((probe) => {
      if (cancelled) return;
      if ("error" in probe) {
        callbacks.current.onError(probe.error);
        callbacks.current.onClose();
        return;
      }
      if (probe.step !== "disassemble-first") {
        callbacks.current.onError("This deck is not registered in your collection.");
        callbacks.current.onClose();
        return;
      }
      setFlow({ step: "options", copies: probe.copies, model: probe.model });
    });
    return () => {
      cancelled = true;
    };
  }, [deck.deckId, deck.title]);

  if (!flow) return null;
  const { step, copies, model } = flow;
  if (step === "options")
    return (
      <DisassembleOptionsSheet
        copies={copies}
        model={model}
        deckTitle={deck.title}
        deleteCardsAvailable
        onMove={() => setFlow({ ...flow, step: "move" })}
        onNewDeck={() => setFlow({ ...flow, step: "new-deck" })}
        onDeleteCards={() => setFlow({ ...flow, step: "delete-cards" })}
        onClose={onClose}
      />
    );
  if (step === "move")
    return <MoveCardsToBinderSheet deck={deck} writeToken={writeToken} onDone={onDone} onClose={onClose} />;
  if (step === "delete-cards")
    return <DeleteRegisteredCardsSheet deck={deck} writeToken={writeToken} onDone={onDone} onClose={onClose} />;
  return <NewDeckFromRegisteredCardsSheet deck={deck} writeToken={writeToken} onDone={onDone} onClose={onClose} />;
}
