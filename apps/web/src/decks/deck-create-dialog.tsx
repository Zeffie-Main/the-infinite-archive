import type { CatalogReviewBinding } from "@mtg-tool/shared";
import { DECK_TITLE_MAX_LENGTH, deckDocumentResponseSchema } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { ApiError, parseWire, writeApiJson } from "../api/client.js";
import "../collection/collection-import-panel.css";
import { readDeckFormatPreference } from "../deck-format-preference.js";
import { SheetDialog } from "../shared/sheet.js";
import "./deck-import.css";

export const DECK_FORMATS = [
  { value: "commander-paper-multiplayer", label: "Commander" },
  { value: "modern-paper", label: "Modern" },
  { value: "no-format", label: "No format" },
] as const;

/** Names a new empty deck in the same square sheet as the deck import window. */
export function DeckCreateDialog({
  deckCount,
  directoryReview,
  writeToken,
  onClose,
  onCreated,
  onFailed,
}: {
  /** Saved decks on the Decks tab; the default name counts on from them. */
  deckCount: number;
  directoryReview: CatalogReviewBinding | undefined;
  writeToken: string;
  onClose: () => void;
  onCreated: (deckId: string) => void;
  onFailed: (message: string) => void;
}) {
  const [title, setTitle] = useState(`Deck ${deckCount + 1}`);
  const [format, setFormat] = useState<string>(readDeckFormatPreference);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const nameInput = useRef<HTMLInputElement>(null);
  useEffect(() => {
    const frame = window.requestAnimationFrame(() => nameInput.current?.focus());
    return () => window.cancelAnimationFrame(frame);
  }, []);
  const createDeck = async () => {
    if (!title.trim() || busy) return;
    setBusy(true);
    setError("");
    try {
      const result = parseWire(
        deckDocumentResponseSchema,
        await writeApiJson("/api/decks", {
          method: "POST",
          body: { title: title.trim(), format, ...(directoryReview ? { expectedCatalogReview: directoryReview } : {}) },
          writeToken,
        }),
      );
      onClose();
      onCreated(result.document.deckId);
    } catch (failure) {
      const message =
        failure instanceof ApiError && failure.code === "deck-format-upgrade-required"
          ? `This store needs an upgrade before creating a ${DECK_FORMATS.find((option) => option.value === format)?.label} deck.`
          : (failure as Error).message;
      setError(message);
      onFailed(message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <SheetDialog
      title="Create new deck"
      onClose={onClose}
      busy={busy}
      className="collection-import-sheet deck-import-sheet"
    >
      <form
        className="collection-import-form"
        onSubmit={(event) => {
          event.preventDefault();
          void createDeck();
        }}
      >
        <div className="collection-import-stage">
          <div className="deck-create-fields">
            <label className="collection-import-name">
              Deck name
              <input
                ref={nameInput}
                type="text"
                value={title}
                maxLength={DECK_TITLE_MAX_LENGTH}
                disabled={busy}
                onChange={(event) => {
                  setTitle(event.currentTarget.value);
                  setError("");
                }}
              />
            </label>
            <label className="collection-import-name">
              Format
              <select
                aria-label="Deck format"
                value={format}
                disabled={busy}
                onChange={(event) => setFormat(event.currentTarget.value)}
                onKeyDown={(event) => {
                  if (event.key === "Enter") {
                    event.preventDefault();
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
              >
                {DECK_FORMATS.map((option) => (
                  <option key={option.value} value={option.value}>
                    {option.label}
                  </option>
                ))}
              </select>
            </label>
          </div>
          {error && (
            <p className="deck-file-error" role="alert">
              {error}
            </p>
          )}
          <div className="collection-import-stage-actions">
            <span className="collection-import-stage-spacer" />
            <button
              type="button"
              className="secondary-button collection-import-compact-button"
              disabled={busy}
              onClick={onClose}
            >
              Cancel
            </button>
            <button type="submit" disabled={busy || !title.trim()}>
              {busy ? "Creating…" : "Create"}
            </button>
          </div>
        </div>
      </form>
    </SheetDialog>
  );
}
