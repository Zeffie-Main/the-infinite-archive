import {
  type CatalogReviewBinding,
  type DeckDocument,
  type DeckDocumentResponse,
  type DeckEntry,
  type DeckEntryCatalogFactsResponse,
  type DeckSummary,
  type DeckVersionSummary,
  deckDocumentResponseSchema,
  deckEntryCatalogFactsResponseSchema,
  deckListResponseSchema,
  deckVersionsResponseSchema,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ApiError,
  parseWire,
  readApiJson,
  requestWriteToken,
  SERVICE_DOWN_MESSAGE,
  writeApiJson,
} from "../api/client.js";
import { useSurfaceScroll } from "../scroll-restore.js";
import { onDesktopCloseRequest } from "../shared/window-controls.js";
import { defaultCollectionSettings, REGISTER_BUTTON_ID, useCollectionMode } from "./collection-mode.js";
import { clearPendingDeckBuild, usePendingDeckBuild } from "./build/build-request.js";
import { deckArtKey, exactDeckArtPrintingIds, fetchArtOptions } from "./deck-artwork.js";
import { type DeckCardView, readDeckCardView } from "./deck-card-view.js";
import { type DeckFactsIndex, indexDeckFacts } from "./deck-facts.js";
import { type DeckImportHandle } from "./deck-import.js";
import { type DeckLibraryFilters } from "./deck-library.js";
import { deckCardNavigationEntries } from "./deck-navigation.js";
import type { DeckGroupMode } from "./deck-organization.js";
import { type DeckEditSteps, type DeckScreenRoute, type DeletableDeck, emptyEditSteps } from "./deck-screen-types.js";
import { DeckEditBuffer, type DeckSaveState } from "./edit-buffer.js";
import { type PhysicalStatus } from "./physical.js";
import { probeDeckDeletion } from "./registration-sheets.js";
import { useSavedNotice } from "./use-saved-notice.js";

const closeSaveWaitMs = 10_000;

const flushAll = (open: DeckEditBuffer[]) => Promise.all(open.map((buffer) => buffer.flush().catch(() => false)));

/** Wait for the running saves, giving up after the close wait so a hung save cannot trap Close. */
export async function raceCloseSaves(
  open: readonly { readonly unsaved: boolean }[],
  saves: Promise<boolean[]>,
): Promise<true | "unsaved"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), closeSaveWaitMs);
  });
  const saved = await Promise.race([saves, timedOut]);
  clearTimeout(timer);
  if (saved?.every(Boolean) && !open.some((buffer) => buffer.unsaved)) return true;
  return "unsaved";
}

export function useDeckSession({
  deckId,
  onBackToDecks,
  onSaved,
  onDeckEntriesLoaded,
  onOpenDeck,
  writeToken,
}: Pick<
  DeckScreenRoute,
  "deckId" | "onBackToDecks" | "onDeckEntriesLoaded" | "onOpenDeck" | "writeToken" | "onSaved"
>) {
  const [decks, setDecks] = useState<DeckSummary[]>([]);
  const [directoryReview, setDirectoryReview] = useState<CatalogReviewBinding>();
  const [deckReview, setDeckReview] = useState<CatalogReviewBinding>();
  // Retain the last workspace across library navigation, but only expose it
  // when its identity matches the route. Refreshing must not unmount its cards.
  const [loadedActiveDocument, setActiveDocument] = useState<DeckDocument | null>(null);
  const [loadedDisplayedDocument, setDisplayedDocument] = useState<DeckDocument | null>(null);
  const [draftDocument, setDraftDocument] = useState<DeckDocument | null>(null);
  const [saveState, setSaveState] = useState<DeckSaveState>("idle");
  const savedNotice = useSavedNotice(saveState, deckId);
  const [saveFailure, setSaveFailure] = useState("");
  const [titleEditing, setTitleEditing] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  const [comparisonOpen, setComparisonOpen] = useState(false);
  const exportPending = useRef(false);
  useEffect(() => {
    setExportOpen(false);
    setComparisonOpen(false);
  }, [deckId]);
  const [titleDraft, setTitleDraft] = useState("");
  const [titleError, setTitleError] = useState("");
  const [titleSaving, setTitleSaving] = useState(false);
  const titleInput = useRef<HTMLInputElement>(null);
  const titlePencil = useRef<HTMLButtonElement>(null);
  const [validationReportTarget, setValidationReportTarget] = useState<HTMLDivElement | null>(null);
  const titleSavePending = useRef(false);
  const buffers = useRef(new Map<string, DeckEditBuffer>());
  const documentCache = useRef(new Map<string, DeckDocument>());
  useEffect(() => {
    if (!loadedActiveDocument) return;
    const cache = documentCache.current;
    cache.delete(loadedActiveDocument.deckId);
    cache.set(loadedActiveDocument.deckId, loadedActiveDocument);
    if (cache.size > 5) cache.delete(cache.keys().next().value!);
  }, [loadedActiveDocument]);
  const activeRoute = useRef(deckId);
  activeRoute.current = deckId;
  const mounted = useRef(true);
  const savedDocument =
    loadedActiveDocument?.deckId === deckId ? loadedActiveDocument : (documentCache.current.get(deckId) ?? null);
  const activeDocument = draftDocument?.deckId === deckId ? draftDocument : savedDocument;
  const savedDisplayedDocument = loadedDisplayedDocument?.deckId === deckId ? loadedDisplayedDocument : savedDocument;
  const displayedDocument =
    savedDisplayedDocument?.version.versionId === savedDocument?.version.versionId
      ? activeDocument
      : savedDisplayedDocument;
  const [buildDeckId, setBuildDeckId] = useState("");
  const [previousDeckId, setPreviousDeckId] = useState(deckId);
  const builderOpenTarget = useRef("");
  const earlierVersion = Boolean(
    displayedDocument && displayedDocument.version.versionId !== activeDocument?.version.versionId,
  );
  if (previousDeckId !== deckId) {
    setPreviousDeckId(deckId);
    setBuildDeckId(builderOpenTarget.current === deckId ? deckId : "");
  } else if (earlierVersion && buildDeckId) {
    setBuildDeckId("");
  }
  // Build mode and its deck kit are for Commander rules; a Modern deck edits in the plain view (#765).
  const buildMode = Boolean(
    deckId && !earlierVersion && buildDeckId === deckId && displayedDocument?.version.format !== "modern-paper",
  );
  const setBuildMode = (enabled: boolean) => setBuildDeckId(enabled ? deckId : "");
  const pendingBuild = usePendingDeckBuild(deckId);
  useEffect(() => {
    if (!deckId || !pendingBuild) return;
    if (!displayedDocument || displayedDocument.deckId !== deckId) return;
    if (earlierVersion || displayedDocument.version.format === "modern-paper") {
      clearPendingDeckBuild(deckId);
      return;
    }
    if (buildDeckId !== deckId) setBuildMode(true);
  }, [deckId, pendingBuild, displayedDocument, earlierVersion, buildDeckId]);
  const openLibraryDeck = (id: string, withBuilder = false) => {
    builderOpenTarget.current = withBuilder ? id : "";
    onOpenDeck?.(id);
  };
  useEffect(() => {
    if (deckId) builderOpenTarget.current = "";
  }, [deckId]);
  const bufferedPending = saveState !== "idle";
  // An unsaved Build draft still accepts edits; a write in flight or a failed one does not.
  const editBlocked = bufferedPending && saveState !== "unsaved";
  // Leaving Build mode, the deck or the screen asks first while the draft holds unsaved edits.
  const [leaveAction, setLeaveAction] = useState<(() => void) | null>(null);
  const draftUnsaved = buildMode && bufferedPending;
  const guardLeave = (action: () => void) => (draftUnsaved ? setLeaveAction(() => action) : action());
  const leaveActionRef = useRef(leaveAction);
  leaveActionRef.current = leaveAction;
  const draftUnsavedRef = useRef(draftUnsaved);
  draftUnsavedRef.current = draftUnsaved;
  // The open desktop Close decision; settled true by the leave decision's approval, false by any other way it ends.
  const closeAsk = useRef<{ promise: Promise<boolean>; settle: (leave: boolean) => void } | null>(null);
  useEffect(() => {
    if (!leaveAction) closeAsk.current?.settle(false);
  }, [leaveAction]);
  const [collectionMode, setCollectionMode] = useState(false);
  // Opening another deck, or coming back to one, starts on the plain decklist with the panel's default switches.
  useEffect(() => {
    setCollectionMode(false);
    setCollectionSettings(defaultCollectionSettings);
    setConstructionCollectionOnly(false);
    setConstructionTarget(null);
    setContextMenu(null);
    setPrintingEntry(null);
    setOrganizationOpen(false);
    setBuildReviewOpen(false);
    setPhysicalStatus({ supported: false, registered: false, model: "checking" });
  }, [deckId]);
  const [collectionSettings, setCollectionSettings] = useState(defaultCollectionSettings);
  const [registrationRequest, setRegistrationRequest] = useState(0);
  const [physicalStatus, setPhysicalStatus] = useState<PhysicalStatus>({
    supported: false,
    registered: false,
    model: "checking",
  });
  const collectionActive = collectionMode && displayedDocument?.version.versionId === activeDocument?.version.versionId;
  const collection = useCollectionMode(
    displayedDocument,
    Boolean(collectionActive),
    bufferedPending,
    collectionSettings,
  );
  const getConstructionDocument = () => buffers.current.get(deckId)?.document ?? activeDocument;
  const [history, setHistory] = useState<{
    deckId: string;
    versions: DeckVersionSummary[];
    state: "loading" | "ready" | "failed";
  }>({ deckId: "", versions: [], state: "loading" });
  const versions = history.deckId === deckId ? history.versions : [];
  const historyState = history.deckId === deckId ? history.state : "loading";
  const historyRequest = useRef(0);
  const historyController = useRef<AbortController | null>(null);
  const [viewedVersionId, setViewedVersionId] = useState("");
  const [status, setStatus] = useState<"loading" | "ready" | "offline">("loading");
  const [deckLoadState, setDeckLoadState] = useState<{ deckId: string; state: "loading" | "ready" | "offline" }>({
    deckId: "",
    state: "loading",
  });
  if (deckLoadState.deckId !== deckId) setDeckLoadState({ deckId, state: "loading" });
  const deckStatus = deckLoadState.deckId === deckId ? deckLoadState.state : "loading";
  // A retained deck paints while its current revision is read; edits must wait for
  // that read, or they would write against the older head they are displaying.
  const deckEditsReady = deckStatus === "ready";
  // Quantity, printing, adding, board moves and commander edit the open deck in either view (#1152, partial D117 rollback);
  // categories, multi-select and Import stay Build mode only (buildEditsAllowed).
  const editsAllowed = deckEditsReady && displayedDocument?.version.versionId === activeDocument?.version.versionId;
  const buildEditsAllowed = buildMode && editsAllowed;
  const editsAllowedRef = useRef(false);
  editsAllowedRef.current = editsAllowed;
  const buildEditsAllowedRef = useRef(false);
  buildEditsAllowedRef.current = buildEditsAllowed;
  // A normal refresh usually finishes before this delay, so only a real wait shows a notice.
  const retainedDeckLoading = Boolean(displayedDocument) && deckStatus === "loading";
  const [showDeckRefresh, setShowDeckRefresh] = useState(false);
  useEffect(() => {
    if (!retainedDeckLoading) {
      setShowDeckRefresh(false);
      return;
    }
    const timer = window.setTimeout(() => setShowDeckRefresh(true), 300);
    return () => window.clearTimeout(timer);
  }, [deckId, retainedDeckLoading]);
  const [message, setMessage] = useState("");
  const [deckContextMenu, setDeckContextMenu] = useState<{
    x: number;
    y: number;
    anchor?: { top: number; right: number; bottom: number };
    opener?: HTMLButtonElement;
  } | null>(null);
  const [createDeckOpen, setCreateDeckOpen] = useState(false);
  const [deletingDeckId, setDeletingDeckId] = useState("");
  const [libraryFilters, setLibraryFilters] = useState<DeckLibraryFilters>({
    query: "",
    direction: "asc",
  });
  // The Build review takes over the screen in place of the decklist while it is open.
  const [buildReviewOpen, setBuildReviewOpen] = useState(false);
  const reviewWasOpen = useRef(false);
  useEffect(() => {
    // Closing the review returns to a fresh decklist: Collection off, and focus on its toggle.
    if (reviewWasOpen.current && !buildReviewOpen) {
      setCollectionMode(false);
      requestAnimationFrame(() => {
        const target =
          document.querySelector<HTMLElement>('button[aria-label="Collection"]') ??
          document.getElementById(REGISTER_BUTTON_ID);
        target?.focus();
      });
    }
    reviewWasOpen.current = buildReviewOpen;
  }, [buildReviewOpen]);
  const [deleteFlow, setDeleteFlow] = useState<{
    deck: DeletableDeck;
    step: "confirm" | "disassemble-first" | "options" | "move" | "new-deck" | "delete-cards";
    model: "copies";
    copies?: number;
  } | null>(null);
  const deletingDeck = useRef(false);
  const [constructionCollectionOnly, setConstructionCollectionOnly] = useState(false);
  const [constructionBusy, setConstructionBusy] = useState(false);
  const constructionPending = useRef(false);
  /** The running rename, preference, restore or Undo write; resolves false when it failed. */
  const directSave = useRef<Promise<boolean> | null>(null);
  /** Saves that failed after the user left their deck; `kept` edits wait in that deck for Retry. */
  const [leftSaveFailures, setLeftSaveFailures] = useState<{ deckId: string; title: string; kept: boolean }[]>([]);
  // The opened deck shows its own failure bar.
  useEffect(() => setLeftSaveFailures((current) => current.filter((failure) => failure.deckId !== deckId)), [deckId]);
  const [undoToast, setUndoToast] = useState("");
  // Bumped on every saved change; the toast restarts its 10 s window from it.
  const [undoWindowRestart, setUndoWindowRestart] = useState(0);
  const [editSteps, setEditSteps] = useState<DeckEditSteps>(emptyEditSteps);
  const [undoBusy, setUndoBusy] = useState(false);
  const [constructionTarget, setConstructionTarget] = useState<DeckEntry["board"] | null>(null);
  const commanderFocusPending = useRef(false);
  // An accepted overlay add focuses the new Commander row.
  useEffect(() => {
    const commanderExists = displayedDocument?.version.entries.some((entry) => entry.board === "commander");
    if (commanderFocusPending.current && constructionTarget === null) {
      commanderFocusPending.current = false;
      if (commanderExists)
        window.requestAnimationFrame(() =>
          document.querySelector<HTMLElement>('section[aria-label="Commander"] .deck-entry-row')?.focus(),
        );
    }
  }, [constructionTarget, displayedDocument]);
  const [contextMenu, setContextMenu] = useState<{
    entry: DeckEntry;
    x: number;
    y: number;
    replacing?: boolean;
  } | null>(null);
  const [printingEntry, setPrintingEntry] = useState<DeckEntry | null>(null);
  const [editorNotice, setEditorNotice] = useState("");
  const [unavailableEntryArt, setUnavailableEntryArt] = useState<Record<string, boolean>>({});
  const [catalogFacts, setCatalogFacts] = useState<DeckEntryCatalogFactsResponse | null>(null);
  const [catalogFactsFailed, setCatalogFactsFailed] = useState(false);
  const [deckSort, setDeckSort] = useState<"name" | "manaValue" | "type" | "colors" | "rarity" | "set">("name");
  const [deckDirection, setDeckDirection] = useState<"asc" | "desc">("asc");
  const [deckFilterField, setDeckFilterField] = useState<"name" | "manaValue" | "type" | "colors" | "rarity" | "set">(
    "name",
  );
  const [deckFilterValue, setDeckFilterValue] = useState("");
  const [deckGroup, setDeckGroup] = useState<DeckGroupMode | null>(
    null, // null = not chosen: Stacks groups by type, List and Columns stay ungrouped
  );
  // Build always opens on Stacks; its picker is a session choice, never a saved preference.
  const [buildView, setBuildView] = useState<DeckCardView>("stacks");
  const [buildSort, setBuildSort] = useState<typeof deckSort>("name");
  const [buildGroup, setBuildGroup] = useState<Extract<DeckGroupMode, "type" | "role">>("type");
  const [deckCardView, setDeckCardView] = useState<DeckCardView>(readDeckCardView);
  const [organizationOpen, setOrganizationOpen] = useState(false);
  const undoToastTimer = useRef<number | null>(null);
  const commanderButton = useRef<HTMLButtonElement>(null);
  const backToDecksButton = useRef<HTMLButtonElement | null>(null);
  // The arrow mounts top-left, then moves into the pinned bar once the deck
  // loads; remember whether it held focus so the swap can keep it.
  const backHadFocus = useRef(false);
  const focusCreatedDeckId = useRef<string | null>(null);
  const catalogFactsDeckId = useRef("");
  const deckFactsIndex = useRef<DeckFactsIndex | undefined>(undefined);
  const factsDocument = useRef(savedDisplayedDocument);
  factsDocument.current = savedDisplayedDocument;
  const indexedFacts = useRef<DeckEntryCatalogFactsResponse | null>(null);
  // The directory list carries the active version, so an open from Decks can
  // request facts while the document loads. Retained facts already paint the rows,
  // so on reopen let the head check run first and refresh only the confirmed version.
  const retainedFacts =
    deckStatus === "loading" &&
    savedDisplayedDocument !== null &&
    catalogFacts?.versionId === savedDisplayedDocument.version.versionId;
  const factsVersionId = retainedFacts
    ? ""
    : (savedDisplayedDocument?.version.versionId ?? decks.find((deck) => deck.deckId === deckId)?.versionId ?? "");
  const factsReviewKey = deckReview
    ? JSON.stringify(deckReview)
    : directoryReview
      ? JSON.stringify(directoryReview)
      : "";
  const directoryLoaded = useRef(false);
  const directoryRequest = useRef<AbortController | null>(null);
  const importer = useRef<DeckImportHandle>(null);
  const deckRequest = useRef<AbortController | null>(null);
  const openCreateDeck = () => setCreateDeckOpen(true);
  const showCreatedDeck = (createdDeckId: string) => {
    focusCreatedDeckId.current = createdDeckId;
    if (onOpenDeck) onOpenDeck(createdDeckId);
    else void loadDeck(createdDeckId);
    void reloadDirectory();
  };
  // The Create sheet closes as the new deck opens, so its trigger is gone; put
  // focus on the detail screen's first control instead of leaving it on <body>.
  useEffect(() => {
    if (!deckId || focusCreatedDeckId.current !== deckId) return;
    let frame = 0;
    let attempts = 0;
    const focusBack = () => {
      // A different deck is open now; the one-shot target no longer applies.
      if (focusCreatedDeckId.current !== deckId) return;
      const back = backToDecksButton.current;
      if (back) {
        focusCreatedDeckId.current = null;
        back.focus();
        return;
      }
      // The detail screen's back button can mount a render after the route change.
      if (++attempts < 10) {
        frame = window.requestAnimationFrame(focusBack);
        return;
      }
      focusCreatedDeckId.current = null;
    };
    frame = window.requestAnimationFrame(focusBack);
    return () => window.cancelAnimationFrame(frame);
  }, [deckId]);
  // Session scroll preservation per Decks surface (CAT-02-FU7).
  useSurfaceScroll(`decks:${deckId || "library"}`, `${libraryFilters.query}:${libraryFilters.direction}`);

  const showEditorNotice = (notice: string) => {
    setEditorNotice(notice);
    if (undoToastTimer.current !== null) window.clearTimeout(undoToastTimer.current);
    undoToastTimer.current = window.setTimeout(() => setEditorNotice(""), 8000);
  };

  const closeUndoWindow = () => {
    setEditSteps(emptyEditSteps());
    setUndoToast("");
  };
  // Restarts the toast's 10 s window from the latest change; pointer and focus never hold it open.
  const scheduleUndoClose = () => setUndoWindowRestart((restart) => restart + 1);
  const expireUndoWindow = () => {
    // Only a failed save holds its history past the window; a Build-mode draft is unsaved, not failed.
    if (buffers.current.get(deckId)?.hasKept) return;
    closeUndoWindow();
  };

  useEffect(
    () => () => {
      if (undoToastTimer.current !== null) window.clearTimeout(undoToastTimer.current);
    },
    [],
  );

  const reloadDirectory = useCallback(async () => {
    directoryRequest.current?.abort();
    const controller = new AbortController();
    directoryRequest.current = controller;
    if (!directoryLoaded.current) setStatus("loading");
    try {
      const body = parseWire(deckListResponseSchema, await readApiJson("/api/decks", { signal: controller.signal }));
      if (controller.signal.aborted) return;
      setDecks(body.decks);
      setDirectoryReview(body.catalogReview);
      directoryLoaded.current = true;
      setStatus("ready");
    } catch (error) {
      if (controller.signal.aborted) return;
      if (!directoryLoaded.current) setStatus("offline");
      setMessage((error as Error).message);
    }
  }, []);

  const loadHistory = useCallback(async (id: string) => {
    if (!id || activeRoute.current !== id) return;
    const request = ++historyRequest.current;
    const { signal } = (historyController.current ??= new AbortController());
    setHistory((current) => ({
      deckId: id,
      versions: current.deckId === id ? current.versions : [],
      state: "loading",
    }));
    try {
      const body = parseWire(
        deckVersionsResponseSchema,
        await readApiJson(`/api/decks/${encodeURIComponent(id)}/versions`, { signal }),
      );
      if (!mounted.current || activeRoute.current !== id || signal.aborted || request !== historyRequest.current)
        return;
      setHistory({ deckId: id, versions: body.versions, state: "ready" });
    } catch {
      if (!mounted.current || activeRoute.current !== id || signal.aborted || request !== historyRequest.current)
        return;
      setHistory((current) => ({
        deckId: id,
        versions: current.deckId === id ? current.versions : [],
        state: "failed",
      }));
    }
  }, []);

  const loadDeck = useCallback(
    async (deckId: string) => {
      // A late call for a deck the user left must not cancel the open deck's load (#1946).
      if (!deckId || activeRoute.current !== deckId) return;
      deckRequest.current?.abort();
      const controller = new AbortController();
      deckRequest.current = controller;
      setDeckLoadState({ deckId, state: "loading" });
      setMessage("");
      await Promise.all([...buffers.current.values()].map((buffer) => buffer.flush()));
      if (controller.signal.aborted || !mounted.current || activeRoute.current !== deckId) return;
      for (const [id, buffer] of buffers.current) if (!buffer.pending) buffers.current.delete(id);
      const kept = buffers.current.get(deckId);
      // Edits whose save failed survive navigation until the user retries or discards them.
      setDraftDocument(kept?.unsaved ? kept.document : null);
      setSaveState(kept?.hasKept ? "failed" : kept?.unsaved ? "unsaved" : "idle");
      if (kept?.hasKept) setSaveFailure((current) => current || "Deck changes could not be saved.");
      const base = kept?.baseDocument;
      try {
        const pendingDocument = readApiJson(`/api/decks/${encodeURIComponent(deckId)}`, { signal: controller.signal });
        void loadHistory(deckId);
        const deckBody = await pendingDocument;
        if (controller.signal.aborted || activeRoute.current !== deckId) return;
        // A Retry saved a newer revision during this read; the answer may predate it.
        if (kept && kept === buffers.current.get(deckId) && kept.baseDocument !== base) return void loadDeck(deckId);
        const reviewed = parseWire(deckDocumentResponseSchema, deckBody);
        const document = reviewed.document;
        setDeckReview(reviewed.catalogReview);
        setActiveDocument(document);
        setDisplayedDocument(document);
        setViewedVersionId(document.version.versionId);
        closeUndoWindow();
        setDeckLoadState({ deckId, state: "ready" });
      } catch (error) {
        if (controller.signal.aborted || activeRoute.current !== deckId) return;
        setDeckLoadState({ deckId, state: "offline" });
        if (error instanceof ApiError && error.status === 404) {
          documentCache.current.delete(deckId);
          setActiveDocument((current) => (current?.deckId === deckId ? null : current));
          setDisplayedDocument((current) => (current?.deckId === deckId ? null : current));
        }
        setMessage((error as Error).message);
      }
    },
    [loadHistory],
  );

  useEffect(() => {
    mounted.current = true;
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (![...buffers.current.values()].some((buffer) => buffer.pending)) return;
      void Promise.all([...buffers.current.values()].map((buffer) => buffer.flush()));
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", beforeUnload);
    // Desktop Close and Quit cannot rely on beforeunload (BrowserWindow.destroy skips it), so they ask here (#1682).
    onDesktopCloseRequest(async () => {
      // A repeated Close joins the open decision; another open leave decision already holds the window.
      if (closeAsk.current) return closeAsk.current.promise;
      if (leaveActionRef.current) return false;
      if (draftUnsavedRef.current) {
        // The Build leave decision: Save and Leave without saving approve, Keep editing ends it without approval.
        let settle: (leave: boolean) => void = () => undefined;
        const promise = new Promise<boolean>((resolve) => {
          settle = resolve;
        }).finally(() => {
          closeAsk.current = null;
        });
        closeAsk.current = { promise, settle };
        setLeaveAction(() => () => settle(true));
        return promise;
      }
      // Autosave: write what is pending, and let the shell ask when it fails, stalls or edits remain unsaved.
      const open = [...buffers.current.values()];
      const result = await raceCloseSaves(open, flushAll(open));
      if (result === true) return true;
      setMessage("The window stayed open because deck changes are not saved yet.");
      return "unsaved";
    });
    return () => {
      mounted.current = false;
      closeAsk.current?.settle(false);
      window.removeEventListener("beforeunload", beforeUnload);
      // Leaving the screen while the last autosave flushes replaces the handler until it settles (#1682).
      const open = [...buffers.current.values()];
      const finalFlush = flushAll(open);
      const stopCloseRequests = onDesktopCloseRequest(() => raceCloseSaves(open, finalFlush));
      void finalFlush.then(() => stopCloseRequests());
    };
  }, []);
  useEffect(() => {
    if (!deckId || !directoryLoaded.current) void reloadDirectory();
    if (deckId) void loadDeck(deckId);
    return () => {
      deckRequest.current?.abort();
      historyController.current?.abort();
      historyController.current = null;
      void Promise.all([...buffers.current.values()].map((buffer) => buffer.flush()));
    };
  }, [deckId, loadDeck, reloadDirectory]);
  useEffect(
    () => () => {
      directoryRequest.current?.abort();
    },
    [],
  );
  const indexCatalogFacts = (document: DeckDocument, parsed: DeckEntryCatalogFactsResponse) => {
    if (document.version.versionId !== parsed.versionId || indexedFacts.current === parsed) return;
    deckFactsIndex.current = indexDeckFacts(
      document.deckId,
      document.version.entries,
      parsed.facts,
      deckFactsIndex.current,
    );
    indexedFacts.current = parsed;
  };
  useEffect(() => {
    if (!deckId || !factsVersionId) return;
    if (catalogFactsDeckId.current !== deckId) {
      catalogFactsDeckId.current = deckId;
      setCatalogFacts(null);
    }
    const controller = new AbortController();
    setCatalogFactsFailed(false);
    void readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(factsVersionId)}/facts`, {
      signal: controller.signal,
    })
      .then((body) => {
        if (controller.signal.aborted) return;
        const parsed = parseWire(deckEntryCatalogFactsResponseSchema, body);
        if (parsed.versionId !== factsVersionId)
          throw new Error("The service returned facts for another saved version.");
        setCatalogFacts(parsed);
      })
      .catch((error) => {
        if (!controller.signal.aborted && (error as Error).name !== "AbortError") {
          setCatalogFactsFailed(true);
          setMessage(`Card facts unavailable: ${(error as Error).message}`);
        }
      });
    return () => controller.abort();
  }, [deckId, factsVersionId, factsReviewKey]);
  useEffect(() => {
    if (displayedDocument?.deckId === deckId && deckId)
      onDeckEntriesLoaded?.(
        deckId,
        deckCardNavigationEntries(displayedDocument).map((item) => ({
          ...item,
          editable: editsAllowed,
        })),
      );
  }, [deckId, displayedDocument, editsAllowed, onDeckEntriesLoaded]);
  const readVersion = async (versionId: string) => {
    if (!deckId || !versionId) return;
    if (buffers.current.get(deckId)?.pending) return;
    deckRequest.current?.abort();
    const controller = new AbortController();
    deckRequest.current = controller;
    try {
      const body = parseWire(
        deckDocumentResponseSchema,
        await readApiJson(`/api/decks/${encodeURIComponent(deckId)}/versions/${encodeURIComponent(versionId)}`, {
          signal: controller.signal,
        }),
      );
      if (controller.signal.aborted) return;
      setDisplayedDocument(body.document);
      setViewedVersionId(body.document.version.versionId);
    } catch (error) {
      if (!controller.signal.aborted) setMessage((error as Error).message);
    }
  };

  const decksScreen = useRef<HTMLElement>(null);
  const permanentlyDeleteDeck = async (deck: DeletableDeck) => {
    if (deletingDeck.current || constructionPending.current || buffers.current.get(deck.deckId)?.pending) return;
    deletingDeck.current = true;
    try {
      const token = writeToken || (await requestWriteToken());
      if (!token) {
        setMessage(SERVICE_DOWN_MESSAGE);
        return;
      }
      // A deck in the collection has to be disassembled first; anything else just asks once.
      const probe = await probeDeckDeletion(deck);
      if ("error" in probe) {
        setMessage(probe.error);
        return;
      }
      setDeleteFlow({ deck, ...probe });
    } finally {
      deletingDeck.current = false;
    }
  };
  const deleteDeckNow = async (deck: DeletableDeck) => {
    if (deletingDeck.current || constructionPending.current || buffers.current.get(deck.deckId)?.pending) return;
    deletingDeck.current = true;
    setDeletingDeckId(deck.deckId);
    const token = writeToken || (await requestWriteToken());
    if (!token) {
      deletingDeck.current = false;
      setDeletingDeckId("");
      setMessage(SERVICE_DOWN_MESSAGE);
      return;
    }
    const current = activeDocument?.deckId === deck.deckId ? activeDocument : null;
    let review = current ? deckReview : directoryReview;
    let expectedVersionId = current?.version.versionId ?? deck.versionId;
    try {
      // Disassembling just changed the saved collection state, so bind to the deck as it is now.
      try {
        const fresh = (await readApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}`)) as {
          document?: { version?: { versionId?: string } };
          catalogReview?: typeof review;
        };
        if (fresh.document?.version?.versionId) expectedVersionId = fresh.document.version.versionId as never;
        if (fresh.catalogReview) review = fresh.catalogReview;
      } catch {
        /* Fall back to the loaded binding; the guarded delete refuses anything stale. */
      }
      await writeApiJson(`/api/decks/${encodeURIComponent(deck.deckId)}`, {
        method: "DELETE",
        body: {
          expectedActiveVersionId: expectedVersionId,
          ...(review ? { expectedCatalogReview: review } : {}),
        },
        writeToken: token,
      });
      deckRequest.current?.abort();
      setActiveDocument((current) => (current?.deckId === deck.deckId ? null : current));
      setDisplayedDocument((current) => (current?.deckId === deck.deckId ? null : current));
      try {
        window.localStorage.removeItem(deckArtKey(deck.deckId));
      } catch {
        /* Presentation metadata cannot undo a successful database deletion. */
      }
      setDecks((items) => items.filter((item) => item.deckId !== deck.deckId));
      setLeftSaveFailures((items) => items.filter((item) => item.deckId !== deck.deckId));
      // The deleted deck's menu button held focus; land on the Decks screen instead of <body>.
      window.requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) {
          decksScreen.current?.focus({ preventScroll: true });
        }
      });
      if (deckId === deck.deckId) onBackToDecks?.();
      void reloadDirectory();
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      deletingDeck.current = false;
      setDeletingDeckId("");
    }
  };

  const duplicatingDeck = useRef(false);
  const duplicateDeck = async (targetDeckId: string) => {
    if (duplicatingDeck.current) return;
    duplicatingDeck.current = true;
    try {
      const token = writeToken || (await requestWriteToken());
      if (!token) {
        setMessage(SERVICE_DOWN_MESSAGE);
        return;
      }
      const review = targetDeckId === deckId ? (deckReview ?? directoryReview) : directoryReview;
      try {
        const copy = parseWire(
          deckDocumentResponseSchema,
          await writeApiJson(`/api/decks/${encodeURIComponent(targetDeckId)}/duplicate`, {
            method: "POST",
            body: { ...(review ? { expectedCatalogReview: review } : {}) },
            writeToken: token,
          }),
        );
        await reloadDirectory();
        showEditorNotice(`Made “${copy.document.version.title}”.`);
      } catch (error) {
        setMessage((error as Error).message);
      }
    } finally {
      duplicatingDeck.current = false;
    }
  };

  const showImportedDeck = async (body: DeckDocumentResponse, target: DeckSummary | undefined) => {
    onSaved?.();
    // Optional initial-art selection never holds back a successfully created
    // usable deck; it resolves exact printing/face presentation metadata after
    // the deck is already visible and a failure leaves art explicitly absent.
    if (!target) {
      const firstExactPrinting = exactDeckArtPrintingIds(body.document)[0];
      if (firstExactPrinting) {
        void (async () => {
          try {
            const options = await fetchArtOptions(firstExactPrinting);
            if (options[0])
              window.localStorage.setItem(
                deckArtKey(body.document.deckId),
                JSON.stringify({ printingId: options[0].printingId, faceIndex: options[0].faceIndex }),
              );
          } catch {
            /* Art is optional; the imported canonical deck remains successful and lossless. */
          }
        })();
      }
    }
    if (target) {
      const sameDeck = target.deckId === deckId;
      if (sameDeck) {
        // The import writes its own revision, so the session buffer and any kept draft are stale.
        buffers.current.get(target.deckId)?.abandon();
        buffers.current.delete(target.deckId);
        setDraftDocument(null);
        setSaveState("idle");
        setSaveFailure("");
        const before = savedDocument ?? activeDocument;
        if (before) {
          setEditSteps((current) => ({
            undo: [
              ...current.undo,
              { kind: "document", label: "Imported cards into the deck.", before, after: body.document },
            ],
            redo: [],
          }));
        }
        scheduleUndoClose();
        setDeckReview(body.catalogReview);
        setActiveDocument(body.document);
        setDisplayedDocument(body.document);
        setViewedVersionId(body.document.version.versionId);
        setUndoToast("Imported cards into the deck.");
      }
      setDecks((current) =>
        current.map((deck) =>
          deck.deckId === target.deckId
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
      if (sameDeck) {
        void loadHistory(target.deckId);
      } else {
        void reloadDirectory();
      }
    } else {
      await Promise.all([reloadDirectory(), loadDeck(body.document.deckId)]);
      onOpenDeck?.(body.document.deckId);
    }
  };
  const canImportInto = (targetDeckId: string) => {
    if (targetDeckId && (targetDeckId !== deckId || !buildEditsAllowedRef.current)) return false;
    if (!buffers.current.get(targetDeckId)?.pending) return true;
    setMessage("Wait for deck changes to finish saving before importing.");
    return false;
  };

  const exportManaBoxText = async () => {
    if (!activeDocument || exportPending.current) return;
    const target = activeDocument.deckId;
    exportPending.current = true;
    try {
      if (!(await (buffers.current.get(target)?.flush() ?? Promise.resolve(true)))) return;
      if (mounted.current && activeRoute.current === target) {
        setExportOpen(true);
      }
    } catch (error) {
      setMessage((error as Error).message);
    } finally {
      exportPending.current = false;
    }
  };

  // Facts can arrive before their document. Index them in this render so the
  // presentation memo reads the index; a ref write after paint would leave the
  // memo's earlier empty map in place until something else changed.
  if (savedDisplayedDocument && catalogFacts) indexCatalogFacts(savedDisplayedDocument, catalogFacts);

  return {
    activeDocument,
    activeRoute,
    backHadFocus,
    backToDecksButton,
    bufferedPending,
    buffers,
    draftUnsaved,
    editBlocked,
    guardLeave,
    leaveAction,
    setLeaveAction,
    buildEditsAllowed,
    buildEditsAllowedRef,
    buildMode,
    buildReviewOpen,
    buildSort,
    buildGroup,
    buildView,
    canImportInto,
    catalogFacts,
    catalogFactsDeckId,
    catalogFactsFailed,
    closeUndoWindow,
    collection,
    collectionActive,
    collectionMode,
    collectionSettings,
    commanderButton,
    commanderFocusPending,
    comparisonOpen,
    constructionBusy,
    constructionCollectionOnly,
    constructionPending,
    constructionTarget,
    contextMenu,
    createDeckOpen,
    deckCardView,
    deckContextMenu,
    deckDirection,
    deckEditsReady,
    deckFactsIndex,
    deckFilterField,
    deckFilterValue,
    deckGroup,
    deckRequest,
    deckReview,
    deckSort,
    deckStatus,
    decks,
    decksScreen,
    deleteDeckNow,
    deleteFlow,
    deletingDeck,
    duplicateDeck,
    deletingDeckId,
    directoryReview,
    directSave,
    displayedDocument,
    earlierVersion,
    editsAllowed,
    editsAllowedRef,
    editSteps,
    editorNotice,
    expireUndoWindow,
    exportManaBoxText,
    exportOpen,
    getConstructionDocument,
    importer,
    libraryFilters,
    leftSaveFailures,
    loadDeck,
    loadHistory,
    historyState,
    message,
    mounted,
    openCreateDeck,
    openLibraryDeck,
    organizationOpen,
    permanentlyDeleteDeck,
    physicalStatus,
    printingEntry,
    readVersion,
    registrationRequest,
    reloadDirectory,
    saveFailure,
    saveState,
    savedDisplayedDocument,
    savedDocument,
    savedNotice,
    scheduleUndoClose,
    setActiveDocument,
    setBuildMode,
    setBuildReviewOpen,
    setBuildSort,
    setBuildGroup,
    setBuildView,
    setCollectionMode,
    setCollectionSettings,
    setComparisonOpen,
    setConstructionBusy,
    setConstructionCollectionOnly,
    setConstructionTarget,
    setContextMenu,
    setCreateDeckOpen,
    setDeckCardView,
    setDeckContextMenu,
    setDeckDirection,
    setDeckFilterField,
    setDeckFilterValue,
    setDeckGroup,
    setDeckReview,
    setDeckSort,
    setDecks,
    setDeleteFlow,
    setDisplayedDocument,
    setDraftDocument,
    setEditSteps,
    setEditorNotice,
    setExportOpen,
    setLibraryFilters,
    setLeftSaveFailures,
    setMessage,
    setOrganizationOpen,
    setPhysicalStatus,
    setPrintingEntry,
    setRegistrationRequest,
    setSaveFailure,
    setSaveState,
    setTitleDraft,
    setTitleEditing,
    setTitleError,
    setTitleSaving,
    setUnavailableEntryArt,
    setUndoBusy,
    setUndoToast,
    setValidationReportTarget,
    setViewedVersionId,
    showCreatedDeck,
    showDeckRefresh,
    showEditorNotice,
    showImportedDeck,
    status,
    titleDraft,
    titleEditing,
    titleError,
    titleInput,
    titlePencil,
    titleSavePending,
    titleSaving,
    unavailableEntryArt,
    undoBusy,
    undoToast,
    undoWindowRestart,
    validationReportTarget,
    versions,
    viewedVersionId,
  };
}

export type DeckSession = ReturnType<typeof useDeckSession>;
