import {
  type CatalogReviewBinding,
  canonicalizeDeckDocument,
  DECK_TITLE_MAX_LENGTH,
  type DeckDocument,
  type DeckDocumentResponse,
  type DeckEntry,
  type DeckPresentationResponse,
  type DeckPrintingOption,
  type DeckSummary,
  type DeckToken,
  deckDocumentResponseSchema,
  deckDraftFactsResponseSchema,
  deckEntryIdSchema,
  deckVersionIdSchema,
  printingIdSchema,
  type SocialPolicy,
} from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import {
  addOrRaiseEntry,
  buildConstructionEntry,
  type ConstructionCard,
  commanderMoveRefusal,
  replaceCommanderEntry,
} from "./construction-entry.js";
import { deckBoardLabels } from "./deck-construction-search.js";
import { deckFactsByEntry, indexDeckFacts, indexDeckPrintingFact } from "./deck-facts.js";
import {
  type DeckEditorActions,
  type DeckEditStep,
  type DeckScreenRoute,
  type TokenPrintingTarget,
} from "./deck-screen-types.js";
import { DeckEditBuffer, type DeckSaveSnapshot } from "./edit-buffer.js";
import { moveOnePrintingCopy, pinEntryPrinting, setPrintingQuantity } from "./printing-quantity.js";
import { sameCardData } from "./same-card-data.js";
import type { DeckSession } from "./use-deck-session.js";

const SAVING_SENTENCE = "Saving…";
const NOT_SAVED_SENTENCE = "Not saved yet.";

export function useDeckEdits(
  {
    deckId,
    onEditorActionsReady,
    writeToken,
    onSaved,
  }: Pick<DeckScreenRoute, "deckId" | "onEditorActionsReady" | "writeToken" | "onSaved">,
  session: DeckSession,
) {
  const {
    activeDocument,
    activeRoute,
    bufferedPending,
    buffers,
    buildEditsAllowedRef,
    buildMode,
    commanderButton,
    commanderFocusPending,
    constructionBusy,
    constructionPending,
    contextMenu,
    deckEditsReady,
    deckFactsIndex,
    deckRequest,
    deckReview,
    decksScreen,
    directSave,
    deletingDeck,
    displayedDocument,
    earlierVersion,
    editsAllowed,
    editsAllowedRef,
    editSteps,
    getConstructionDocument,
    importer,
    loadDeck,
    mounted,
    saveState,
    savedDisplayedDocument,
    savedDocument,
    scheduleUndoClose,
    setActiveDocument,
    setConstructionBusy,
    setConstructionTarget,
    setContextMenu,
    setDeckReview,
    setDecks,
    setDisplayedDocument,
    setDraftDocument,
    setEditSteps,
    setEditorNotice,
    setLeftSaveFailures,
    setMessage,
    setPrintingEntry,
    setSaveFailure,
    setSaveState,
    setTitleEditing,
    setTitleError,
    setTitleSaving,
    setUndoBusy,
    setUndoToast,
    loadHistory,
    setViewedVersionId,
    showEditorNotice,
    titleDraft,
    titleEditing,
    titleInput,
    titlePencil,
    titleSavePending,
    undoBusy,
  } = session;
  /** Shows a saved head on the open screen: the document, review binding, deck list and history. */
  const showSavedHead = (body: DeckDocumentResponse): boolean => {
    if (!mounted.current || activeRoute.current !== body.document.deckId) return false;
    setActiveDocument(body.document);
    setDisplayedDocument(body.document);
    setDeckReview(body.catalogReview);
    setViewedVersionId(body.document.version.versionId);
    setDecks((current) =>
      current.map((deck) =>
        deck.deckId === body.document.deckId
          ? {
              ...deck,
              versionId: body.document.version.versionId,
              revision: body.document.version.revision,
              title: body.document.version.title,
              entryCount: body.document.version.entries.length,
            }
          : deck,
      ),
    );
    void loadHistory(body.document.deckId);
    return true;
  };
  /** The user left before this deck's save failed: report it wherever they are now. */
  const reportLeftFailure = ({ deckId: id, version }: DeckDocument, kept: boolean) =>
    setLeftSaveFailures((current) => [
      ...current.filter((failure) => failure.deckId !== id),
      { deckId: id, title: version.title, kept },
    ]);
  const saveDeckDocument = async (
    proposal: DeckDocument,
    success: string,
    buffered?: { base: DeckSaveSnapshot; committed: (snapshot: DeckSaveSnapshot) => void },
    sourceDocument?: DeckDocument,
  ): Promise<string> => {
    const source = buffered?.base.document ?? sourceDocument ?? savedDocument;
    if (
      !source ||
      !writeToken ||
      (!buffered && !deckEditsReady) ||
      constructionPending.current ||
      deletingDeck.current ||
      (!buffered && (buffers.current.get(source.deckId)?.pending ?? false))
    ) {
      const reason = "Deck editing is unavailable. Check the local service and try again.";
      setMessage(reason);
      showEditorNotice(reason);
      return reason;
    }
    const visibleVersionId = getConstructionDocument()?.version.versionId ?? displayedDocument?.version.versionId;
    if (!buffered && visibleVersionId !== source.version.versionId) {
      const reason = "Load the active deck revision before editing.";
      setMessage(reason);
      return reason;
    }
    const isOpen = () => mounted.current && activeRoute.current === source.deckId;
    // An autosave leaves reads alone: it can run while this deck reopens or another one loads (#1946).
    if (!buffered && isOpen()) deckRequest.current?.abort();
    constructionPending.current = true;
    let saved = false;
    let settleDirectSave: (saved: boolean) => void = () => undefined;
    if (!buffered) {
      setConstructionBusy(true);
      directSave.current = new Promise((resolve) => {
        settleDirectSave = resolve;
      });
    }
    if (isOpen()) setMessage("");
    try {
      const versionId = deckVersionIdSchema.parse(crypto.randomUUID());
      const send = (expectedCatalogReview?: CatalogReviewBinding) =>
        writeApiJson(`/api/decks/${encodeURIComponent(source.deckId)}/versions`, {
          method: "POST",
          writeToken,
          body: {
            expectedActiveVersionId: source.version.versionId,
            ...(expectedCatalogReview ? { expectedCatalogReview } : {}),
            document: {
              ...proposal,
              createdAt: source.createdAt,
              version: {
                ...proposal.version,
                revision: source.version.revision + 1,
                versionId,
                previousVersionId: source.version.versionId,
              },
            },
          },
        });
      const sent = buffered ? buffered.base.catalogReview : deckReview;
      let response: unknown;
      try {
        response = await send(sent);
      } catch (error) {
        if (!(error instanceof ApiError) || error.status !== 409 || !sent) throw error;
        let head: DeckDocumentResponse;
        try {
          head = parseWire(
            deckDocumentResponseSchema,
            await readApiJson(`/api/decks/${encodeURIComponent(source.deckId)}`),
          );
        } catch {
          throw error;
        }
        if (head.document.version.versionId !== source.version.versionId || !sameCardData(sent, head.catalogReview))
          throw error;
        // Another deck or a wishlist moved only the user-state epoch: resend once on the same card data.
        response = await send(head.catalogReview);
      }
      const body = parseWire(deckDocumentResponseSchema, response);
      saved = true;
      onSaved?.();
      buffered?.committed(body);
      if (!buffered) buffers.current.delete(source.deckId);
      if (!showSavedHead(body)) return success;
      setMessage("");
      return success;
    } catch (error) {
      if (!buffered && isOpen() && error instanceof ApiError && error.status === 409) {
        await loadDeck(source.deckId);
        const reason =
          "The deck or catalog changed since this view was loaded. The latest revision is loaded; review it before editing again.";
        setMessage(reason);
        showEditorNotice(reason);
        return reason;
      }
      const reason = (error as Error).message;
      // A buffered save reports through its Retry/Discard bar instead.
      if (!buffered && isOpen()) {
        setMessage(reason);
        showEditorNotice(reason);
      } else if (!buffered) reportLeftFailure(source, false);
      return reason;
    } finally {
      constructionPending.current = false;
      if (!buffered) {
        setConstructionBusy(false);
        directSave.current = null;
        settleDirectSave(saved);
      }
    }
  };

  const saveRef = useRef(saveDeckDocument);
  const returnToPencil = useRef(false);
  const cancelTitleEdit = () => {
    if (titleSavePending.current) return;
    returnToPencil.current = true;
    setTitleEditing(false);
    setTitleError("");
  };
  // The pencil comes back disabled until the renamed revision is shown, so focus waits for it.
  useEffect(() => {
    const pencil = titlePencil.current;
    if (!returnToPencil.current || !pencil || pencil.disabled) return;
    returnToPencil.current = false;
    if (document.activeElement === document.body) pencil.focus();
  });
  useEffect(() => {
    returnToPencil.current = false;
    setTitleEditing(false);
    setTitleError("");
  }, [deckId]);
  useEffect(() => {
    if (titleEditing) {
      titleInput.current?.focus();
      titleInput.current?.select();
    }
  }, [titleEditing]);
  const saveTitle = async () => {
    if (titleSavePending.current || !savedDocument || bufferedPending || constructionBusy) return;
    const title = titleDraft.trim();
    if (!title || title.length > DECK_TITLE_MAX_LENGTH) {
      setTitleError(`Enter a deck name from 1 to ${DECK_TITLE_MAX_LENGTH} characters.`);
      return;
    }
    if (title === savedDocument.version.title) {
      cancelTitleEdit();
      return;
    }
    titleSavePending.current = true;
    setTitleSaving(true);
    setTitleError("");
    const success = `Deck renamed to “${title}”. Previous revisions are preserved.`;
    const before = savedDocument;
    const after = { ...savedDocument, version: { ...savedDocument.version, title } };
    const result = await saveDeckDocument(after, success);
    titleSavePending.current = false;
    setTitleSaving(false);
    if (result === success) {
      setEditSteps((current) => ({
        undo: [...current.undo, { kind: "document", label: success, before, after }],
        redo: [],
      }));
      setUndoToast(success);
      scheduleUndoClose();
      cancelTitleEdit();
    } else {
      setTitleError(result);
      setMessage("");
      setEditorNotice("");
      window.requestAnimationFrame(() => titleInput.current?.focus());
    }
  };
  // An owner preference saves as a new revision through the same guarded versions write (#468, #621).
  const savePreferences = async (
    patch: Partial<DeckDocument["version"]["preferences"]>,
    success: string,
  ): Promise<string> => {
    if (!savedDocument) return "Deck editing is unavailable.";
    const before = savedDocument;
    const after = {
      ...before,
      version: { ...before.version, preferences: { ...before.version.preferences, ...patch } },
    };
    const result = await saveDeckDocument(after, success);
    if (result === success && mounted.current && activeRoute.current === before.deckId) {
      setEditSteps((current) => ({
        undo: [...current.undo, { kind: "document", label: success, before, after }],
        redo: [],
      }));
      setUndoToast(success);
      scheduleUndoClose();
    }
    return result;
  };
  const saveSocialPolicy = (socialPolicy: SocialPolicy) =>
    savePreferences(
      { socialPolicy },
      socialPolicy.state === "set" ? "Table preferences saved." : "Table preferences cleared.",
    );
  /** A token printing choice edits the active draft; plain view autosaves it, Build waits for its Save (#1436).
   * A derived token pick stores the replacement with `replaces`, so the derived original stops showing and
   * its creator list moves to the replacement. Re-picking keeps that link; a precon token just swaps. */
  const saveTokenPrinting = (token: TokenPrintingTarget, replacement: DeckToken): Promise<string> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return Promise.resolve("Deck editing is unavailable.");
    const buffer = getConstructionBuffer();
    if (!buffer) return Promise.resolve("Deck editing is unavailable.");
    const before = activeDocument;
    const storedTarget = before.version.tokens.find((item) => item.relatedScryfallId === token.relatedScryfallId);
    const replaces = storedTarget ? storedTarget.replaces : printingIdSchema.parse(token.relatedScryfallId);
    const successor = replaces ? { ...replacement, replaces } : replacement;
    const tokens = [
      ...before.version.tokens.filter(
        (item) =>
          item.relatedScryfallId !== token.relatedScryfallId &&
          item.relatedScryfallId !== replacement.relatedScryfallId &&
          (replaces === undefined || item.replaces !== replaces),
      ),
      successor,
    ];
    const success = `Printing saved for ${replacement.name}.`;
    try {
      buffer.edit(before.version.entries, tokens);
    } catch (error) {
      const message = (error as Error).message;
      setMessage(message);
      return Promise.resolve(message);
    }
    setEditSteps((current) => ({
      undo: [
        ...current.undo,
        { kind: "entries", label: success, before, after: { ...before, version: { ...before.version, tokens } } },
      ],
      redo: [],
    }));
    setUndoToast(success);
    scheduleUndoClose();
    return Promise.resolve("");
  };
  saveRef.current = saveDeckDocument;
  const getConstructionBuffer = (): DeckEditBuffer | null => {
    if (
      !activeDocument ||
      !writeToken ||
      !editsAllowedRef.current ||
      activeRoute.current !== deckId ||
      constructionBusy ||
      deletingDeck.current ||
      savedDisplayedDocument?.version.versionId !== savedDocument?.version.versionId
    )
      return null;
    deckRequest.current?.abort();
    // Keep a clean buffer: its base can be one save ahead of React's savedDocument
    // until that state flushes. Rebuilding would apply the next edit to the stale head.
    let buffer = buffers.current.get(activeDocument.deckId);
    if (!buffer) {
      const id = activeDocument.deckId;
      buffer = new DeckEditBuffer(
        { document: savedDocument!, ...(deckReview ? { catalogReview: deckReview } : {}) },
        async (base, entries, tokens) => {
          let receipt: DeckSaveSnapshot | undefined;
          const message = await saveRef.current(
            { ...base.document, version: { ...base.document.version, entries, tokens } },
            "Deck changes saved.",
            {
              base,
              committed: (saved) => {
                receipt = saved;
              },
            },
          );
          if (!receipt) throw new Error(message);
          return receipt;
        },
        (document, state) => {
          if (!mounted.current) return;
          if (activeRoute.current !== id) {
            // Published after the head check, so a write whose reply was lost is not reported.
            if (state === "failed") reportLeftFailure(document, true);
            return;
          }
          setDraftDocument(state === "idle" ? null : document);
          setSaveState(state);
        },
        (error) => {
          if (!mounted.current || activeRoute.current !== id) return;
          setMessage("");
          setSaveFailure(`Deck changes could not be saved: ${(error as Error).message}`);
        },
        {
          // Read-only: a failure never proves the write was lost, so the head decides what to offer.
          readHead: async () => {
            const body = parseWire(
              deckDocumentResponseSchema,
              await readApiJson(`/api/decks/${encodeURIComponent(id)}`),
            );
            return { document: body.document, ...(body.catalogReview ? { catalogReview: body.catalogReview } : {}) };
          },
          adopted: (head) => {
            onSaved?.();
            showSavedHead({ document: head.document, catalogReview: head.catalogReview });
          },
        },
      );
      buffers.current.set(id, buffer);
    }
    // Build mode keeps edits as a draft until Save; the plain view autosaves.
    buffer.manual = buildMode;
    return buffer;
  };
  const appendConstructionRevision = (
    entries: DeckEntry[],
    success: string,
    label = success,
    toast = label,
  ): Promise<string> => {
    const buffer = getConstructionBuffer();
    if (!buffer) return Promise.resolve("Deck editing is unavailable.");
    const before = buffer.document;
    try {
      buffer.edit(entries);
    } catch (error) {
      // A failed save is waiting on Retry or Discard; say so instead of losing the click.
      setMessage((error as Error).message);
      return Promise.resolve((error as Error).message);
    }
    if (JSON.stringify(before.version.entries) !== JSON.stringify(entries))
      setEditSteps((current) => ({
        undo: [
          ...current.undo,
          {
            kind: "entries",
            label,
            before,
            after: { ...before, version: { ...before.version, entries } },
          },
        ],
        redo: [],
      }));
    setUndoToast(toast);
    // The chip's 10 s window starts at the click, not at the server round-trip.
    scheduleUndoClose();
    return Promise.resolve(success + (buffer.manual ? ` ${NOT_SAVED_SENTENCE}` : ` ${SAVING_SENTENCE}`));
  };

  const applyGeneratedDeck = async (entries: DeckEntry[]): Promise<string> => {
    const success = "Generated deck.";
    const result = await appendConstructionRevision(entries, success);
    if (!result.startsWith(success)) return result;
    return (await buffers.current.get(deckId)?.flush()) ? success : "Deck changes could not be saved.";
  };

  const focusSaveState = () => document.querySelector<HTMLElement>(".deck-save-state")?.focus();

  /** `rebind` is the user's choice to save on the current catalog data after it changed under the draft. */
  const retrySave = async (rebind = false) => {
    focusSaveState();
    const buffer = buffers.current.get(deckId);
    // Only a write that will really be resent clears the message; a read-only check keeps it.
    if (buffer?.canResend && (rebind || buffer.failure?.kind !== "catalog")) setSaveFailure("");
    const retried = await buffer?.retry(rebind);
    // A paused failed-save window resumes from the successful retry.
    if (retried) scheduleUndoClose();
    return Boolean(retried);
  };

  /** Write the Build draft as one revision through the buffer's guarded save; a failure keeps the draft. */
  const saveDraft = async (): Promise<boolean> => {
    const buffer = buffers.current.get(deckId);
    if (!buffer) return true;
    if (buffer.hasKept) return retrySave();
    setSaveFailure("");
    const saved = await buffer.commit();
    if (saved) scheduleUndoClose();
    return saved;
  };

  /** Look at the saved head again without writing. */
  const recheckSave = async () => {
    await buffers.current.get(deckId)?.recheck();
  };

  const discardUnsavedEdits = () => {
    focusSaveState();
    buffers.current.get(deckId)?.abandon();
    buffers.current.delete(deckId);
    setSaveState("idle");
    setDraftDocument(null);
    setSaveFailure("");
    void loadDeck(deckId);
  };

  const applyStep = async (step: DeckEditStep, target: DeckDocument, success: string): Promise<string> => {
    if (step.kind === "entries") {
      const buffer = getConstructionBuffer();
      if (!buffer) {
        const reason = "Deck editing is unavailable.";
        setMessage(reason);
        return reason;
      }
      try {
        buffer.edit(target.version.entries, target.version.tokens);
        return success;
      } catch (error) {
        const message = (error as Error).message;
        setMessage(message);
        return message;
      }
    }
    const existing = buffers.current.get(deckId);
    if (existing?.pending && !(await existing.flush())) {
      const reason = "Retry or discard the failed save first.";
      setMessage(reason);
      return reason;
    }
    const source = getConstructionDocument() ?? savedDocument ?? activeDocument;
    return await saveDeckDocument(target, success, undefined, source ?? undefined);
  };

  const undoDeckEdit = async (): Promise<string> => {
    if (!editsAllowedRef.current || activeRoute.current !== deckId) return "Deck editing is unavailable.";
    if (!activeDocument || constructionBusy || undoBusy) return "Nothing to undo.";
    if (saveState === "failed") {
      const reason = "Retry or discard the failed save first.";
      setMessage(reason);
      return reason;
    }
    const step = editSteps.undo.at(-1);
    if (!step) return "Nothing to undo.";
    setUndoBusy(true);
    try {
      const message = `Undid ${step.label}`;
      const result = await applyStep(step, step.before, message);
      if (result !== message) return result;
      setEditSteps((current) => ({ undo: current.undo.slice(0, -1), redo: [...current.redo, step] }));
      setUndoToast(message);
      setEditorNotice("");
      scheduleUndoClose();
      return message;
    } finally {
      setUndoBusy(false);
    }
  };

  const restoreSelectedVersion = async (): Promise<string> => {
    if (
      !activeDocument ||
      !displayedDocument ||
      displayedDocument.version.versionId === activeDocument.version.versionId
    ) {
      return "Select an earlier saved version to restore.";
    }
    const before = activeDocument;
    const after = displayedDocument;
    const success = `Restored revision ${after.version.revision} as the current deck.`;
    const result = await saveDeckDocument(after, success);
    if (result === success) {
      setEditSteps((current) => ({
        undo: [...current.undo, { kind: "document", label: success, before, after }],
        redo: [],
      }));
      setUndoToast(success);
      scheduleUndoClose();
    }
    return result;
  };

  const redoDeckEdit = async (): Promise<string> => {
    if (!editsAllowedRef.current || activeRoute.current !== deckId) return "Deck editing is unavailable.";
    if (!activeDocument || constructionBusy || undoBusy) return "Nothing to redo.";
    if (saveState === "failed") {
      const reason = "Retry or discard the failed save first.";
      setMessage(reason);
      return reason;
    }
    const step = editSteps.redo.at(-1);
    if (!step) return "Nothing to redo.";
    setUndoBusy(true);
    try {
      const message = "Restored saved deck change.";
      const result = await applyStep(step, step.after, message);
      if (result !== message) return result;
      setEditSteps((current) => ({ undo: [...current.undo, step], redo: current.redo.slice(0, -1) }));
      setUndoToast(message);
      setEditorNotice("");
      scheduleUndoClose();
      return message;
    } finally {
      setUndoBusy(false);
    }
  };

  const beginCommanderAdd = () => {
    if (!editsAllowedRef.current || constructionPending.current) return;
    // The overlay owns initial focus; keep the page search out of Commander mode.
    setConstructionTarget("commander");
  };

  const cancelCommanderAdd = () => {
    setConstructionTarget(null);
    window.requestAnimationFrame(() => commanderButton.current?.focus());
  };

  const getEditableConstructionDocument = () =>
    editsAllowedRef.current && activeRoute.current === deckId ? getConstructionDocument() : null;

  // A Build draft entry is not in the saved version, so its facts must come from
  // the draft facts read; a failure leaves the named card in one neutral group.
  const [draftFactsFailed, setDraftFactsFailed] = useState(false);
  const [factsTick, setFactsTick] = useState(0);
  // A failed read belongs to the open deck; another deck's facts are unrelated.
  useEffect(() => setDraftFactsFailed(false), [deckId]);
  const resolveDraftFacts = async (document: DeckDocument, entry: DeckEntry) => {
    if (!writeToken) return;
    try {
      const response = parseWire(
        deckDraftFactsResponseSchema,
        await writeApiJson(
          `/api/decks/${encodeURIComponent(document.deckId)}/versions/${encodeURIComponent(document.version.versionId)}/facts`,
          { method: "POST", writeToken, body: { entries: [entry] } },
        ),
      );
      if (response.versionId !== document.version.versionId)
        throw new Error("The local service returned facts for another deck revision.");
      if (!mounted.current || activeRoute.current !== document.deckId) return;
      deckFactsIndex.current = indexDeckFacts(document.deckId, [entry], response.facts, deckFactsIndex.current);
      setDraftFactsFailed(false);
      setFactsTick((tick) => tick + 1);
    } catch (error) {
      if (!mounted.current || activeRoute.current !== document.deckId) return;
      setDraftFactsFailed(true);
      setMessage(`Card details unavailable: ${(error as Error).message}`);
    }
  };

  const addConstructionCard = (match: ConstructionCard, board: DeckEntry["board"]): boolean => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument || constructionBusy) return false;
    let entry: DeckEntry;
    try {
      entry = buildConstructionEntry(match, board, deckEntryIdSchema.parse(crypto.randomUUID()));
    } catch (error) {
      setMessage((error as Error).message);
      return false;
    }
    const { entries, raised } = addOrRaiseEntry(activeDocument.version.entries, entry);
    if (raised) {
      if (raised.quantity > 10_000) {
        setMessage("Quantity must be between 1 and 10,000.");
        return false;
      }
      const toast = `${match.canonicalName} already exists, increased its quantity by ${entry.quantity}`;
      void appendConstructionRevision(entries, toast, `Changed ${raised.name} quantity to ${raised.quantity}`, toast);
      return true;
    }
    if (buildMode && !deckFactsByEntry(activeDocument.deckId, [entry], deckFactsIndex.current).size)
      void resolveDraftFacts(activeDocument, entry);
    void appendConstructionRevision(
      entries,
      `${match.canonicalName} added to ${deckBoardLabels[board]}.`,
      `Added ${match.canonicalName} to ${deckBoardLabels[board]}`,
    );
    if (board === "commander") {
      commanderFocusPending.current = true;
      setConstructionTarget(null);
    }
    return true;
  };

  const changeEntryQuantity = (entryId: string, delta: number): Promise<string> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return Promise.resolve("Deck editing is unavailable.");
    const current = activeDocument.version.entries.find((entry) => entry.entryId === entryId);
    if (!current) return Promise.resolve("This card is no longer in the active deck.");
    if (current.quantity === 1 && delta === -1) {
      return removeConstructionEntry(entryId);
    }
    const entries = activeDocument.version.entries.map((entry) =>
      entry.entryId === entryId ? { ...entry, quantity: entry.quantity + delta } : entry,
    );
    if (entries.some((entry) => entry.quantity < 1 || entry.quantity > 10_000))
      return Promise.resolve("Quantity must be between 1 and 10,000.");
    const name = activeDocument.version.entries.find((entry) => entry.entryId === entryId)?.name ?? "Card";
    return appendConstructionRevision(
      entries,
      `${name} quantity updated.`,
      `Changed ${name} quantity to ${current.quantity + delta}`,
    );
  };

  const removeConstructionEntry = (entryId: string): Promise<string> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return Promise.resolve("Deck editing is unavailable.");
    const current = activeDocument.version.entries.find((entry) => entry.entryId === entryId);
    if (!current) return Promise.resolve("This card is no longer in the active deck.");
    return appendConstructionRevision(
      activeDocument.version.entries.filter((entry) => entry.entryId !== entryId),
      `${current.name} removed from the deck.`,
      `Removed ${current.name}`,
    );
  };

  /** Moves one copy; `entryId` is the row the card view shows next, absent when nothing changed. */
  const moveCopyToPrinting = async (
    entryId: string,
    option: DeckPrintingOption,
  ): Promise<{ message: string; entryId?: string }> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return { message: "Deck editing is unavailable." };
    const original = activeDocument.version.entries;
    const newEntryId = deckEntryIdSchema.parse(crypto.randomUUID());
    let moved: ReturnType<typeof moveOnePrintingCopy>;
    try {
      moved = moveOnePrintingCopy(original, entryId, option, newEntryId);
    } catch (error) {
      return { message: (error as Error).message };
    }
    const entry = original.find((item) => item.entryId === entryId)!;
    if (JSON.stringify(moved.entries) === JSON.stringify(original))
      return { message: "This printing and finish are already assigned." };
    // A row that already had this printing keeps its own facts.
    const target =
      moved.entries.find((item) => item.entryId === newEntryId) ??
      (entry.quantity === 1 ? moved.entries.find((item) => item.entryId === entryId) : undefined);
    if (target)
      deckFactsIndex.current = indexDeckPrintingFact(
        activeDocument.deckId,
        target,
        entry,
        option,
        deckFactsIndex.current,
      );
    const success = `1 copy moved to ${option.setName ?? option.setCode.toLocaleUpperCase("en-US")} #${option.collectorNumber}.`;
    const message = await appendConstructionRevision(
      moved.entries,
      success,
      `Changed ${entry.name} printing to ${option.setCode.toLocaleUpperCase("en-US")} ${option.collectorNumber} (${option.language}, ${option.finish})`,
    );
    return message.startsWith(success) ? { message, entryId: moved.entryId } : { message };
  };

  const moveEntryBoard = (entryId: string, board: DeckEntry["board"], replaceCommander?: string): Promise<string> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return Promise.resolve("Deck editing is unavailable.");
    const current = activeDocument.version.entries.find((entry) => entry.entryId === entryId);
    if (!current) return Promise.resolve("This card is no longer in the active deck.");
    if (current.board === board) return Promise.resolve("This card is already in that board.");
    if (board === "commander") {
      const refusal = commanderMoveRefusal(current);
      if (refusal) return Promise.resolve(`Cannot move ${current.name} to Commander: ${refusal}.`);
    }
    const replacement = replaceCommander
      ? replaceCommanderEntry(activeDocument.version.entries, entryId, replaceCommander)
      : null;
    // A stale chooser answer must not mutate one Commander and silently leave two.
    if (replacement && !replacement.ok) return Promise.resolve(replacement.error);
    // Filling the slot ends any Commander search immediately.
    if (board === "commander") setConstructionTarget(null);
    const entries =
      replacement && replacement.ok
        ? replacement.entries
        : activeDocument.version.entries.map((entry) => (entry.entryId === entryId ? { ...entry, board } : entry));
    return appendConstructionRevision(
      entries,
      replacement && replacement.ok
        ? `${current.name} is the new Commander; ${replacement.replacedName} moved to Mainboard.`
        : `${current.name} moved to ${deckBoardLabels[board]}.`,
      replacement && replacement.ok
        ? `Replaced the Commander with ${current.name}`
        : `Moved ${current.name} to ${deckBoardLabels[board]}`,
    );
  };

  // Multi-select, shared by Build mode and the normal deck view.
  const [selecting, setSelecting] = useState(false);
  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(() => new Set());
  const silentlyRemovedSelection = useRef<Set<string>>(new Set());
  useEffect(() => {
    silentlyRemovedSelection.current.clear();
    setSelecting(false);
    setSelectedIds(new Set());
  }, [deckId, buildMode, earlierVersion]);
  // An entry removed elsewhere (Undo, another edit) leaves the selection with a status.
  useEffect(() => {
    if (!selectedIds.size) return;
    const present = new Set<string>((displayedDocument?.version.entries ?? []).map((entry) => entry.entryId));
    const kept = [...selectedIds].filter((id) => present.has(id));
    if (kept.length === selectedIds.size) return;
    const missing = [...selectedIds].filter((id) => !present.has(id));
    const silent = missing.every((id) => silentlyRemovedSelection.current.has(id));
    for (const id of missing) silentlyRemovedSelection.current.delete(id);
    setSelectedIds(new Set(kept));
    if (!silent) showEditorNotice(`${selectedIds.size - kept.length} selected card(s) are no longer in the deck.`);
  }, [displayedDocument, selectedIds, showEditorNotice]);
  const toggleSelected = (entryId: string) =>
    setSelectedIds((current) => {
      const next = new Set(current);
      if (!next.delete(entryId)) next.add(entryId);
      return next;
    });

  /** Moves or removes several entries as one revision, so one Undo restores all of them. */
  const bulkEditEntries = (
    entryIds: readonly string[],
    action: { kind: "remove" } | { kind: "move"; board: Exclude<DeckEntry["board"], "commander"> },
  ): Promise<string> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return Promise.resolve("Deck editing is unavailable.");
    const ids = new Set(entryIds);
    const picked = activeDocument.version.entries.filter((entry) => ids.has(entry.entryId));
    if (!picked.length || picked.length < ids.size)
      return Promise.resolve("Some selected cards are no longer in the active deck.");
    const count = (n: number) => `${n} ${n === 1 ? "card" : "cards"}`;
    if (action.kind === "remove") {
      for (const id of ids) silentlyRemovedSelection.current.add(id);
      return appendConstructionRevision(
        activeDocument.version.entries.filter((entry) => !ids.has(entry.entryId)),
        `${count(picked.length)} removed from the deck.`,
        `Removed ${count(picked.length)}`,
      ).then((result) => {
        if (!result.includes(SAVING_SENTENCE) && !result.includes(NOT_SAVED_SENTENCE))
          for (const id of ids) silentlyRemovedSelection.current.delete(id);
        return result;
      });
    }
    const moving = new Set(picked.filter((entry) => entry.board !== action.board).map((entry) => entry.entryId));
    if (!moving.size) return Promise.resolve("These cards are already in that board.");
    return appendConstructionRevision(
      activeDocument.version.entries.map((entry) =>
        moving.has(entry.entryId) ? { ...entry, board: action.board } : entry,
      ),
      `${count(moving.size)} moved to ${deckBoardLabels[action.board]}.`,
      `Moved ${count(moving.size)} to ${deckBoardLabels[action.board]}`,
    );
  };

  const closeContextMenu = (restoreFocus = false) => {
    const entryId = contextMenu?.entry.entryId;
    setContextMenu(null);
    if (restoreFocus && entryId)
      window.requestAnimationFrame(() =>
        document.querySelector<HTMLElement>(`[data-entry-id="${entryId}"]`)?.focus({ preventScroll: true }),
      );
  };

  const moveFromContextMenu = (board: DeckEntry["board"], replaceCommander?: string) => {
    if (!editsAllowedRef.current) return;
    const entryId = contextMenu?.entry.entryId;
    setContextMenu(null);
    if (!entryId) return;
    void moveEntryBoard(entryId, board, replaceCommander).then((result) => {
      if (!result.includes(SAVING_SENTENCE)) setMessage(result);
    });
    window.requestAnimationFrame(() => document.querySelector<HTMLElement>(`[data-entry-id="${entryId}"]`)?.focus());
  };

  const focusAfterEntryRemoval = (entryId: string) => {
    const rows = [...(decksScreen.current?.querySelectorAll<HTMLElement>("[data-entry-id]") ?? [])];
    const removedIndex = rows.findIndex((row) => row.dataset.entryId === entryId);
    const remaining = rows.filter((row) => row.dataset.entryId !== entryId);
    const start = Math.min(Math.max(removedIndex, 0), remaining.length - 1);
    const nearby = [...remaining.slice(start), ...remaining.slice(0, start).reverse()];
    const control = nearby
      .flatMap((row) => [...row.querySelectorAll<HTMLElement>("button:not(:disabled), input:not(:disabled)")])
      .find((element) => {
        if (element.closest("[hidden], [inert]")) return false;
        const rect = element.getBoundingClientRect();
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          rect.top >= 0 &&
          rect.bottom <= window.innerHeight &&
          rect.left >= 0 &&
          rect.right <= window.innerWidth
        );
      });
    (control ?? decksScreen.current)?.focus({ preventScroll: true });
  };

  const removeFromContextMenu = () => {
    if (!editsAllowedRef.current) return;
    const entry = contextMenu?.entry;
    setContextMenu(null);
    if (!entry) return;
    void removeConstructionEntry(entry.entryId).then((result) => {
      if (!result.includes(SAVING_SENTENCE)) setMessage(result);
      window.requestAnimationFrame(() => focusAfterEntryRemoval(entry.entryId));
    });
  };

  const openPrintingFromContextMenu = () => {
    const entry = contextMenu?.entry;
    setContextMenu(null);
    if (entry && editsAllowedRef.current) setPrintingEntry(entry);
  };

  const applyPrintingQuantity = (
    entryId: string,
    changes: { option: DeckPrintingOption; quantity: number }[],
    current?: DeckPrintingOption,
  ): Promise<string> => {
    const activeDocument = getEditableConstructionDocument();
    if (!activeDocument) return Promise.resolve("Deck editing is unavailable.");
    try {
      const original = activeDocument.version.entries;
      const selected = original.find((entry) => entry.entryId === entryId);
      if (!selected || selected.identity.state !== "known")
        throw new Error("This card is no longer in the active deck.");
      const oracleId = selected.identity.oracleId;
      let entries = original;
      if (
        current &&
        (selected.printing.state !== "printing" || selected.printing.finish.state !== "exact") &&
        changes.some(({ option }) => option.printingId === current.printingId && option.finish === current.finish)
      ) {
        entries = pinEntryPrinting(entries, entryId, current, crypto.randomUUID());
      }
      const pinned = entries;
      // Additions first keep a selected row available when reductions remove the original.
      const ordered = [...changes].sort((a, b) => {
        const total = (option: DeckPrintingOption) =>
          pinned
            .filter(
              (entry) =>
                entry.identity.state === "known" &&
                entry.identity.oracleId === oracleId &&
                entry.printing.state === "printing" &&
                entry.printing.printingId === option.printingId &&
                entry.printing.finish.state === "exact" &&
                entry.printing.finish.value === option.finish,
            )
            .reduce((sum, entry) => sum + entry.quantity, 0);
        return b.quantity - total(b.option) - (a.quantity - total(a.option));
      });
      for (const { option, quantity } of ordered) {
        const anchor =
          entries.find((entry) => entry.entryId === entryId) ??
          entries.find(
            (entry) =>
              entry.board === selected.board &&
              entry.identity.state === "known" &&
              entry.identity.oracleId === oracleId,
          );
        if (!anchor) throw new Error("This card is no longer in the active deck.");
        const before = entries;
        entries = setPrintingQuantity(entries, anchor.entryId, option, quantity, crypto.randomUUID());
        for (const added of entries.filter((item) => !before.some((old) => old.entryId === item.entryId)))
          deckFactsIndex.current = indexDeckPrintingFact(
            activeDocument.deckId,
            added,
            selected,
            option,
            deckFactsIndex.current,
          );
      }
      if (JSON.stringify(entries) === JSON.stringify(original)) return Promise.resolve("Quantity is already saved.");
      return appendConstructionRevision(
        entries,
        "Printing quantity updated.",
        `Changed ${selected.name} printing quantity`,
      );
    } catch (error) {
      return Promise.resolve((error as Error).message);
    }
  };

  const latestEditFrom = useRef<DeckEditorActions["editFrom"] | null>(null);
  useEffect(() => {
    latestEditFrom.current = {
      deckId,
      buildMode,
      entries: () => getEditableConstructionDocument()?.version.entries ?? null,
      apply: async (reviewed, next, success) => {
        const document = getEditableConstructionDocument();
        // A save puts the entries in the stored order, so only their contents may differ from the review.
        const contents = (entries: readonly DeckEntry[]) =>
          document &&
          JSON.stringify(
            canonicalizeDeckDocument({ ...document, version: { ...document.version, entries: [...entries] } }).version
              .entries,
          );
        if (!document || contents(document.version.entries) !== contents(reviewed))
          return "The deck changed since. Ask again.";
        const previousIds = new Set(reviewed.map((entry) => entry.entryId));
        const result = await appendConstructionRevision(next, success);
        const suffix = buildMode ? ` ${NOT_SAVED_SENTENCE}` : ` ${SAVING_SENTENCE}`;
        if (result !== success + suffix) return result;
        if (buildMode) {
          for (const entry of next) {
            if (!previousIds.has(entry.entryId) && !deckFactsByEntry(deckId, [entry], deckFactsIndex.current).size)
              void resolveDraftFacts(document, entry);
          }
        }
        return success;
      },
    };
    onEditorActionsReady?.({
      editFrom: {
        deckId,
        buildMode,
        entries: () => (latestEditFrom.current?.deckId === deckId ? latestEditFrom.current.entries() : null),
        apply: (reviewed, next, success) => {
          const latest = latestEditFrom.current;
          return latest?.deckId === deckId && latest.buildMode === buildMode
            ? latest.apply(reviewed, next, success)
            : Promise.resolve("The deck changed since. Ask again.");
        },
      },
      saveState,
      changeQuantity: changeEntryQuantity,
      remove: removeConstructionEntry,
      retrySave: () => retrySave(),
      moveCopy: moveCopyToPrinting,
      moveBoard: moveEntryBoard,
      saveTokenPrinting,
    });
    return () => {
      latestEditFrom.current = null;
      onEditorActionsReady?.(null);
    };
  });

  // Ctrl/Cmd+Z undoes and +Shift redoes, except while typing or inside a dialog.
  useEffect(() => {
    if (!deckId || !editsAllowed) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.repeat || decksScreen.current?.closest("[hidden]")) return;
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== "z") return;
      const target = event.target instanceof HTMLElement ? event.target : null;
      if (target?.closest("input, textarea, select, [contenteditable]:not([contenteditable='false'])")) return;
      if (document.querySelector("[role='dialog'][aria-modal='true']")) return;
      event.preventDefault();
      void (event.shiftKey ? redoDeckEdit() : undoDeckEdit());
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  });

  const showSavedPresentation = (deck: DeckSummary, body: DeckPresentationResponse) => {
    setDecks((current) =>
      current.map((entry) =>
        entry.deckId === deck.deckId
          ? {
              ...entry,
              title: body.document.version.title,
              format: body.document.version.format,
              revision: body.document.version.revision,
              versionId: body.document.version.versionId,
              artwork: body.artwork,
            }
          : entry,
      ),
    );
  };

  const openImport = (targetDeckId = "") => {
    if (targetDeckId && (!buildEditsAllowedRef.current || constructionPending.current)) return;
    importer.current?.open({ targetDeckId });
  };

  return {
    addConstructionCard,
    appendConstructionRevision,
    applyGeneratedDeck,
    applyPrintingQuantity,
    beginCommanderAdd,
    bulkEditEntries,
    cancelCommanderAdd,
    cancelTitleEdit,
    changeEntryQuantity,
    closeContextMenu,
    discardUnsavedEdits,
    draftFactsFailed,
    factsTick,
    focusAfterEntryRemoval,
    moveEntryBoard,
    moveFromContextMenu,
    openImport,
    openPrintingFromContextMenu,
    redoDeckEdit,
    removeConstructionEntry,
    selectedIds,
    selecting,
    setSelectedIds,
    setSelecting,
    toggleSelected,
    removeFromContextMenu,
    recheckSave,
    restoreSelectedVersion,
    retrySave,
    saveDraft,
    saveSocialPolicy,
    saveTitle,
    saveTokenPrinting,
    showSavedPresentation,
    undoDeckEdit,
  };
}

export type DeckEdits = ReturnType<typeof useDeckEdits>;
