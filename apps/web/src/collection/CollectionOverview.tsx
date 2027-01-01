import {
  type CollectionLocationOverview,
  collectionLocationOverviewSchema,
  type DeckSummary,
  deckListResponseSchema,
  namedCollectionOverviewSchema,
} from "@mtg-tool/shared";
import { type DragEvent as ReactDragEvent, useCallback, useEffect, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson } from "../api/client.js";
import { DeckBoxMenu } from "../decks/deck-box-menu.js";
import { DeckDisassembleFlow } from "../decks/deck-disassemble-flow.js";
import { DeckTileBody } from "../decks/deck-tile.js";
import { DeckTextExportDialog } from "../decks/text-export.js";
import { collectionDeckHash, collectionMainHash, namedCollectionHash } from "../navigation.js";
import { binderColor } from "../shared/binder-color.js";
import { carryOverBinderPresentations, loadBinderPresentation } from "../shared/binder-presentation.js";
import { cardCropClass } from "../shared/card-crop.js";
import { ContextMenu, type ContextMenuAction, useWorkableAreaContextMenu } from "../shared/context-menu.js";
import { formatMoney } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import type { CollectionReview } from "../shared/types.js";
import { BinderBoxMenu } from "./binder-box-menu.js";
import { BinderDialog } from "./binder-dialog.js";
import { binderDeleteReadiness, useBinderLifecycle } from "./binder-lifecycle.js";
import {
  loadCollectionDisplayPreferences,
  resetCollectionDisplayPreferences,
  saveCollectionDisplayPreferences,
} from "./collection-display-preferences.js";
import { downloadBinderCsv, EXPORT_TOAST_TIMEOUT_MS } from "./collection-export-download.js";
import {
  CollectionImportPanel,
  type DroppedImportFailure,
  type DroppedImportFile,
  type ImportBusyState,
  type ImportSuccessNotice,
} from "./collection-import-panel.js";
import type { MergeTarget } from "./collection-merge-dialog.js";
import { CollectionOverviewBox } from "./collection-overview-box.js";
import { CollectionOptionsMenu, type CollectionOverviewCommand } from "./collection-overview-menu.js";
import type { RetirementTarget } from "./collection-retirement-controller.js";
import "./collection-overview-status.css";

type NamedSummary = {
  collectionId: string;
  displayName: string;
  accentColor: string | null;
  coverImage: string | null;
  coverTypeLine?: string | null;
  kind: "import" | "manual";
  activeSnapshotId: string | null;
  totalLots: number;
  totalQuantity: number;
  currentValue:
    | { state: "known"; amount: string; currency: string; pricedLots: number; pricedQuantity: number }
    | { state: "unknown"; reason: string; pricedLots: number; pricedQuantity: number };
};

type OverviewState = "loading" | "ready" | "empty" | "unavailable" | "error";

type RegisteredDeck = Extract<
  Extract<CollectionLocationOverview, { state: "available" }>["locations"][number],
  { kind: "registered-deck" }
>;

const IMPORT_REGION_ID = "collection-import-region";

function sourcedValueDescription(value: NamedSummary["currentValue"], totalQuantity: number): string {
  const coverage = `${value.pricedQuantity.toLocaleString()} of ${totalQuantity.toLocaleString()} cards priced`;
  return value.state === "known"
    ? `${formatMoney(value.amount, value.currency)} current sourced value (${coverage})`
    : `current sourced value unavailable (${coverage})`;
}

function collectionDescription(
  collection: NamedSummary,
  binderQuantity: number | undefined,
  hideValues: boolean,
): string {
  const available =
    binderQuantity === undefined ? "" : ` ${binderQuantity.toLocaleString()} current copies available in this binder.`;
  const value = hideValues ? "" : ` ${sourcedValueDescription(collection.currentValue, collection.totalQuantity)}.`;
  return `${collection.displayName}: ${collection.totalQuantity.toLocaleString()} owned cards in the original source.${value}${available}`;
}

/**
 * Collection landing. When named metadata is available the public overview is
 * the single source of truth (its entries include the backfilled primary
 * collection), so no separate Main card is synthesized. The explicit legacy
 * Main entry is shown only for the genuinely metadata-absent old-store state,
 * never as a fallback for an error, a corrupt response or an unknown ID.
 */
export function CollectionOverview({
  active,
  serviceAvailable,
  writeToken,
  reloadSignal,
  onSelectMain,
  onSelectNamed,
  onImportApplied,
  onBinderRenamed,
  onSaved,
  onCollectionChanged,
  retirementPending,
  onRequestMerge,
  onRequestCardMerge,
  onRequestPriceReset,
  onRequestRetire,
  focusImport,
  locationView,
  onSelectLocationView,
}: {
  /** True only while the overview, not a scoped collection, is visible. */
  active: boolean;
  serviceAvailable: boolean;
  writeToken: string;
  /** Bumped after an import or rename so the overview re-reads its own summaries. */
  reloadSignal: number;
  onSelectMain: () => void;
  onSelectNamed: (collectionId: string) => void;
  /** Refreshes this overview and app-wide export targets after a real import. */
  onImportApplied: () => void;
  onSaved?: () => void;
  /** A label-only change: open screens and export targets patch the name without a re-read. */
  onBinderRenamed?: (collectionId: string, displayName: string) => void;
  onCollectionChanged: () => void;
  /** True while the global retirement controller owns a dispatched write. */
  retirementPending: boolean;
  onRequestMerge?: (target: MergeTarget) => void;
  onRequestCardMerge?: (target: MergeTarget) => void;
  onRequestPriceReset?: (target: MergeTarget) => void;
  onRequestRetire: (target: RetirementTarget) => void;
  /** Compatibility #collection/new reveals and focuses the overview import box. */
  focusImport: boolean;
  /** URL-backed Binders/Decks sub-view, so reloads and deep links keep the tab. */
  locationView: "binders" | "decks";
  onSelectLocationView: (view: "binders" | "decks") => void;
}) {
  const [named, setNamed] = useState<NamedSummary[]>([]);
  const bindersList = useRef<HTMLElement>(null);
  // A just-created binder stays on the list; focus moves to its tile once the
  // refreshed summaries include it (ManaBox's touch-first list has no focus).
  const focusCreatedBinder = useRef<string | null>(null);
  // Bumped by the current read that refreshed the summaries; the effect below
  // focuses the new tile only after that commit has rendered it.
  const [focusRevision, setFocusRevision] = useState(0);
  const [state, setState] = useState<OverviewState>("loading");
  const [message, setMessage] = useState("");
  const [physical, setPhysical] = useState<Extract<CollectionLocationOverview, { state: "available" }>>();
  const [physicalError, setPhysicalError] = useState(""),
    [physicalAttempt, setPhysicalAttempt] = useState(0);
  const [physicalLoading, setPhysicalLoading] = useState(false);
  const [physicalSettled, setPhysicalSettled] = useState(false);
  const [deckTiles, setDeckTiles] = useState<Record<string, DeckSummary>>({});
  const deckTileRequest = useRef<AbortController | null>(null);
  const [main, setMain] = useState<CollectionReview | null>(null);
  const [mainState, setMainState] = useState<"idle" | "loading" | "ready" | "error">("idle");
  const request = useRef<AbortController | null>(null);
  const physicalRequest = useRef<AbortController | null>(null);
  const mainRequest = useRef<AbortController | null>(null);
  const activeRef = useRef(active);
  const namedLoaded = useRef(false);
  const physicalLoaded = useRef(false);
  const dirty = useRef(false);
  const physicalDirty = useRef(false);
  const observedSignal = useRef(reloadSignal);
  const observedPhysicalAttempt = useRef(physicalAttempt);
  const observedService = useRef(serviceAvailable);
  const wasActive = useRef(active);
  // The import panel stays mounted while collapsed so its file, draft, review
  // and warning consent survive. Leaving the overview collapses it; returning
  // does not reopen it unless the route asks for the import overlay.
  const [importExpanded, setImportExpanded] = useState(focusImport);
  const [importBusy, setImportBusy] = useState<ImportBusyState>("idle");
  const [importSuccess, setImportSuccess] = useState<ImportSuccessNotice | null>(null);
  const [importFinished, setImportFinished] = useState(false);
  const [droppedFile, setDroppedFile] = useState<DroppedImportFile | null>(null);
  const [droppedFailure, setDroppedFailure] = useState<DroppedImportFailure | null>(null);
  const droppedFileToken = useRef(0);
  const droppedFailureToken = useRef(0);
  const [displayPreferences, setDisplayPreferences] = useState(loadCollectionDisplayPreferences);
  const menuAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [editTarget, setEditTarget] = useState<{
    collectionId: string;
    displayName: string;
    accentColor: string | null;
    coverImage: string | null;
    coverTypeLine?: string | null;
  } | null>(null);
  const [contextMenu, setContextMenu] = useState<
    | { kind: "empty"; x: number; y: number }
    | { kind: "binder"; collection: NamedSummary; x: number; y: number }
    | {
        kind: "deck";
        deck: RegisteredDeck;
        x: number;
        y: number;
        anchor?: { top: number; right: number; bottom: number };
        focusLast?: boolean;
      }
    | null
  >(null);
  const pageRef = useRef<HTMLElement | null>(null);
  const menuReturnFocus = useRef<HTMLElement | null>(null);
  const menuCommandToken = useRef(0);
  const [menuCommand, setMenuCommand] = useState<CollectionOverviewCommand | null>(null);
  const [exportDeck, setExportDeck] = useState<DeckSummary | null>(null);
  const [disassembleDeck, setDisassembleDeck] = useState<RegisteredDeck | null>(null);
  const [menuNotice, setMenuNotice] = useState("");
  const [menuError, setMenuError] = useState("");
  // Export results use the shared bottom-right toast, not the page-top notice.
  const [exportNotice, setExportNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const binderLifecycle = useBinderLifecycle(
    contextMenu?.kind === "binder" ? contextMenu.collection.collectionId : "",
    contextMenu?.kind === "binder",
  );
  const menuExportRequest = useRef<AbortController | null>(null);
  const restoreImportFocus = useRef(false);
  const observedImportRequest = useRef(false);

  useEffect(() => {
    activeRef.current = active;
    // Leaving the overview must not leave its modal open inside a hidden,
    // inert region. The panel stays mounted, so the draft survives.
    if (!active) {
      setImportExpanded(false);
      setExportNotice(null);
      focusCreatedBinder.current = null;
    }
  }, [active]);

  useEffect(() => {
    if (exportNotice?.kind !== "success") return;
    const timer = window.setTimeout(() => setExportNotice(null), EXPORT_TOAST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [exportNotice]);

  // #collection/new asks the retained overview to open its import overlay.
  // Opening happens in this effect rather than during render so a route change
  // never leaves the sheet open for a screen that is not visible; a manual
  // close is respected until the route is left and requested again.
  useEffect(() => {
    if (!active || !focusImport) {
      observedImportRequest.current = false;
      return;
    }
    if (observedImportRequest.current) return;
    observedImportRequest.current = true;
    setImportExpanded(true);
  }, [active, focusImport]);

  const onImportBusyChange = useCallback((busy: ImportBusyState) => setImportBusy(busy), []);
  const clearDroppedFailure = useCallback(() => setDroppedFailure(null), []);
  const onImportSucceeded = useCallback((notice: ImportSuccessNotice) => {
    restoreImportFocus.current = true;
    // The binder itself is the success signal. Keep only genuine warnings and
    // announce completion for screen readers.
    setImportSuccess(notice.warningCount > 0 ? notice : null);
    setImportFinished(true);
    setImportExpanded(false);
  }, []);
  const onSaveDisplayPreferences = useCallback((hideOverviewValues: boolean) => {
    if (!saveCollectionDisplayPreferences({ hideOverviewValues })) return false;
    setDisplayPreferences({ hideOverviewValues });
    return true;
  }, []);
  const onResetDisplayPreferences = useCallback(() => {
    if (!resetCollectionDisplayPreferences()) return false;
    setDisplayPreferences({ hideOverviewValues: false });
    return true;
  }, []);

  const suspendReads = useCallback(() => {
    request.current?.abort();
    physicalRequest.current?.abort();
    mainRequest.current?.abort();
    // Aborted summary work is retried when reads can resume, including the
    // legacy Main aggregate that may have started after named metadata loaded.
    if (request.current || mainRequest.current) dirty.current = true;
    if (physicalRequest.current) physicalDirty.current = true;
    request.current = null;
    physicalRequest.current = null;
    mainRequest.current = null;
    setPhysicalLoading(false);
    setPhysicalError("");
  }, []);

  const loadPhysical = useCallback(async () => {
    if (!activeRef.current) {
      physicalDirty.current = true;
      return;
    }
    physicalDirty.current = false;
    physicalRequest.current?.abort();
    const controller = new AbortController();
    physicalRequest.current = controller;
    setPhysicalLoading(true);
    // The prior error stays visible (Retry busy) until this read settles, so a repeat failure is not mistaken for no-op.
    try {
      const raw = await readApiJson("/api/physical/locations", { signal: controller.signal });
      const data = parseWire(collectionLocationOverviewSchema, raw);
      if (controller.signal.aborted || physicalRequest.current !== controller) return;
      physicalLoaded.current = true;
      setPhysicalError("");
      if (data.state === "available") setPhysical(data);
      else {
        setPhysical(undefined);
        setPhysicalError("Current copy locations are unavailable. Original source holdings are shown separately.");
      }
    } catch (error) {
      if (controller.signal.aborted || physicalRequest.current !== controller) return;
      // Compatibility is explicit; corrupt/read failures never become a physical count.
      setPhysical(undefined);
      if (
        error instanceof ApiError &&
        (error.status === 404 ||
          (error.status === 503 && error.message === "This split-store operation is not available yet"))
      ) {
        physicalLoaded.current = true;
        setPhysicalError("");
        return;
      }
      setPhysicalError(
        error instanceof TypeError
          ? "Could not reach the local service."
          : error instanceof Error
            ? error.message
            : "Could not verify copy locations.",
      );
      // Do not keep a prior physical summary as current after a failed refresh;
      // retry on the next visible return.
      physicalDirty.current = true;
    } finally {
      if (physicalRequest.current === controller) {
        physicalRequest.current = null;
        setPhysicalLoading(false);
        setPhysicalSettled(true);
      }
    }
  }, []);

  const loadMain = useCallback(async () => {
    if (!activeRef.current) {
      dirty.current = true;
      return;
    }
    mainRequest.current?.abort();
    const controller = new AbortController();
    mainRequest.current = controller;
    setMainState("loading");
    try {
      const body = await readApiJson<CollectionReview>("/api/collection?offset=0&limit=1", {
        signal: controller.signal,
      });
      if (controller.signal.aborted || mainRequest.current !== controller) return;
      setMain(body);
      setMainState("ready");
    } catch (error) {
      if (controller.signal.aborted || mainRequest.current !== controller || (error as Error).name === "AbortError")
        return;
      setMainState("error");
      // An explicit failure is retried on the next visible return, not silently
      // treated as current legacy totals.
      dirty.current = true;
    } finally {
      if (mainRequest.current === controller) mainRequest.current = null;
    }
  }, []);

  const load = useCallback(async () => {
    if (!activeRef.current) {
      dirty.current = true;
      return;
    }
    dirty.current = false;
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    // Keep already-verified summaries visible during a refresh (with an
    // explicit updating status) instead of flashing the initial loading screen.
    setState((current) =>
      current === "ready" || current === "empty" || current === "unavailable" ? current : "loading",
    );
    setMessage("");
    try {
      const body = await readApiJson<unknown>("/api/collection/named/collections", { signal: controller.signal });
      const overview = parseWire(namedCollectionOverviewSchema, body);
      if (controller.signal.aborted || request.current !== controller) return;
      namedLoaded.current = true;
      if (overview.state === "unavailable") {
        // Only the genuinely metadata-absent old store gets the legacy Main entry.
        setNamed([]);
        setState("unavailable");
        void loadMain();
      } else {
        // The public list already contains the primary collection's stable
        // identity; do not add a second Main card or fetch its aggregates.
        mainRequest.current?.abort();
        mainRequest.current = null;
        const collections = await carryOverBinderPresentations(overview.collections, writeToken);
        if (controller.signal.aborted || request.current !== controller) return;
        setNamed(collections);
        setState(collections.length === 0 ? "empty" : "ready");
        setMain(null);
        setMainState("idle");
      }
      if (focusCreatedBinder.current !== null) setFocusRevision((current) => current + 1);
    } catch (error) {
      if (controller.signal.aborted || request.current !== controller || (error as Error).name === "AbortError") return;
      // Errors and corrupt responses never silently fall back to Main, and the
      // next visible return retries rather than reusing obsolete summaries.
      setState("error");
      setMessage((error as Error).message);
      dirty.current = true;
      // This read owned the request, so no refreshed tile is coming; a stale or
      // aborted read above leaves the pending focus for the current one.
      focusCreatedBinder.current = null;
    } finally {
      if (request.current === controller) {
        request.current = null;
      }
    }
  }, [loadMain, writeToken]);

  // One orchestration effect owns reads so the mounted-but-hidden overview
  // cannot duplicate requests. Named/legacy summaries stay cached until an
  // explicit invalidation, an error, or service recovery. Physical locations
  // are cheap to revalidate and are re-read once on every visible activation,
  // so acknowledged or uncertain external stock/deck changes cannot linger
  // even when a write path does not notify this view.
  useEffect(() => {
    const becameActive = active && !wasActive.current;
    wasActive.current = active;
    const serviceRecovered = serviceAvailable && !observedService.current;
    observedService.current = serviceAvailable;
    if (serviceRecovered) {
      // A local-service outage may have changed data while this view was unable
      // to read it; do not silently keep pre-outage summaries.
      dirty.current = true;
      physicalDirty.current = true;
    }
    if (!active || !serviceAvailable) {
      suspendReads();
      return;
    }
    const signalChanged = reloadSignal !== observedSignal.current;
    const physicalAttemptChanged = physicalAttempt !== observedPhysicalAttempt.current;
    observedSignal.current = reloadSignal;
    observedPhysicalAttempt.current = physicalAttempt;
    if (signalChanged) {
      dirty.current = true;
      physicalDirty.current = true;
    }
    if (physicalAttemptChanged) physicalDirty.current = true;
    // Warm returns keep named/legacy rows visible but never treat the previous
    // physical counts as freshly verified.
    if (becameActive) physicalDirty.current = true;
    if (!namedLoaded.current || dirty.current) void load();
    if (!physicalLoaded.current || physicalDirty.current) void loadPhysical();
  }, [active, serviceAvailable, reloadSignal, physicalAttempt, load, loadPhysical, suspendReads]);

  useEffect(
    () => () => {
      request.current?.abort();
      physicalRequest.current?.abort();
      mainRequest.current?.abort();
      menuExportRequest.current?.abort();
      deckTileRequest.current?.abort();
      request.current = null;
      physicalRequest.current = null;
      mainRequest.current = null;
      menuExportRequest.current = null;
      deckTileRequest.current = null;
    },
    [],
  );

  // Focus after the commit that rendered the refreshed list. A frame scheduled
  // before the state update can run before React renders the new tile; a frame
  // scheduled here also runs after the Create dialog's opener-restore frame.
  useEffect(() => {
    if (focusRevision === 0) return;
    const collectionId = focusCreatedBinder.current;
    if (!collectionId) return;
    const frame = window.requestAnimationFrame(() => {
      focusCreatedBinder.current = null;
      bindersList.current?.querySelector<HTMLAnchorElement>(`[data-collection-id="${collectionId}"] a`)?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [focusRevision]);

  const metadataAvailable = state === "ready" || state === "empty";
  // The disclosure and the panel use the same availability guard as before so a
  // loading, errored or corrupt overview never offers an import surface.
  const importAvailable = metadataAvailable || state === "unavailable";
  useEffect(() => {
    if (!active) {
      restoreImportFocus.current = false;
      return;
    }
    // A legacy refresh can briefly unmount the options anchor, and the child's
    // busy notification can settle after success. Restore focus only once the
    // real enabled anchor has returned, without stealing focus on another route.
    if (!restoreImportFocus.current || !importAvailable || importExpanded || importBusy !== "idle") return;
    const anchor = menuAnchorRef.current;
    if (anchor && !anchor.disabled) {
      anchor.focus();
      restoreImportFocus.current = false;
    }
  }, [active, importAvailable, importBusy, importExpanded]);
  const importPendingLabel =
    importBusy === "reading"
      ? "Reading…"
      : importBusy === "reviewing"
        ? "Checking…"
        : importBusy === "importing"
          ? "Importing…"
          : "";
  const toggleImport = () => {
    if (importExpanded) {
      // Never hide the panel while the guarded apply is still pending; the
      // write must remain visible and must not appear cancelled.
      if (importBusy !== "idle") return;
      setImportExpanded(false);
      window.requestAnimationFrame(() => menuAnchorRef.current?.focus());
      return;
    }
    setImportSuccess(null);
    setImportFinished(false);
    setImportExpanded(true);
  };
  const isFileDrag = (event: ReactDragEvent<HTMLElement>) => Array.from(event.dataTransfer.types).includes("Files");
  const isImportableCollectionFile = (file: File) => {
    const lowerName = file.name.toLocaleLowerCase("en-US");
    return (
      lowerName.endsWith(".csv") || lowerName.endsWith(".txt") || file.type === "text/csv" || file.type === "text/plain"
    );
  };
  // The sheet is a native dialog inside this section, so a drop on it bubbles
  // here. An open sheet reports its own refusal; a closed one reports on the page.
  const refuseCollectionDrop = (message: string) => {
    if (importExpanded && importAvailable) {
      setMenuError("");
      setMenuNotice("");
      setDroppedFailure({ message, token: (droppedFailureToken.current += 1) });
      return;
    }
    setMenuNotice("");
    setMenuError(message);
  };
  const onCollectionDragOver = (event: ReactDragEvent<HTMLElement>) => {
    // File drags are handled here (or by an open sheet); plain text drags keep
    // their native textarea behaviour.
    if (!isFileDrag(event)) return;
    event.preventDefault();
    // Keep the deck importer's window listener from claiming a Collections drop.
    event.stopPropagation();
    event.dataTransfer.dropEffect = "copy";
  };
  const onCollectionDrop = (event: ReactDragEvent<HTMLElement>) => {
    if (!active || !isFileDrag(event)) return;
    event.preventDefault();
    event.stopPropagation();
    const file = event.dataTransfer.files[0];
    if (!file) return;
    if (importBusy !== "idle") {
      refuseCollectionDrop("Wait for the current import to finish before dropping another file.");
      return;
    }
    if (!importAvailable) {
      refuseCollectionDrop("Import is not available until collections load.");
      return;
    }
    if (!isImportableCollectionFile(file)) {
      refuseCollectionDrop("Drop a TXT or CSV file to import a collection.");
      return;
    }
    // A drop is a new source, then OK validates it and opens the chooser. An
    // already-open sheet stays open and replaces its staged source.
    setMenuError("");
    setMenuNotice("");
    setDroppedFailure(null);
    setImportSuccess(null);
    setImportFinished(false);
    setImportExpanded(true);
    setDroppedFile({ file, token: (droppedFileToken.current += 1) });
  };
  const hasRegisteredDecks = physical?.locations.some((location) => location.kind === "registered-deck") ?? false;
  // A failed or unsupported copy-location read keeps the Decks tab available so
  // the user can return to its plain message instead of falling into a Binders dead end.
  const physicalUnavailable = physicalSettled && !physical;
  const visibleLocationView = locationView;
  const showLocationTabs = hasRegisteredDecks || physicalUnavailable;
  const decksPending = visibleLocationView === "decks" && !physicalSettled;
  // An available location list with no registered decks falls back to Binders;
  // replace the URL once it settles so a reload cannot reopen an empty tab.
  useEffect(() => {
    if (locationView === "decks" && physical && physicalSettled && !hasRegisteredDecks) onSelectLocationView("binders");
  }, [locationView, physical, physicalSettled, hasRegisteredDecks, onSelectLocationView]);
  const registeredDecks =
    physical?.locations.filter((location): location is RegisteredDeck => location.kind === "registered-deck") ?? [];
  const registeredDeckKey = registeredDecks.map((deck) => `${deck.id}:${deck.builtVersionId}`).join("|");
  // The registered list carries only the location facts; the deck summaries
  // supply the same current Decks-tab tile (they must look the same). The key
  // refreshes when a registered build changes, and re-entering the tab reads it
  // again, so the tile follows the deck's current head rather than old price data.
  const loadDeckTiles = useCallback(async () => {
    deckTileRequest.current?.abort();
    const controller = new AbortController();
    deckTileRequest.current = controller;
    try {
      const body = parseWire(deckListResponseSchema, await readApiJson("/api/decks", { signal: controller.signal }));
      if (controller.signal.aborted) return;
      setDeckTiles(Object.fromEntries(body.decks.map((deck) => [deck.deckId, deck])));
    } catch (error) {
      if (controller.signal.aborted || (error as Error).name === "AbortError") return;
      // Keep the last readable summaries through a transient service failure.
    } finally {
      if (deckTileRequest.current === controller) deckTileRequest.current = null;
    }
  }, []);
  useEffect(() => {
    if (!active || !serviceAvailable || visibleLocationView !== "decks" || !registeredDeckKey) return;
    void loadDeckTiles();
    return () => {
      deckTileRequest.current?.abort();
      deckTileRequest.current = null;
    };
  }, [active, serviceAvailable, visibleLocationView, registeredDeckKey, loadDeckTiles]);

  const closeContextMenu = (restoreFocus = true) => {
    // Return focus without scrolling, or the page scroll dismisses the next menu.
    if (restoreFocus) menuReturnFocus.current?.focus({ preventScroll: true });
    setContextMenu(null);
  };
  const openTileMenu = (
    kind: "binder" | "deck",
    target: NamedSummary | RegisteredDeck,
    element: HTMLElement,
    x: number,
    y: number,
  ) => {
    menuReturnFocus.current = element;
    // Focusing must not start the smooth page scroll that would dismiss the menu.
    element.focus({ preventScroll: true });
    setContextMenu(
      kind === "binder"
        ? { kind, collection: target as NamedSummary, x, y }
        : { kind, deck: target as RegisteredDeck, x, y },
    );
  };
  const openEmptyMenu = useCallback((x: number, y: number) => {
    menuReturnFocus.current = pageRef.current;
    pageRef.current?.focus({ preventScroll: true });
    setContextMenu({ kind: "empty", x, y });
  }, []);
  const openDeckMenuFromDots = (deck: RegisteredDeck, trigger: HTMLButtonElement, focusLast: boolean) => {
    if (contextMenu?.kind === "deck" && contextMenu.deck.id === deck.id) {
      closeContextMenu();
      return;
    }
    const { top, right, bottom } = trigger.getBoundingClientRect();
    menuReturnFocus.current = trigger;
    setContextMenu({ kind: "deck", deck, x: right, y: bottom, anchor: { top, right, bottom }, focusLast });
  };
  useWorkableAreaContextMenu(active ? openEmptyMenu : null, pageRef);
  const runMenuCommand = (id: CollectionOverviewCommand["id"]) => {
    menuCommandToken.current += 1;
    setMenuCommand({ id, token: menuCommandToken.current });
  };
  const consumeMenuCommand = useCallback((token: number) => {
    setMenuCommand((current) => (current?.token === token ? null : current));
  }, []);
  const exportBinder = async (collection: NamedSummary) => {
    menuExportRequest.current?.abort();
    const controller = new AbortController();
    menuExportRequest.current = controller;
    setMenuError("");
    setExportNotice(null);
    setMenuNotice(`Preparing ${collection.displayName} CSV…`);
    try {
      await downloadBinderCsv(collection.collectionId, collection.displayName, controller.signal);
      if (controller.signal.aborted) return;
      setMenuNotice("");
      setExportNotice({ kind: "success", text: `Downloaded ${collection.displayName} CSV.` });
    } catch (error) {
      if (controller.signal.aborted) return;
      setMenuNotice("");
      setExportNotice({
        kind: "error",
        text: error instanceof Error && error.message ? `Export failed: ${error.message}` : "Export failed.",
      });
    } finally {
      if (menuExportRequest.current === controller) menuExportRequest.current = null;
    }
  };
  const openDeckExport = async (deck: RegisteredDeck) => {
    setMenuError("");
    setMenuNotice("");
    try {
      const body = parseWire(deckListResponseSchema, await readApiJson<unknown>("/api/decks"));
      const summary = body.decks.find((candidate) => candidate.deckId === deck.id);
      if (!summary) throw new Error("This deck could not be found. Refresh the page and try again.");
      setExportDeck(summary);
    } catch (error) {
      setMenuError(error instanceof Error ? error.message : "The deck could not be opened.");
    }
  };
  const emptyMenuActions: ContextMenuAction[] = [
    {
      // Same label and toggle as the Collection options menu.
      label: importExpanded ? "Hide import" : "Import",
      disabled: !importAvailable || importBusy !== "idle",
      title: importBusy !== "idle" ? "Wait for the current import to finish." : undefined,
      onSelect: () => runMenuCommand("import"),
    },
    {
      label: "Export all collections",
      disabled: !metadataAvailable,
      title: metadataAvailable ? "Download every active binder as one CSV" : "Available after collections are set up",
      onSelect: () => runMenuCommand("export-all"),
    },
    {
      label: "New binder",
      disabled: !metadataAvailable,
      title: metadataAvailable ? undefined : "Available after collections are set up",
      onSelect: () => runMenuCommand("new-binder"),
    },
    {
      label: "Settings",
      // The settings dialog lives in the options menu, which mounts only once collections can load.
      disabled: !importAvailable,
      title: importAvailable ? undefined : "Available after collections load",
      onSelect: () => runMenuCommand("settings"),
    },
  ];
  const binderDelete = binderDeleteReadiness(binderLifecycle, writeToken, retirementPending);
  const binderMenuActions = (collection: NamedSummary): ContextMenuAction[] => [
    {
      label: "Edit",
      onSelect: () =>
        setEditTarget({
          collectionId: collection.collectionId,
          displayName: collection.displayName,
          accentColor: collection.accentColor,
          coverImage: collection.coverImage,
          coverTypeLine: collection.coverTypeLine,
        }),
    },
    { label: "Export", onSelect: () => void exportBinder(collection) },
    ...(onRequestMerge
      ? [
          {
            label: "Merge with",
            disabled: !writeToken || retirementPending,
            onSelect: () =>
              onRequestMerge({
                collectionId: collection.collectionId,
                displayName: collection.displayName,
                trigger: menuReturnFocus.current,
              }),
          },
        ]
      : []),
    ...(onRequestCardMerge
      ? [
          {
            label: "Merge cards",
            disabled: !writeToken || retirementPending,
            onSelect: () =>
              onRequestCardMerge({
                collectionId: collection.collectionId,
                displayName: collection.displayName,
                trigger: menuReturnFocus.current,
              }),
          },
        ]
      : []),
    ...(onRequestPriceReset
      ? [
          {
            label: "Reset paid prices",
            disabled: !writeToken || retirementPending,
            onSelect: () =>
              onRequestPriceReset({
                collectionId: collection.collectionId,
                displayName: collection.displayName,
                trigger: menuReturnFocus.current,
              }),
          },
        ]
      : []),
    {
      label: "Delete",
      danger: true,
      disabled: !binderDelete.ready,
      title: binderDelete.note || undefined,
      onSelect: () => {
        if (!binderDelete.ready || typeof binderLifecycle !== "object") return;
        onRequestRetire({
          collectionId: collection.collectionId,
          displayName: binderLifecycle.displayName,
          activeSnapshotId: binderLifecycle.activeSnapshotId,
          copyCount: collection.totalQuantity,
          deletion: binderLifecycle.deletion,
          trigger: menuReturnFocus.current,
        });
      },
    },
  ];
  const deckMenuActions = (deck: RegisteredDeck): ContextMenuAction[] => [
    { label: "Export", onSelect: () => void openDeckExport(deck) },
    { label: "Disassemble", danger: true, onSelect: () => setDisassembleDeck(deck) },
  ];

  return (
    <section
      ref={pageRef}
      tabIndex={-1}
      className="collection-page collection-overview browse-page"
      aria-labelledby="collection-overview-title"
      onDragOver={onCollectionDragOver}
      onDrop={onCollectionDrop}
    >
      <div className="collection-hero browse-hero">
        <div className="collection-hero-copy browse-hero-copy">
          <h1 className="collection-overview-visually-hidden" id="collection-overview-title">
            Your collections
          </h1>
          {importAvailable && (
            <CollectionOptionsMenu
              active={active}
              importAvailable={importAvailable}
              importExpanded={importExpanded}
              importBusy={importBusy}
              importPendingLabel={importPendingLabel}
              metadataAvailable={metadataAvailable}
              hideOverviewValues={displayPreferences.hideOverviewValues}
              binderCount={named.length}
              writeToken={writeToken}
              anchorRef={menuAnchorRef}
              onToggleImport={toggleImport}
              onSaveDisplayPreferences={onSaveDisplayPreferences}
              onResetDisplayPreferences={onResetDisplayPreferences}
              onCreated={(collectionId) => {
                onSaved?.();
                // Create lands on the binder list, like ManaBox; the refreshed
                // tile is the only landing point, never the new empty binder.
                focusCreatedBinder.current = collectionId;
                onCollectionChanged();
              }}
              command={menuCommand}
              onCommandHandled={consumeMenuCommand}
            />
          )}
        </div>
      </div>

      {menuNotice && (
        <p className="collection-options__notice" role="status">
          {menuNotice}
        </p>
      )}
      {menuError && (
        <p className="collection-options__notice" role="alert">
          {menuError}{" "}
          <button type="button" onClick={() => setMenuError("")}>
            Dismiss
          </button>
        </p>
      )}
      {exportNotice && (
        <div className="deck-message" role={exportNotice.kind === "error" ? "alert" : "status"}>
          <span>{exportNotice.text}</span>
          <button type="button" onClick={() => setExportNotice(null)}>
            Dismiss
          </button>
        </div>
      )}

      {importAvailable && (
        <div id={IMPORT_REGION_ID} className="collection-import-region" hidden={!importExpanded}>
          <CollectionImportPanel
            active={active}
            mode={state === "unavailable" ? "legacy" : "named"}
            writeToken={writeToken}
            serviceAvailable={serviceAvailable}
            destinations={named.map((collection) => ({
              collectionId: collection.collectionId,
              displayName: collection.displayName,
              accentColor: collection.accentColor,
              kind: collection.kind,
              totalQuantity: collection.totalQuantity,
            }))}
            invalidationSignal={reloadSignal}
            open={importExpanded}
            droppedFile={droppedFile}
            dropFailure={droppedFailure}
            onDropFailureHandled={clearDroppedFailure}
            onClose={toggleImport}
            onBusyChange={onImportBusyChange}
            onApplied={onImportApplied}
            onSucceeded={onImportSucceeded}
            onCollectionChanged={onCollectionChanged}
          />
        </div>
      )}

      {importFinished && !importExpanded && (
        <p className="collection-overview-visually-hidden" role="status">
          Import finished
        </p>
      )}

      {importSuccess && !importExpanded && importSuccess.warningCount > 0 && (
        <section className="collection-import-result" aria-label="Import warnings">
          <p role="status">
            <strong>
              {importSuccess.warningCount.toLocaleString()} {importSuccess.warningCount === 1 ? "warning" : "warnings"}{" "}
              from this import.
            </strong>
          </p>
          <details className="collection-import-result__warnings">
            <summary>
              Show {importSuccess.warningCount.toLocaleString()}{" "}
              {importSuccess.warningCount === 1 ? "warning" : "warnings"}
            </summary>
            <ul>
              {importSuccess.warnings.map((warning, index) => (
                <li key={`${warning.code}-${warning.rowNumber ?? "all"}-${index}`}>
                  {warning.rowNumber ? `Row ${warning.rowNumber.toLocaleString()}: ` : ""}
                  {warning.message}
                </li>
              ))}
            </ul>
            {importSuccess.warningCount > importSuccess.warnings.length && (
              <p>+{(importSuccess.warningCount - importSuccess.warnings.length).toLocaleString()} more.</p>
            )}
          </details>
          <button
            type="button"
            className="collection-import-result__dismiss"
            aria-label="Dismiss import warnings"
            onClick={() => setImportSuccess(null)}
          >
            <Icon name="close" />
          </button>
        </section>
      )}

      {state === "loading" && (
        <div className="loading" role="status">
          {serviceAvailable
            ? "Loading your collections…"
            : "Waiting for the local service. If it has stopped, start the app and reload this page."}
        </div>
      )}

      {state === "error" && (
        <div className="collection-empty collection-empty--filtered" role="alert">
          <h3>Could not load collections</h3>
          <p>Your collections could not be read. Try again in a moment.</p>
          <details className="error-details">
            <summary>Details</summary>
            <p>{message}</p>
          </details>
          <button type="button" className="secondary-button" onClick={() => void load()}>
            Retry
          </button>
        </div>
      )}

      {visibleLocationView === "binders" &&
        metadataAvailable &&
        named.some((collection) => collection.totalQuantity > 0) && (
          <CollectionOverviewBox
            binders={named}
            active={active && serviceAvailable}
            hideValues={displayPreferences.hideOverviewValues}
            onSelectNamed={onSelectNamed}
          />
        )}
      {physicalError && (
        <div role="alert" className="collection-overview-warning">
          <p>Copy counts unavailable. {physicalError}</p>
          <button
            type="button"
            aria-label={physicalLoading ? "Retrying copy locations" : "Retry copy locations"}
            aria-disabled={physicalLoading}
            onClick={() => {
              // aria-disabled (not disabled) keeps keyboard focus on the button while it retries.
              if (!physicalLoading) setPhysicalAttempt((value) => value + 1);
            }}
          >
            {physicalLoading ? "Retrying…" : "Retry"}
          </button>
        </div>
      )}
      {decksPending && state !== "loading" && (
        <p className="collection-overview-note" role="status">
          Loading registered decks…
        </p>
      )}
      {showLocationTabs && (
        <div className="page-tabs" role="group" aria-label="Collection locations">
          <button
            type="button"
            aria-pressed={visibleLocationView === "binders"}
            onClick={() => onSelectLocationView("binders")}
          >
            Binders
          </button>
          <button
            type="button"
            aria-pressed={visibleLocationView === "decks"}
            onClick={() => onSelectLocationView("decks")}
          >
            Decks
          </button>
        </div>
      )}
      {visibleLocationView === "decks" && physical && (
        <section aria-label="Registered decks" className="collection-overview-list">
          {physical.locations
            .filter((location) => location.kind === "registered-deck")
            .map((deck) => {
              const summary = deckTiles[deck.id];
              return (
                <div className="deck-tile-wrap" key={deck.id}>
                  <a
                    className="deck-tile collection-overview-deck-tile"
                    href={collectionDeckHash(deck.id)}
                    onContextMenu={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      openTileMenu("deck", deck, event.currentTarget, event.clientX, event.clientY);
                    }}
                    onKeyDown={(event) => {
                      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                      event.preventDefault();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
                      openTileMenu("deck", deck, event.currentTarget, rect.left + inset, rect.top + inset);
                    }}
                  >
                    {summary ? (
                      <DeckTileBody deck={summary} />
                    ) : (
                      <span className="deck-tile-copy">
                        <strong>
                          <span className="deck-tile-title">{deck.displayName}</span>
                        </strong>
                        <span>Commander deck</span>
                      </span>
                    )}
                  </a>
                  <DeckBoxMenu
                    title={deck.displayName}
                    menuId={`collection-deck-menu-${deck.id}`}
                    expanded={contextMenu?.kind === "deck" && contextMenu.deck.id === deck.id}
                    onOpen={(trigger, focusLast) => openDeckMenuFromDots(deck, trigger, focusLast)}
                  />
                </div>
              );
            })}
          {!physical.locations.some((location) => location.kind === "registered-deck") && (
            <div className="collection-empty">
              <h3>No registered decks yet</h3>
              <p>Planned decklists stay in Decks. A complete reviewed Build registers existing copies here.</p>
            </div>
          )}
        </section>
      )}

      {visibleLocationView === "decks" && physicalSettled && !physical && (
        <section aria-label="Registered decks" className="collection-overview-list">
          <div className="collection-empty">
            <h3>Registered decks are unavailable</h3>
            <p>Registered decks cannot be listed until copy locations can be read.</p>
          </div>
        </section>
      )}

      {visibleLocationView === "binders" && metadataAvailable && named.length > 0 && (
        <section className="collection-overview-list" aria-label="Collections" ref={bindersList} tabIndex={-1}>
          {named.map((collection) => {
            const binder = physical?.locations.find(
              (location) => location.kind === "binder" && location.id === collection.collectionId,
            );
            const binderQuantity = binder?.quantity;
            // The record is authority; a leftover browser value still paints the
            // tile until the one-time carry-over succeeds.
            const local = loadBinderPresentation(collection.collectionId);
            const cover = collection.coverImage ?? local?.image;
            const accent = collection.accentColor ?? local?.color;
            const nameId = `collection-overview-name-${collection.collectionId}`;
            return (
              <div
                className="collection-overview-box"
                data-collection-id={collection.collectionId}
                key={collection.collectionId}
              >
                <a
                  className={`collection-overview-entry collection-overview-entry--link collection-overview-entry--colored${
                    cover ? " collection-overview-entry--cover" : ""
                  }`}
                  style={{ ["--binder-color" as string]: binderColor(collection.collectionId, accent) }}
                  href={namedCollectionHash(collection.collectionId)}
                  aria-labelledby={nameId}
                  title={collectionDescription(collection, binderQuantity, displayPreferences.hideOverviewValues)}
                  onClick={(event) => {
                    if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
                    event.preventDefault();
                    onSelectNamed(collection.collectionId);
                  }}
                  onContextMenu={(event) => {
                    event.preventDefault();
                    event.stopPropagation();
                    openTileMenu("binder", collection, event.currentTarget, event.clientX, event.clientY);
                  }}
                  onKeyDown={(event) => {
                    if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
                    event.preventDefault();
                    const rect = event.currentTarget.getBoundingClientRect();
                    const inset = 12 * (event.currentTarget.currentCSSZoom ?? 1);
                    openTileMenu("binder", collection, event.currentTarget, rect.left + inset, rect.top + inset);
                  }}
                >
                  {cover && <BinderCover src={cover} typeLine={collection.coverTypeLine} />}
                  <h3 id={nameId}>{collection.displayName}</h3>
                  <CollectionTotals
                    totalQuantity={collection.totalQuantity}
                    value={collection.currentValue}
                    hideValue={displayPreferences.hideOverviewValues}
                  />
                </a>
                <BinderBoxMenu
                  collectionId={collection.collectionId}
                  displayName={collection.displayName}
                  copyCount={collection.totalQuantity}
                  writeToken={writeToken}
                  retirementPending={retirementPending}
                  onRequestMerge={onRequestMerge}
                  onRequestCardMerge={onRequestCardMerge}
                  onRequestPriceReset={onRequestPriceReset}
                  onEdit={() =>
                    setEditTarget({
                      collectionId: collection.collectionId,
                      displayName: collection.displayName,
                      accentColor: collection.accentColor,
                      coverImage: collection.coverImage,
                      coverTypeLine: collection.coverTypeLine,
                    })
                  }
                  onExport={() => void exportBinder(collection)}
                  onRequestRetire={onRequestRetire}
                />
              </div>
            );
          })}
        </section>
      )}
      {editTarget && (
        <BinderDialog
          key={editTarget.collectionId}
          writeToken={writeToken}
          editing={editTarget}
          onCancel={() => setEditTarget(null)}
          onSaved={(collectionId, displayName, presentation) => {
            onSaved?.();
            setNamed((current) =>
              current.map((collection) =>
                collection.collectionId === collectionId ? { ...collection, displayName, ...presentation } : collection,
              ),
            );
            // A rename/colour/image edit touches no stock, so no collection-wide
            // re-read (summaries, copy locations, open scopes) is needed.
            if (displayName !== editTarget.displayName) onBinderRenamed?.(collectionId, displayName);
            setEditTarget(null);
          }}
        />
      )}
      {visibleLocationView === "binders" && state === "empty" && (
        <div className="collection-empty collection-empty--centered">
          <h3>No binders yet</h3>
          <div className="collection-empty__actions">
            <button type="button" className="primary-button" onClick={() => runMenuCommand("new-binder")}>
              New binder
            </button>
            <button type="button" className="secondary-button" onClick={toggleImport}>
              Import your collection
            </button>
          </div>
        </div>
      )}

      {state === "unavailable" && (
        <section className="collection-overview-list" aria-label="Collections">
          <a
            className="collection-overview-entry collection-overview-entry--main collection-overview-entry--link"
            href={collectionMainHash()}
            aria-labelledby="collection-overview-main-name"
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onSelectMain();
            }}
          >
            <h3 id="collection-overview-main-name">Main collection</h3>
            {mainState === "ready" && main?.activeSnapshotId ? (
              <CollectionTotals
                totalQuantity={main.totalQuantity}
                value={main.currentValue}
                hideValue={displayPreferences.hideOverviewValues}
              />
            ) : (
              <p className="collection-overview-note">
                {mainState === "error"
                  ? "Totals unavailable"
                  : mainState === "ready"
                    ? "No collection has been applied yet"
                    : "Loading totals…"}
              </p>
            )}
          </a>
        </section>
      )}
      {contextMenu && (
        <ContextMenu
          id={contextMenu.kind === "deck" ? `collection-deck-menu-${contextMenu.deck.id}` : undefined}
          label={
            contextMenu.kind === "empty"
              ? "Collection actions"
              : contextMenu.kind === "binder"
                ? `${contextMenu.collection.displayName} actions`
                : `${contextMenu.deck.displayName} actions`
          }
          x={contextMenu.x}
          y={contextMenu.y}
          anchor={contextMenu.kind === "deck" ? contextMenu.anchor : undefined}
          focusLast={contextMenu.kind === "deck" ? contextMenu.focusLast : undefined}
          opener={contextMenu.kind === "deck" ? menuReturnFocus.current : undefined}
          actions={
            contextMenu.kind === "empty"
              ? emptyMenuActions
              : contextMenu.kind === "binder"
                ? binderMenuActions(contextMenu.collection)
                : deckMenuActions(contextMenu.deck)
          }
          onClose={closeContextMenu}
        />
      )}
      {exportDeck && (
        <DeckTextExportDialog
          deckId={exportDeck.deckId}
          versionId={exportDeck.versionId}
          title={exportDeck.title}
          onClose={() => setExportDeck(null)}
        />
      )}
      {disassembleDeck && (
        <DeckDisassembleFlow
          deck={{
            deckId: disassembleDeck.id,
            versionId: disassembleDeck.builtVersionId,
            title: disassembleDeck.displayName,
          }}
          writeToken={writeToken}
          onClose={() => setDisassembleDeck(null)}
          onDone={() => {
            setDisassembleDeck(null);
            onCollectionChanged();
            void loadPhysical();
          }}
          onError={(message) => {
            setDisassembleDeck(null);
            setMenuError(message);
          }}
        />
      )}
    </section>
  );
}

function BinderCover({ src, typeLine }: { src: string; typeLine?: string | null }) {
  const [failed, setFailed] = useState(false);
  if (failed) return null;
  const crop = cardCropClass(typeLine);
  return (
    <img
      className={crop ? `collection-overview-cover ${crop}` : "collection-overview-cover"}
      src={src}
      alt=""
      onError={() => setFailed(true)}
    />
  );
}

function CollectionTotals({
  totalQuantity,
  value,
  hideValue,
}: {
  totalQuantity: number;
  value:
    | { state: "known"; amount: string; currency: string; pricedQuantity: number }
    | { state: "unknown"; pricedQuantity: number };
  hideValue: boolean;
}) {
  const coverage = `${value.pricedQuantity.toLocaleString()} of ${totalQuantity.toLocaleString()} priced`;
  return (
    <div className="collection-overview-totals">
      <div className="collection-overview-summary">
        <span>{totalQuantity.toLocaleString()} Cards</span>
        {!hideValue && totalQuantity > 0 && (
          <>
            <span aria-hidden="true">|</span>
            <span
              aria-label="Current collection value"
              title={
                value.state === "known"
                  ? `Sourced value covers ${coverage}`
                  : `Current sourced value is unavailable; ${coverage}`
              }
            >
              {value.state === "known" ? formatMoney(value.amount, value.currency) : "Unknown"}
            </span>
          </>
        )}
      </div>
    </div>
  );
}
