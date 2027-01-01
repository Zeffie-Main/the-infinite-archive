import {
  DECK_TITLE_MAX_LENGTH,
  type DeckDocument,
  namedCollectionOverviewSchema,
  registeredDeckDisassembleResponseSchema,
  registeredDeckStateSchema,
} from "@mtg-tool/shared";
import { useEffect, useMemo, useState } from "react";

import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { BinderDialog } from "../collection/binder-dialog.js";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import { BinderPicker } from "../shared/binder-picker.js";
import { SheetActions, SheetDialog, SheetIcons, SheetOption } from "../shared/sheet.js";

export type RegistrationDeck = {
  deckId: DeckDocument["deckId"];
  versionId: DeckDocument["version"]["versionId"];
  title: string;
};
type Binder = { id: string; displayName: string; accentColor: string | null };

function message(error: unknown) {
  return error instanceof Error ? error.message : "Something went wrong. Try again.";
}

export type DeckDeleteProbe =
  | { step: "confirm"; model: "copies" }
  | { step: "disassemble-first"; copies: number; model: "copies" }
  | { error: string };

/** Check registration before deletion. */
export async function probeDeckDeletion(deck: {
  deckId: DeckDocument["deckId"];
  title: string;
}): Promise<DeckDeleteProbe> {
  try {
    const state = parseWire(
      registeredDeckStateSchema,
      await readApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/registered`),
    );
    if (state.state === "available") {
      return state.registration
        ? { step: "disassemble-first", copies: state.registration.copyCount, model: "copies" }
        : { step: "confirm", model: "copies" };
    }
    // Without the facet no deck can be registered here, so plain Delete is safe.
    return { step: "confirm", model: "copies" };
  } catch (error) {
    return {
      error: `Could not check whether “${deck.title}” is registered in a collection: ${message(error)}`,
    };
  }
}

function LoadError({ error, retry }: { error: string; retry: () => void }) {
  return (
    <p className="sheet-error" role="alert">
      {error}{" "}
      <button type="button" className="sheet-text-button" onClick={retry}>
        Retry
      </button>
    </p>
  );
}

/** What a registered deck offers. */
export function EditRegistrationSheet({
  onUpdate,
  onDisassemble,
  onClose,
}: {
  onUpdate: () => void;
  onDisassemble: () => void;
  onClose: () => void;
}) {
  return (
    <SheetDialog title="Collection deck" onClose={onClose}>
      <SheetOption
        icon={SheetIcons.build}
        title="Update"
        description="Build the deck with cards from the collection"
        onClick={onUpdate}
      />
      <SheetOption
        icon={SheetIcons.remove}
        title="Disassemble"
        description="Move all the cards from the deck to a binder or remove them"
        onClick={onDisassemble}
      />
    </SheetDialog>
  );
}

/**
 * The three disassemble choices. Collections > Decks (#348) opens this directly,
 * with no refusal sheet; the Decks tab reaches it after its Delete popup.
 */
export function DisassembleOptionsSheet({
  copies,
  model,
  deckTitle,
  deleteCardsAvailable,
  onMove,
  onNewDeck,
  onDeleteCards,
  onClose,
}: {
  copies?: number;
  model: "copies";
  deckTitle?: string;
  deleteCardsAvailable: boolean;
  onMove: () => void;
  onNewDeck: () => void;
  onDeleteCards: () => void;
  onClose: () => void;
}) {
  return (
    <SheetDialog
      title="Disassemble deck"
      subtitle={
        deckTitle === undefined
          ? copies === undefined
            ? undefined
            : `(${copies} cards)`
          : copies === undefined
            ? deckTitle
            : `${deckTitle} (${copies} cards)`
      }
      onClose={onClose}
    >
      <SheetOption
        icon={SheetIcons.move}
        title="Move cards"
        description="Choose a binder where to place the cards"
        onClick={onMove}
      />
      <SheetOption
        icon={SheetIcons.build}
        title="Build a new deck"
        description={
          model === "copies"
            ? "Use these cards to build a new deck; missing entries are not carried over"
            : "Use these cards to build a new deck"
        }
        onClick={onNewDeck}
      />
      <SheetOption
        icon={SheetIcons.trash}
        title="Delete cards"
        description="Permanently delete these cards from the collection"
        tone="danger"
        disabled={!deleteCardsAvailable}
        onClick={onDeleteCards}
      />
    </SheetDialog>
  );
}

const LAST_MOVE_BINDER_KEY = "mtg-tool:last-move-binder";

function readLastMoveBinder() {
  try {
    return window.localStorage.getItem(LAST_MOVE_BINDER_KEY) ?? "";
  } catch {
    return "";
  }
}

function writeLastMoveBinder(id: string) {
  try {
    window.localStorage.setItem(LAST_MOVE_BINDER_KEY, id);
  } catch {
    // Remembering the binder is a convenience only.
  }
}

/** A registered deck cannot be deleted until it is disassembled. */
export function DisassembleFirstSheet({
  title,
  cards,
  model,
  onDisassemble,
  onClose,
}: {
  title: string;
  cards?: number;
  model: "copies";
  onDisassemble: () => void;
  onClose: () => void;
}) {
  return (
    <SheetDialog title={`Delete “${title}”?`} label={`Delete ${title}`} onClose={onClose}>
      <p className="sheet-body">
        {model === "copies"
          ? "This deck is in your collection. You need to disassemble it first."
          : "The next step lets you choose where its cards go first; the deck then returns to unregistered and is permanently deleted with all of its revisions. This cannot be undone."}
      </p>
      {cards !== undefined && <span className="sheet-pill">{cards} cards</span>}
      <SheetActions>
        <button type="button" className="sheet-text-button" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="sheet-primary" onClick={onDisassemble}>
          Disassemble
        </button>
      </SheetActions>
    </SheetDialog>
  );
}

/** Plain deletion for a deck that is not in the collection. */
export function DeleteDeckSheet({
  title,
  busy,
  onDelete,
  onClose,
}: {
  title: string;
  busy: boolean;
  onDelete: () => void;
  onClose: () => void;
}) {
  return (
    <SheetDialog title={`Delete “${title}”?`} label={`Delete ${title}`} onClose={onClose} busy={busy}>
      <p className="sheet-body">This permanently deletes the deck and all of its revisions. This cannot be undone.</p>
      <SheetActions>
        <button type="button" className="sheet-text-button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="sheet-danger" disabled={busy} onClick={onDelete}>
          {busy ? "Deleting…" : "Delete"}
        </button>
      </SheetActions>
    </SheetDialog>
  );
}

/* ---- copy-owned model: gated on the registered_decks facet ---- */

/** The deck's registration on the new model, or null when unregistered. */
export function useCopyRegistration(deck: RegistrationDeck) {
  const [state, setState] = useState<{ loaded: boolean; copyCount?: number; error?: string }>({ loaded: false });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const controller = new AbortController();
    setState({ loaded: false });
    void readApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/registered`, {
      signal: controller.signal,
    }).then(
      (raw) => {
        if (controller.signal.aborted) return;
        try {
          const wire = parseWire(registeredDeckStateSchema, raw);
          if (wire.state !== "available") throw new Error("This store has no registered-deck support.");
          setState({ loaded: true, copyCount: wire.registration?.copyCount });
        } catch (error) {
          setState({ loaded: true, error: message(error) });
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ loaded: true, error: message(error) });
      },
    );
    return () => controller.abort();
  }, [deck.deckId, attempt]);
  return {
    ...state,
    retry: () => {
      setState({ loaded: false });
      setAttempt((value) => value + 1);
    },
  };
}

async function runCopyDisassemble(
  deckId: DeckDocument["deckId"],
  writeToken: string,
  body:
    | { mode: "move"; collectionId: string }
    | { mode: "move-new" }
    | { mode: "new-deck"; title: string }
    | { mode: "delete"; confirm: true },
  expectedCopyCount?: number,
) {
  const result = parseWire(
    registeredDeckDisassembleResponseSchema,
    await writeApiJson(`/api/decks/${encodeURIComponent(deckId)}/registered/disassemble`, {
      method: "POST",
      writeToken,
      body: expectedCopyCount === undefined ? body : { ...body, expectedCopyCount },
    }),
  );
  notifyCollectionPublicationChanged();
  return result;
}

/** Move every own copy to one binder; the last-used binder is preselected (our adaptation). */
export function MoveCardsToBinderSheet({
  deck,
  writeToken,
  onDone,
  onClose,
}: {
  deck: RegistrationDeck;
  writeToken: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const [state, setState] = useState<{ copies?: number; binders?: Binder[]; error?: string }>({});
  const [attempt, setAttempt] = useState(0);
  const [choice, setChoice] = useState("");
  const [busy, setBusy] = useState(false);
  const [creating, setCreating] = useState(false);
  const [created, setCreated] = useState<Binder[]>([]);
  const [failure, setFailure] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    setState({});
    void Promise.all([
      readApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}/registered`, { signal: controller.signal }),
      readApiJson("/api/collection/named/collections", { signal: controller.signal }),
    ]).then(
      ([rawRegistration, rawCollections]) => {
        if (controller.signal.aborted) return;
        try {
          const registration = parseWire(registeredDeckStateSchema, rawRegistration);
          if (registration.state !== "available" || !registration.registration)
            throw new Error("This deck is not registered in your collection.");
          const overview = parseWire(namedCollectionOverviewSchema, rawCollections);
          if (overview.state !== "available") throw new Error("Binders are unavailable for this store.");
          setState({
            copies: registration.registration.copyCount,
            binders: overview.collections.map((row) => ({
              id: row.collectionId,
              displayName: row.displayName,
              accentColor: row.accentColor,
            })),
          });
        } catch (error) {
          setState({ error: message(error) });
        }
      },
      (error: unknown) => {
        if (!controller.signal.aborted) setState({ error: message(error) });
      },
    );
    return () => controller.abort();
  }, [deck.deckId, attempt]);
  const binders = [...(state.binders ?? []), ...created];
  const lastUsed = useMemo(() => {
    const id = readLastMoveBinder();
    return binders.some((binder) => binder.id === id) ? id : "";
  }, [state.binders, created]);
  const selected = choice || lastUsed;
  const noBinders = state.binders !== undefined && binders.length === 0;
  const submit = async () => {
    if (state.copies === undefined || busy || (!noBinders && !selected)) return;
    setBusy(true);
    setFailure("");
    try {
      await runCopyDisassemble(
        deck.deckId,
        writeToken,
        noBinders ? { mode: "move-new" } : { mode: "move", collectionId: selected },
        state.copies,
      );
      if (!noBinders) writeLastMoveBinder(selected);
      onDone();
    } catch (cause) {
      setFailure(message(cause));
      setBusy(false);
    }
  };
  return (
    <SheetDialog
      title="Choose a binder"
      label="Move cards"
      subtitle={state.copies === undefined ? undefined : `Move ${state.copies} cards to…`}
      className="sheet--wide"
      onClose={onClose}
      busy={busy}
    >
      {state.error ? (
        <LoadError
          error={state.error}
          retry={() => {
            setAttempt((value) => value + 1);
          }}
        />
      ) : state.binders === undefined ? (
        <p className="sheet-body">Getting the deck's cards…</p>
      ) : (
        <BinderPicker
          binders={binders}
          selected={selected}
          disabled={busy}
          onSelect={setChoice}
          onNew={() => setCreating(true)}
          emptyMessage="No binders exist yet, so this creates a new binder named Unfiled for the cards."
        />
      )}
      {failure && (
        <p className="sheet-error" role="alert">
          {failure}
        </p>
      )}
      <SheetActions>
        <button type="button" className="sheet-text-button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="sheet-primary"
          disabled={busy || state.copies === undefined || (!noBinders && !selected)}
          onClick={() => void submit()}
        >
          {busy ? "Moving…" : "Move cards"}
        </button>
      </SheetActions>
      {creating && (
        <BinderDialog
          writeToken={writeToken}
          onCancel={() => setCreating(false)}
          onSaved={(collectionId, displayName, presentation) => {
            setCreated((current) => [
              ...current,
              { id: collectionId, displayName, accentColor: presentation.accentColor },
            ]);
            setChoice(collectionId);
            setCreating(false);
            notifyCollectionPublicationChanged();
          }}
        />
      )}
    </SheetDialog>
  );
}

/** Remove the deck's copies from current ownership; explicit, red, no undo. */
export function DeleteRegisteredCardsSheet({
  deck,
  writeToken,
  onDone,
  onClose,
}: {
  deck: RegistrationDeck;
  writeToken: string;
  onDone: () => void;
  onClose: () => void;
}) {
  const registration = useCopyRegistration(deck);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async () => {
    if (registration.copyCount === undefined || busy) return;
    setBusy(true);
    setFailure("");
    try {
      await runCopyDisassemble(deck.deckId, writeToken, { mode: "delete", confirm: true }, registration.copyCount);
      onDone();
    } catch (cause) {
      setFailure(message(cause));
      setBusy(false);
    }
  };
  const deleteTitle = `Delete cards from ${deck.title}`;
  return (
    <SheetDialog
      title={deleteTitle}
      subtitle={registration.copyCount === undefined ? undefined : `(${registration.copyCount} cards)`}
      label={deleteTitle}
      onClose={onClose}
      busy={busy}
    >
      {registration.error ? (
        <LoadError error={registration.error} retry={registration.retry} />
      ) : (
        <p className="sheet-body">
          These cards from <strong>{deck.title}</strong> are permanently deleted from your collection, and the deck
          stops being registered. The saved decklist and its history stay. There is no undo.
        </p>
      )}
      {failure && (
        <p className="sheet-error" role="alert">
          {failure}
        </p>
      )}
      <SheetActions>
        <button type="button" className="sheet-text-button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="sheet-danger"
          disabled={busy || registration.copyCount === undefined}
          onClick={() => void submit()}
        >
          {busy ? "Deleting…" : "Delete cards"}
        </button>
      </SheetActions>
    </SheetDialog>
  );
}

/** Turn the deck's own copies into a new registered deck. */
export function NewDeckFromRegisteredCardsSheet({
  deck,
  writeToken,
  onDone,
  onClose,
}: {
  deck: RegistrationDeck;
  writeToken: string;
  onDone: (newDeckId: string) => void;
  onClose: () => void;
}) {
  const registration = useCopyRegistration(deck);
  const [title, setTitle] = useState(() => {
    const suffix = " (copy)";
    return `${deck.title.slice(0, DECK_TITLE_MAX_LENGTH - suffix.length)}${suffix}`;
  });
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState("");
  const submit = async () => {
    if (registration.copyCount === undefined || !title.trim() || busy) return;
    setBusy(true);
    setFailure("");
    try {
      const result = await runCopyDisassemble(
        deck.deckId,
        writeToken,
        { mode: "new-deck", title: title.trim() },
        registration.copyCount,
      );
      if (!result.newDeckId) throw new Error("The new deck could not be confirmed. Reload before trying again.");
      onDone(result.newDeckId);
    } catch (cause) {
      setFailure(message(cause));
      setBusy(false);
    }
  };
  return (
    <SheetDialog title="Build a new deck" onClose={onClose} busy={busy}>
      {registration.error ? (
        <LoadError error={registration.error} retry={registration.retry} />
      ) : (
        <label className="sheet-field">
          <span>Name of the new deck</span>
          <input
            type="text"
            maxLength={DECK_TITLE_MAX_LENGTH}
            value={title}
            disabled={busy}
            onChange={(event) => setTitle(event.target.value)}
          />
        </label>
      )}
      <p className="sheet-body">The cards move into the new deck together. The saved decklist and its history stay.</p>
      {failure && (
        <p className="sheet-error" role="alert">
          {failure}
        </p>
      )}
      <SheetActions>
        <button type="button" className="sheet-text-button" disabled={busy} onClick={onClose}>
          Cancel
        </button>
        <button
          type="button"
          className="sheet-primary"
          disabled={busy || registration.copyCount === undefined || !title.trim()}
          onClick={() => void submit()}
        >
          {busy ? "Building…" : "Build deck"}
        </button>
      </SheetActions>
    </SheetDialog>
  );
}
