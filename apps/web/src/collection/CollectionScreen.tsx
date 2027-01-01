import {
  type NamedCollectionLotBulkResponse,
  type NamedCollectionLotTransferResponse,
  type NamedCollectionOverviewBreakdown,
  type NamedCollectionSelectionLot,
  namedCollectionLotsResponseSchema,
  namedCollectionOverviewBreakdownSchema,
  namedCollectionRenameResponseSchema,
  namedCollectionUndoResponseSchema,
  planSearch,
  removeSearchSpan,
} from "@mtg-tool/shared";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { DeckSetIcon } from "../decks/deck-set-icon.js";
import { UNDO_WINDOW_MS } from "../decks/undo-window.js";
import { CollectionExportControls } from "../maintenance/collection-export-controls.js";
import { Icon } from "../shared/icons.js";
import { SortDirectionButton } from "../shared/sort-direction-button.js";
import { useSurfaceScroll } from "../scroll-restore.js";
import { LoadMore, useWholeRows } from "../shared/auto-load.js";
import { CardSizeSlider } from "../shared/card-size-slider.js";
import { ContextMenu } from "../shared/context-menu.js";
import { formatDate, formatMoney } from "../shared/formatting.js";
import { containFocus, focusFirstIn } from "../shared/modal-focus.js";
import { QuickOptions } from "../shared/quick-options.js";
import { BinderBoxMenu } from "./binder-box-menu.js";
import { BreakdownChange, CollectionBreakdown } from "./collection-breakdown.js";
import type { MergeTarget } from "./collection-merge-dialog.js";
import { ValueTrend } from "./value-trend.js";
import { BinderDialog } from "./binder-dialog.js";
import { EXPORT_TOAST_TIMEOUT_MS, downloadBinderCsv } from "./collection-export-download.js";
import {
  loadBinderGroupPrintings,
  loadBinderSort,
  loadCollectionDisplayPreferences,
  saveBinderGroupPrintings,
  saveBinderSort,
  type CollectionBinderSort,
} from "./collection-display-preferences.js";
import { CollectionCopiesDialog } from "./collection-copies-dialog.js";
import { CollectionLotTransferDialog, type LotTransferAction } from "./collection-lot-transfer-dialog.js";
import {
  cardCountText,
  CollectionLotBulkEditDialog,
  CollectionLotBulkRemoveDialog,
  CollectionLotBulkTransferDialog,
} from "./collection-lot-bulk-dialogs.js";
import { readOtherBinders } from "./binder-choice.js";
import { CollectionCard, CollectionImagePreview } from "./collection-presentation.js";
import "./collection-binder-breakdown.css";
import "./collection-selection.css";
import { AddToDeckAction, type AddToDeckActionHandle } from "../decks/add-to-deck.js";
import { notifyCollectionPublicationChanged } from "./collection-publication-signal.js";
import type { RetirementTarget } from "./collection-retirement-controller.js";
import { CollectionFilterPanel, collectionFilterChips } from "./filters.js";
import { SearchChipWarning, SearchChips } from "../shared/search-chips.js";
import { useBrowseHeights } from "../shared/use-browse-heights.js";
import { useSetHistory } from "../shared/set-history.js";
import "./collection-export.css";
import type {
  CollectionFilter,
  CollectionItem,
  CollectionReview,
  CollectionSearchMode,
  CollectionSetProgress,
  CollectionSetProgressPage,
  CollectionSetSort,
  CollectionSort,
  CollectionView,
  LoadState,
} from "../shared/types.js";

export type CollectionScreenScope = { kind: "main" } | { kind: "named"; collectionId: string; displayName?: string };

// Normalized detail page shared by the legacy Main alias and the scoped named
// read contracts; the two wire shapes differ only in provenance fields the
// explorer does not render.
type CollectionDetailPage = Omit<CollectionReview, "sourceNamespace" | "sourceKind"> & {
  displayName?: string;
  /** Present on the scoped named read; absent on the legacy Main alias. */
  collectionId?: string;
  kind?: "import" | "manual";
};

type Breakdown = Extract<NamedCollectionOverviewBreakdown, { state: "available" }>;

function scopeKeyOf(scope: CollectionScreenScope): string {
  return scope.kind === "named" ? `named-${scope.collectionId}` : scope.kind;
}

function binderSortKeyOf(scope: CollectionScreenScope): string {
  return scope.kind === "named" ? scope.collectionId : "all";
}

type SelectionLotIndex = {
  byLotId: ReadonlyMap<string, NamedCollectionSelectionLot>;
  byOracleId: ReadonlyMap<string, readonly NamedCollectionSelectionLot[]>;
};

function buildSelectionLotIndex(lots: readonly NamedCollectionSelectionLot[]): SelectionLotIndex {
  const byLotId = new Map<string, NamedCollectionSelectionLot>();
  const byOracleId = new Map<string, NamedCollectionSelectionLot[]>();
  for (const lot of lots) {
    byLotId.set(lot.lotId, lot);
    if (!lot.oracleId) continue;
    const group = byOracleId.get(lot.oracleId);
    if (group) group.push(lot);
    else byOracleId.set(lot.oracleId, [lot]);
  }
  return { byLotId, byOracleId };
}

function selectionLotsForItem(item: CollectionItem, index: SelectionLotIndex): readonly NamedCollectionSelectionLot[] {
  if (item.group && item.oracleId) return index.byOracleId.get(item.oracleId) ?? [];
  const lot = index.byLotId.get(item.lotId);
  return lot ? [lot] : [];
}

type BulkDialogState = {
  kind: "move" | "copy" | "edit" | "remove";
  trigger: HTMLElement | null;
  lots: NamedCollectionSelectionLot[];
  count: number;
  expectedActiveSnapshotId: string;
};

const COLLECTION_BATCH_SIZE = 60;

export function CollectionScreen({
  writeToken,
  serviceAvailable,
  browserOnline,
  collectionReloadSignal,
  renamedBinder = null,
  scope,
  active,
  entrySignal,
  routedLotId,
  onOpenLot,
  onReplaceLot,
  onCloseLot,
  onBackToCollections,
  onOverviewChanged,
  onBinderRenamed,
  onSaved,
  retirementPending,
  onRequestMerge,
  onRequestCardMerge,
  onRequestPriceReset,
  onRequestRetire,
}: {
  writeToken: string;
  serviceAvailable: boolean;
  browserOnline: boolean;
  /** Increments once per successful catalog refresh; this screen reloads its own data. */
  collectionReloadSignal: number;
  /** The latest label change from the binder dialog; patched in place, no re-read. */
  renamedBinder?: { collectionId: string; displayName: string } | null;
  /** Which physical collection this instance reads and writes. */
  scope: CollectionScreenScope;
  /** False while another collection screen is the visible one. */
  active: boolean;
  /** Increments only when the user opens this binder from the Collections list. */
  entrySignal: number;
  routedLotId?: string;
  onOpenLot: (lotId: string) => void;
  onReplaceLot: (lotId: string) => void;
  onCloseLot: () => void;
  onBackToCollections: () => void;
  /** Signals the overview that scoped metadata (such as a rename) changed. */
  onOverviewChanged: () => void;
  onSaved?: () => void;
  onBinderRenamed?: (collectionId: string, displayName: string) => void;
  /** True while the global retirement controller owns a dispatched write. */
  retirementPending: boolean;
  onRequestMerge?: (target: MergeTarget) => void;
  onRequestCardMerge?: (target: MergeTarget) => void;
  onRequestPriceReset?: (target: MergeTarget) => void;
  /** Opens the global confirmation with this page's exact reviewed values. */
  onRequestRetire: (target: RetirementTarget) => void;
}) {
  const scopeKey = scopeKeyOf(scope);
  const binderSortKey = binderSortKeyOf(scope);
  const idPrefix = `collection-${scopeKey}`;
  const breakdownPanelId = `${idPrefix}-breakdown`;
  const named = scope.kind === "named";
  const existingCollectionId = scope.kind === "named" ? scope.collectionId : undefined;
  const basePath = named
    ? `/api/collection/named/collections/${encodeURIComponent(scope.collectionId)}`
    : "/api/collection";
  const [collection, setCollection] = useState<CollectionDetailPage | null>(null);
  const [collectionState, setCollectionState] = useState<LoadState>("loading");
  const [breakdownOpen, setBreakdownOpen] = useState(false);
  const [breakdown, setBreakdown] = useState<Breakdown>();
  const [breakdownOwner, setBreakdownOwner] = useState("");
  const [breakdownFailed, setBreakdownFailed] = useState(false);
  const [breakdownLoading, setBreakdownLoading] = useState(false);
  const [breakdownBy, setBreakdownBy] = useState<"cards" | "value">("cards");
  const [breakdownAttempt, setBreakdownAttempt] = useState(0);
  const [renameOpen, setRenameOpen] = useState(false);
  const [editTarget, setEditTarget] = useState<{
    collectionId: string;
    displayName: string;
    accentColor: string | null;
    coverImage: string | null;
  } | null>(null);
  const [renameDraft, setRenameDraft] = useState("");
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState("");
  const [message, setMessage] = useState("");
  // Export and card action results use the shared bottom-right toast, not the page-top notice.
  const [exportNotice, setExportNotice] = useState<{ kind: "success" | "error"; text: string } | null>(null);
  const [cardMenu, setCardMenu] = useState<{ item: CollectionItem; trigger: HTMLElement; x: number; y: number } | null>(
    null,
  );
  const wishlistAction = useRef<AddToDeckActionHandle>(null);
  const wishlistCard = useRef<CollectionItem | null>(null);
  // null until the open menu knows whether another binder exists.
  const [hasOtherBinder, setHasOtherBinder] = useState<boolean | null>(null);
  const [transfer, setTransfer] = useState<{
    action: LotTransferAction;
    item: CollectionItem;
    trigger: HTMLElement;
    expectedActiveSnapshotId: string;
    fromCopies?: boolean;
  } | null>(null);
  const [copiesDialog, setCopiesDialog] = useState<{
    mode: "view" | LotTransferAction;
    item: CollectionItem;
    trigger: HTMLElement | null;
  } | null>(null);
  const [copiesPreview, setCopiesPreview] = useState<{ items: CollectionItem[]; lotId: string } | null>(null);
  const [loadingMore, setLoadingMore] = useState(false);
  const [loadMoreFailed, setLoadMoreFailed] = useState(false);
  const [collectionView, setCollectionView] = useState<CollectionView>("grid");
  const [collectionSearching, setCollectionSearching] = useState(false);
  const [collectionSearchMode, setCollectionSearchMode] = useState<CollectionSearchMode>("card");
  const [collectionQuery, setCollectionQuery] = useState("");
  const [appliedCollectionQuery, setAppliedCollectionQuery] = useState("");
  const [initialBinderSort] = useState<CollectionBinderSort>(() => loadBinderSort(binderSortKey));
  const [collectionSort, setCollectionSort] = useState<CollectionSort>(initialBinderSort.sort);
  const [collectionDirection, setCollectionDirection] = useState<"asc" | "desc">(initialBinderSort.direction);
  const [collectionGroupPrintings, setCollectionGroupPrintings] = useState(() =>
    loadBinderGroupPrintings(binderSortKey),
  );
  const [collectionFilters, setCollectionFilters] = useState<CollectionFilter[]>([]);
  const [collectionFilterOverlayOpen, setCollectionFilterOverlayOpen] = useState(false);
  const [collectionSets, setCollectionSets] = useState<CollectionSetProgressPage | null>(null);
  const [collectionSetState, setCollectionSetState] = useState<LoadState>("idle");
  const [collectionSetSort, setCollectionSetSort] = useState<CollectionSetSort>("release");
  const [collectionSetDirection, setCollectionSetDirection] = useState<"asc" | "desc">("desc");
  const [hideUnownedSets, setHideUnownedSets] = useState(false);
  const [selectedCollectionSet, setSelectedCollectionSet] = useState<CollectionSetProgress | null>(null);
  const [loadingMoreSets, setLoadingMoreSets] = useState(false);
  const [loadMoreSetsFailed, setLoadMoreSetsFailed] = useState(false);
  const [collectionPreviewIndex, setCollectionPreviewIndex] = useState<number | null>(null);
  const [routedLot, setRoutedLot] = useState<CollectionItem | null>(null);
  const [routedLotState, setRoutedLotState] = useState<LoadState>("idle");
  const [routedLotMessage, setRoutedLotMessage] = useState("");
  const collectionRequest = useRef<AbortController | null>(null);
  const screenRef = useRef<HTMLElement | null>(null);
  const collectionSnapshot = useRef<string | null>(null);
  const loadedRows = useRef(0);
  const cardList = useRef<HTMLDivElement | null>(null);
  const collectionSetList = useRef<HTMLDivElement | null>(null);
  const collectionFilterOverlay = useRef<HTMLDivElement | null>(null);
  const collectionFilterTrigger = useRef<HTMLButtonElement | null>(null);
  // The visible-screen flag captured by an async continuation is stale after an
  // await, so delayed rename focus rechecks this always-current ref instead.
  const activeRef = useRef(active);
  // The row to focus once the transferred collection has been drawn; cleared
  // only after focus lands or the user has moved focus elsewhere themselves.
  const pendingTransferFocus = useRef<{ lotId: string | undefined } | null>(null);
  const exportRequest = useRef<AbortController | null>(null);
  const renameRequest = useRef(0);
  // Synchronous in-flight guards: the busy state only re-renders a tick later,
  // so a rapid double submit could otherwise issue two writes.
  const renameSubmitting = useRef(false);
  const renameInput = useRef<HTMLInputElement | null>(null);
  const renameTrigger = useRef<HTMLButtonElement | null>(null);
  const setsRequest = useRef<AbortController | null>(null);
  const setsRequestId = useRef(0);
  const setsQueryKeyRef = useRef("");
  const [selecting, setSelecting] = useState(false);
  const [selectedLotIds, setSelectedLotIds] = useState<ReadonlySet<string>>(new Set());
  const [selectionLots, setSelectionLots] = useState<{
    state: "loading" | "ready" | "error";
    lots: NamedCollectionSelectionLot[];
    activeSnapshotId: string | null;
  }>({ state: "loading", lots: [], activeSnapshotId: null });
  const [selectionReloadKey, setSelectionReloadKey] = useState(0);
  const selectionRequest = useRef<AbortController | null>(null);
  const selectionRequestId = useRef(0);
  const lastPickedTile = useRef<string | null>(null);
  const selectToggle = useRef<HTMLButtonElement>(null);
  const selectBar = useRef<HTMLDivElement>(null);
  const [bulkDialog, setBulkDialog] = useState<BulkDialogState | null>(null);
  const [bulkUndo, setBulkUndo] = useState<{
    id: number;
    text: string;
    undo: NamedCollectionLotBulkResponse["undo"] | null;
  } | null>(null);
  const [bulkUndoBusy, setBulkUndoBusy] = useState(false);
  const bulkUndoSequence = useRef(0);
  const closeCollectionFilters = () => {
    setCollectionFilterOverlayOpen(false);
    window.requestAnimationFrame(() => collectionFilterTrigger.current?.focus());
  };
  // A retained screen can stay mounted while another collection is visible. Its
  // card/set reads and the single error notice they own are therefore tracked
  // explicitly: a hidden read may not publish a stale error, and a later
  // successful retry retracts only the notice it created.
  const collectionReadError = useRef("");
  const collectionSetsReadError = useRef("");
  const reloadPending = useRef(false);
  const wasActive = useRef(active);
  const lastEntrySignal = useRef(entrySignal);

  useEffect(() => {
    activeRef.current = active;
  }, [active]);

  useEffect(() => {
    pendingTransferFocus.current = null;
    setBreakdownOpen(false);
    setBreakdown(undefined);
    setBreakdownOwner("");
    setBreakdownFailed(false);
    setBreakdownLoading(false);
    setBreakdownBy("cards");
    setBreakdownAttempt(0);
  }, [scopeKey]);

  useLayoutEffect(() => {
    const pending = pendingTransferFocus.current;
    if (!pending || !activeRef.current || collectionState !== "ready" || collectionSearchMode !== "card") return;
    const activeElement = document.activeElement;
    const ownerDialog = activeElement?.closest("dialog");
    // Focus belongs to the page or a dialog that just closed, not to a control
    // the user chose while waiting for the new row.
    if (
      activeElement &&
      activeElement !== document.body &&
      !(ownerDialog instanceof HTMLDialogElement && !ownerDialog.open)
    ) {
      pendingTransferFocus.current = null;
      return;
    }
    const target = pending.lotId
      ? cardList.current?.querySelector<HTMLElement>(`[data-lot-id="${pending.lotId}"] .browse-tile-image`)
      : document.getElementById(`${idPrefix}-collection-search`);
    if (!target) return;
    target.focus({ preventScroll: true });
    pendingTransferFocus.current = null;
  }, [collection, collectionSearchMode, collectionState]);

  useEffect(() => {
    if (!collectionFilterOverlayOpen || !active) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeCollectionFilters();
    };
    window.addEventListener("keydown", onKeyDown);
    const frame = window.requestAnimationFrame(() => focusFirstIn(collectionFilterOverlay.current));
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.cancelAnimationFrame(frame);
    };
  }, [active, collectionFilterOverlayOpen]);

  // A hidden screen must not keep an active modal or steal keyboard focus, but
  // its explorer state (filters/sort/paging) survives tab switches, browser
  // Back/Forward and detail returns. A binder-list open resets search/sort below.
  useEffect(() => {
    if (active) return;
    setCollectionFilterOverlayOpen(false);
    setEditTarget(null);
    setCardMenu(null);
    setTransfer(null);
    setCopiesDialog(null);
    setCopiesPreview(null);
    setExportNotice(null);
    exportRequest.current?.abort();
    exportRequest.current = null;
  }, [active]);
  useEffect(
    () => () => {
      exportRequest.current?.abort();
      exportRequest.current = null;
    },
    [],
  );

  // A read error belongs to the visible surface that produced it. Retire the
  // notice when this retained scope hides; the next visible activation either
  // retries (when the read state is an error) or continues from fresh data.
  useEffect(() => {
    if (active) return;
    if (!collectionReadError.current && !collectionSetsReadError.current) return;
    const ownedErrors = [collectionReadError.current, collectionSetsReadError.current];
    collectionReadError.current = "";
    collectionSetsReadError.current = "";
    setMessage((current) => (ownedErrors.includes(current) ? "" : current));
  }, [active]);

  useEffect(() => {
    collectionSnapshot.current = collection?.activeSnapshotId ?? null;
    loadedRows.current = collection?.items.length ?? 0;
  }, [collection?.activeSnapshotId, collection?.items.length]);

  useEffect(() => {
    if (!cardMenu || !existingCollectionId) return;
    wishlistCard.current = cardMenu.item;
    const controller = new AbortController();
    setHasOtherBinder(null);
    readOtherBinders(existingCollectionId, controller.signal)
      .then((others) => {
        if (!controller.signal.aborted) setHasOtherBinder(others.length > 0);
      })
      // The dialog reads the binders again and reports its own failure.
      .catch(() => {});
    return () => controller.abort();
  }, [cardMenu, existingCollectionId]);

  // Debounce the collection search the same way Cards search does, so typing a
  // name does not fire a full inventory request per keystroke.
  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedCollectionQuery(collectionQuery), collectionQuery ? 180 : 0);
    return () => window.clearTimeout(timer);
  }, [collectionQuery]);

  useEffect(
    () => () => {
      collectionRequest.current?.abort();
      setsRequest.current?.abort();
      setsRequestId.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (exportNotice?.kind !== "success") return;
    const timer = window.setTimeout(() => setExportNotice(null), EXPORT_TOAST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [exportNotice]);

  const collectionListQuery = useMemo(() => {
    const params = new URLSearchParams({
      mode: collectionSearchMode,
      sort: collectionSort,
      direction: collectionDirection,
    });
    // Card search understands Scryfall-style syntax: the plain words stay the
    // name query and keyword terms become filters beside the panel's.
    const search = planSearch(appliedCollectionQuery);
    const requestFilters = [...collectionFilters, ...search.filters];
    if (search.nameQuery) params.set("q", search.nameQuery);
    if (selectedCollectionSet) params.set("setCode", selectedCollectionSet.setCode);
    if (requestFilters.length > 0) params.set("filters", JSON.stringify(requestFilters));
    return params.toString();
  }, [
    appliedCollectionQuery,
    collectionFilters,
    collectionSearchMode,
    collectionSort,
    collectionDirection,
    selectedCollectionSet,
  ]);

  // Changing binder, search, filter or set choice clears the selection; a
  // changed sort order only reloads the lots in the new order.
  const selectionScopeKey = JSON.stringify([
    basePath,
    collectionSearchMode,
    appliedCollectionQuery,
    collectionFilters,
    selectedCollectionSet?.setCode ?? null,
  ]);

  const loadCollection = useCallback(
    // `rows` keeps that many rows loaded when an already paged list is read again.
    async (offset = 0, rows = 0) => {
      collectionRequest.current?.abort();
      const controller = new AbortController();
      collectionRequest.current = controller;
      const append = offset > 0;
      setLoadingMore(offset > 0);
      setLoadMoreFailed(false);
      setCollectionSearching(true);
      try {
        const params = new URLSearchParams(collectionListQuery);
        params.set("offset", String(offset));
        params.set("limit", String(Math.max(COLLECTION_BATCH_SIZE, Math.min(rows, 300))));
        if (collectionGroupPrintings) params.set("group", "card");
        let body = await readApiJson<CollectionDetailPage | { error?: string }>(`${basePath}?${params}`, {
          signal: controller.signal,
        });
        if ("items" in body && offset > 0 && collectionSnapshot.current !== body.activeSnapshotId) {
          offset = 0;
          params.set("offset", "0");
          body = await readApiJson<CollectionDetailPage | { error?: string }>(`${basePath}?${params}`, {
            signal: controller.signal,
          });
        }
        if (!("items" in body)) {
          throw new Error("error" in body && body.error ? body.error : "Collection is unavailable.");
        }
        // The runtime collection identity must match the requested public UUID.
        // The legacy Main alias carries no collection ID; a scoped ID appearing
        // here means the response cannot be trusted for either export path.
        if (named && body.collectionId !== existingCollectionId) {
          throw new Error("The local service returned a collection that does not match the requested one.");
        }
        if (!named && body.collectionId !== undefined) {
          throw new Error("The local service returned a scoped collection for the legacy collection.");
        }
        while (body.items.length < Math.min(rows, body.matchingCards ?? body.matchingLots)) {
          params.set("offset", String(body.items.length));
          const next = await readApiJson<CollectionDetailPage>(`${basePath}?${params}`, { signal: controller.signal });
          if (next.activeSnapshotId !== body.activeSnapshotId || !next.items?.length) break;
          body = { ...body, items: [...body.items, ...next.items] };
        }
        if (controller.signal.aborted || collectionRequest.current !== controller) return;
        setCollection((current) => {
          if (offset > 0 && current && current.activeSnapshotId === body.activeSnapshotId) {
            const known = new Set(current.items.map((item) => item.lotId));
            return {
              ...body,
              items: [...current.items, ...body.items.filter((item) => !known.has(item.lotId))],
              offset: 0,
            };
          }
          return body;
        });
        const readError = collectionReadError.current;
        if (readError) {
          collectionReadError.current = "";
          setMessage((current) => (current === readError ? "" : current));
        }
        setLoadMoreFailed(false);
        setCollectionState("ready");
      } catch (error) {
        if (
          controller.signal.aborted ||
          collectionRequest.current !== controller ||
          (error as Error).name === "AbortError"
        )
          return;
        // The user is no longer looking at this retained scope. Publishing the
        // failure would make a retire/restore race look like a broken collection
        // when it is next opened, so defer the refresh to visible activation.
        if (!activeRef.current) {
          reloadPending.current = true;
          return;
        }
        const failure = (error as Error).message;
        collectionReadError.current = failure;
        if (append) setLoadMoreFailed(true);
        else setCollectionState("error");
        setMessage(failure);
      } finally {
        if (collectionRequest.current === controller) {
          collectionRequest.current = null;
          setLoadingMore(false);
          setCollectionSearching(false);
        }
      }
    },
    [basePath, collectionGroupPrintings, collectionListQuery, existingCollectionId, named],
  );

  useEffect(() => {
    if (serviceAvailable && collectionSearchMode === "card") void loadCollection();
  }, [collectionSearchMode, loadCollection, serviceAvailable]);

  useEffect(() => {
    if (!routedLotId) {
      setCollectionPreviewIndex(null);
      setRoutedLot(null);
      setRoutedLotState("idle");
      setRoutedLotMessage("");
      setCopiesPreview(null);
      return;
    }
    if (copiesPreview?.items.some((item) => item.lotId === routedLotId)) {
      setCollectionPreviewIndex(null);
      setRoutedLot(null);
      setRoutedLotState("ready");
      return;
    }
    const localIndex = collection?.items.findIndex((item) => item.lotId === routedLotId) ?? -1;
    if (localIndex >= 0) {
      setCollectionPreviewIndex(localIndex);
      setRoutedLot(null);
      setRoutedLotState("ready");
      return;
    }
    const controller = new AbortController();
    setCollectionPreviewIndex(null);
    setRoutedLot(null);
    setRoutedLotState("loading");
    setRoutedLotMessage("");
    readApiJson<{ item?: CollectionItem; collectionId?: string; error?: string }>(
      `${basePath}/lots/${encodeURIComponent(routedLotId)}`,
      { signal: controller.signal },
    )
      .then((body) => {
        if (!body.item) throw new Error(body.error ?? "Collection lot is unavailable.");
        if (named && body.collectionId !== existingCollectionId) {
          throw new Error("The local service returned a lot from a different collection.");
        }
        if (!named && body.collectionId !== undefined) {
          throw new Error("The local service returned a scoped lot for the legacy collection.");
        }
        return body.item;
      })
      .then((item) => {
        setRoutedLot(item);
        setRoutedLotState("ready");
      })
      .catch((error) => {
        if ((error as Error).name === "AbortError") return;
        setRoutedLotState("error");
        setRoutedLotMessage((error as Error).message);
      });
    return () => controller.abort();
  }, [basePath, collection?.items, copiesPreview, existingCollectionId, named, routedLotId]);

  const lastCopiesPreviewLot = useRef<string | null>(null);
  useEffect(() => {
    if (routedLotId && copiesPreview?.items.some((item) => item.lotId === routedLotId)) {
      lastCopiesPreviewLot.current = routedLotId;
      return;
    }
    if (routedLotId) return;
    const lotId = lastCopiesPreviewLot.current;
    if (!lotId) return;
    lastCopiesPreviewLot.current = null;
    if (!copiesDialog) return;
    window.requestAnimationFrame(() => {
      const row = document.querySelector<HTMLElement>(
        `.collection-copies-dialog [data-lot-id="${lotId}"] .browse-tile-image`,
      );
      if (row?.isConnected) row.focus({ preventScroll: true });
    });
  }, [copiesDialog, copiesPreview, routedLotId]);
  useEffect(() => {
    if (!copiesDialog) return;
    const updated = collection?.items.find((item) => item.oracleId === copiesDialog.item.oracleId && item.group);
    if (updated && updated !== copiesDialog.item) {
      setCopiesDialog((current) => (current ? { ...current, item: updated } : current));
    }
  }, [collection?.items, copiesDialog]);

  const loadCollectionSets = useCallback(
    async (offset = 0) => {
      // Abort and epoch-guard like the card read: a superseded set query must not
      // overwrite or append to a newer query's results.
      setsRequest.current?.abort();
      const controller = new AbortController();
      setsRequest.current = controller;
      const request = ++setsRequestId.current;
      const queryKey = JSON.stringify([
        basePath,
        appliedCollectionQuery.trim(),
        collectionSetSort,
        collectionSetDirection,
        hideUnownedSets,
      ]);
      const sameQuery = setsQueryKeyRef.current === queryKey;
      setLoadingMoreSets(offset > 0);
      setLoadMoreSetsFailed(false);
      setCollectionSetState(offset > 0 ? "ready" : "loading");
      try {
        const params = new URLSearchParams({
          offset: String(offset),
          limit: "60",
          sort: collectionSetSort,
          direction: collectionSetDirection,
        });
        if (appliedCollectionQuery.trim()) params.set("q", appliedCollectionQuery.trim());
        if (hideUnownedSets) params.set("hideUnowned", "1");
        const body = await readApiJson<CollectionSetProgressPage | { error?: string }>(`${basePath}/sets?${params}`, {
          signal: controller.signal,
        });
        if (request !== setsRequestId.current || controller.signal.aborted) return;
        if (!("sets" in body)) {
          throw new Error("error" in body && body.error ? body.error : "Collection sets are unavailable.");
        }
        // Appending a page is only valid for the same query; otherwise reset the
        // page instead of mixing in an obsolete query's sets.
        setCollectionSets((current) => {
          if (offset > 0 && current && sameQuery) {
            const known = new Set(current.sets.map((set) => set.setCode));
            return {
              ...body,
              sets: [...current.sets, ...body.sets.filter((set) => !known.has(set.setCode))],
              offset: 0,
            };
          }
          return body;
        });
        setsQueryKeyRef.current = queryKey;
        const readError = collectionSetsReadError.current;
        if (readError) {
          collectionSetsReadError.current = "";
          setMessage((current) => (current === readError ? "" : current));
        }
        setCollectionSetState("ready");
        setLoadMoreSetsFailed(false);
      } catch (error) {
        if (request !== setsRequestId.current || controller.signal.aborted || (error as Error).name === "AbortError")
          return;
        if (!activeRef.current) {
          reloadPending.current = true;
          return;
        }
        const failure = (error as Error).message;
        collectionSetsReadError.current = failure;
        if (offset > 0) setLoadMoreSetsFailed(true);
        else setCollectionSetState("error");
        setMessage(failure);
      } finally {
        if (request === setsRequestId.current) {
          setsRequest.current = null;
          setLoadingMoreSets(false);
        }
      }
    },
    [appliedCollectionQuery, basePath, collectionSetDirection, collectionSetSort, hideUnownedSets],
  );

  useEffect(() => {
    if (serviceAvailable && collectionSearchMode === "set") void loadCollectionSets();
  }, [collectionSearchMode, loadCollectionSets, serviceAvailable]);

  const showSetPlace = ({ mode, set }: { mode: CollectionSearchMode; set: CollectionSetProgress | null }) => {
    setSelectedCollectionSet(set);
    setCollectionSearchMode(mode);
    if (set) setCollectionQuery("");
    setCollectionPreviewIndex(null);
  };
  const { openSetStep, leaveSetStep } = useSetHistory<CollectionSetProgress>(
    scopeKey,
    active,
    { mode: collectionSearchMode, set: selectedCollectionSet },
    showSetPlace,
  );

  // Session scroll preservation per Collection surface (CAT-02-FU7).
  const collectionSurface = `collection:${scopeKey}:${collectionSearchMode === "card" ? "cards" : "sets"}${selectedCollectionSet ? `:${selectedCollectionSet.setCode}` : ""}`;
  const collectionContentReset =
    collectionSearchMode === "card"
      ? `${appliedCollectionQuery}:${collectionFilters.length}:${JSON.stringify(collectionFilters)}:${collectionSort}:${collectionDirection}:${collectionGroupPrintings ? "card" : "printing"}`
      : `${appliedCollectionQuery}:${collectionSetSort}:${collectionSetDirection}:${hideUnownedSets ? "1" : "0"}`;
  useSurfaceScroll(collectionSurface, collectionContentReset);

  // A completed catalog refresh or a collection lifecycle write can change
  // sourced prices, set membership or the active scope. The shell signals once,
  // and only the visible instance reads: a retained hidden screen marks the
  // refresh pending so a retirement/restore cannot publish a hidden 404 (and its
  // stale notice) onto the next open. Retention (D068) is unchanged otherwise.
  const firstReloadSignal = useRef(collectionReloadSignal);
  useEffect(() => {
    if (collectionReloadSignal === firstReloadSignal.current) return;
    firstReloadSignal.current = collectionReloadSignal;
    // A queued effect still sees the render where this scope was visible, so
    // consult the always-current flag rather than the captured prop.
    if (!activeRef.current) {
      reloadPending.current = true;
      return;
    }
    if (collectionSearchMode === "card") void loadCollection(0, loadedRows.current);
    else void loadCollectionSets();
  }, [collectionReloadSignal, collectionSearchMode, loadCollection, loadCollectionSets]);

  // Apply a refresh deferred while hidden (or retry a read that failed while
  // hidden) only when this retained screen becomes visible again. Retract the
  // notice owned by that failed read before retrying so the first reopen cannot
  // present a stale "not found" error from the retired scope.
  useEffect(() => {
    const becameActive = active && !wasActive.current;
    wasActive.current = active;
    if (!becameActive) return;
    const cardMode = collectionSearchMode === "card";
    const failed = cardMode ? collectionState === "error" : collectionSetState === "error";
    if (!reloadPending.current && !failed) return;
    reloadPending.current = false;
    if (failed) {
      const readError = cardMode ? collectionReadError.current : collectionSetsReadError.current;
      if (cardMode) collectionReadError.current = "";
      else collectionSetsReadError.current = "";
      if (readError) setMessage((current) => (current === readError ? "" : current));
      if (cardMode) setCollectionState("loading");
      else setCollectionSetState("loading");
    }
    if (cardMode) void loadCollection();
    else void loadCollectionSets();
  }, [active, collectionSearchMode, collectionSetState, collectionState, loadCollection, loadCollectionSets]);

  // #535: an explicit open from the Collections binder list starts a fresh
  // visit — ManaBox clears the search, and the binder's remembered sort returns.
  // Tab switches, browser Back/Forward and card-detail returns leave the entry
  // signal unchanged, so their in-memory search and sort still survive (D068).
  useEffect(() => {
    if (!active || entrySignal === lastEntrySignal.current) return;
    lastEntrySignal.current = entrySignal;
    const remembered = loadBinderSort(binderSortKey);
    setCollectionQuery("");
    setAppliedCollectionQuery("");
    setCollectionSort(remembered.sort);
    setCollectionDirection(remembered.direction);
    setCollectionGroupPrintings(loadBinderGroupPrintings(binderSortKey));
    setBreakdownOpen(false);
    setBreakdown(undefined);
    setBreakdownOwner("");
    setBreakdownFailed(false);
    setBreakdownLoading(false);
  }, [active, binderSortKey, entrySignal]);

  useEffect(() => {
    if (renamedBinder && renamedBinder.collectionId === existingCollectionId) {
      setCollection((current) => (current ? { ...current, displayName: renamedBinder.displayName } : current));
    }
  }, [renamedBinder, existingCollectionId]);

  const namedDisplayName = scope.kind === "named" ? (collection?.displayName ?? scope.displayName) : undefined;
  const canRename = named && Boolean(collection?.collectionId);
  const currentDisplayName = collection?.displayName ?? namedDisplayName ?? "";
  // Only a successful detail read whose exact scope identity matches the route
  // may expose the export action. Main is the legacy alias only when it carries
  // no scoped collection ID; named collections must echo the requested UUID.
  const collectionIdentityVerified =
    collectionState === "ready" &&
    collection !== null &&
    (named ? collection.collectionId === existingCollectionId : collection.collectionId === undefined);
  const csvExportPath = collectionIdentityVerified
    ? named
      ? `${basePath}/export.csv`
      : "/api/collection/export.csv"
    : null;
  const exportTargetKey = collectionIdentityVerified
    ? `${scopeKey}:${collection?.collectionId ?? "legacy"}:${collection?.activeSnapshotId ?? "empty"}`
    : null;
  const breakdownTargetId = named && existingCollectionId && collectionIdentityVerified ? existingCollectionId : "";
  const breakdownTarget = breakdownTargetId ? `${breakdownTargetId}:${collection?.activeSnapshotId ?? "empty"}` : "";
  const breakdownOwnerMatches = breakdownTarget !== "" && breakdownOwner === breakdownTarget;
  const currentBreakdown = breakdownOwnerMatches ? breakdown : undefined;
  const currentBreakdownFailed = breakdownOwnerMatches && breakdownFailed;
  const hideBreakdownValues = loadCollectionDisplayPreferences().hideOverviewValues;

  useEffect(() => {
    if (!breakdownOpen || !breakdownTarget || !breakdownTargetId || !active || !serviceAvailable) return;
    const controller = new AbortController();
    setBreakdownLoading(true);
    void (async () => {
      try {
        const query = new URLSearchParams({ collectionId: breakdownTargetId });
        const raw = await readApiJson(`/api/collection/named/overview-breakdown?${query}`, {
          signal: controller.signal,
        });
        const body = parseWire(namedCollectionOverviewBreakdownSchema, raw);
        if (controller.signal.aborted) return;
        if (body.state === "not-found") throw new Error("Named collection not found");
        setBreakdownOwner(breakdownTarget);
        setBreakdown(body.state === "available" ? body : undefined);
        setBreakdownFailed(body.state !== "available");
      } catch {
        if (controller.signal.aborted) return;
        setBreakdownOwner(breakdownTarget);
        setBreakdown(undefined);
        setBreakdownFailed(true);
      }
      setBreakdownLoading(false);
    })();
    return () => controller.abort();
  }, [active, breakdownAttempt, breakdownOpen, breakdownTarget, breakdownTargetId, serviceAvailable]);

  const toggleBreakdown = () => {
    if (breakdownOpen) {
      setBreakdownOpen(false);
      setBreakdown(undefined);
      setBreakdownOwner("");
      setBreakdownFailed(false);
      setBreakdownLoading(false);
      return;
    }
    setBreakdownOpen(true);
  };
  // A refresh signal, a read in flight, or a deferred hidden refresh means the
  // cached page may be stale. Keep the action visible but disabled until the
  // exact current detail read settles.
  const exportAvailable =
    csvExportPath !== null &&
    active &&
    browserOnline &&
    serviceAvailable &&
    !retirementPending &&
    !collectionSearching &&
    !reloadPending.current &&
    collectionReloadSignal === firstReloadSignal.current;
  // Re-read only the authoritative label after a failed rename (e.g. a stale
  // optimistic guard), without touching the loaded card items, paging or
  // explorer state. Best effort: the failed rename already has an error to show.
  const refreshCollectionLabel = useCallback(async () => {
    if (!named || !existingCollectionId) return;
    try {
      const body = await readApiJson<CollectionDetailPage>(`${basePath}?offset=0&limit=1`);
      if (body.collectionId !== existingCollectionId) return;
      if (typeof body.displayName === "string") {
        setCollection((current) => (current ? { ...current, displayName: body.displayName } : current));
      }
    } catch {
      // Keep the last known label.
    }
  }, [basePath, existingCollectionId, named]);

  // A rename form only takes focus while its own collection screen is visible, so
  // a delayed response from an inactive screen cannot pull focus out of the tab
  // the user is actually looking at.
  useEffect(() => {
    if (!renameOpen || !active) return;
    const frame = window.requestAnimationFrame(() => {
      if (activeRef.current) renameInput.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, renameOpen]);

  // A failed save re-enables the form after the disabled busy state has already
  // dropped focus to the page. Return it to the retained draft so retry/cancel
  // stays reachable, but only while this collection screen is still visible.
  useEffect(() => {
    if (!renameOpen || !active || renameBusy || !renameError) return;
    const frame = window.requestAnimationFrame(() => {
      if (activeRef.current) renameInput.current?.focus();
    });
    return () => window.cancelAnimationFrame(frame);
  }, [active, renameBusy, renameError, renameOpen]);

  // Restore focus to the Rename trigger only while this collection screen is the
  // visible one; a delayed response must not pull focus into a hidden scope.
  const restoreRenameTriggerFocus = () => {
    if (!activeRef.current) return;
    window.requestAnimationFrame(() => {
      if (activeRef.current) renameTrigger.current?.focus();
    });
  };

  const openRename = () => {
    if (!canRename) return;
    setRenameDraft(currentDisplayName);
    setRenameError("");
    setRenameOpen(true);
  };

  const closeRename = () => {
    setRenameOpen(false);
    setRenameError("");
    restoreRenameTriggerFocus();
  };

  const exportBinderCsv = async () => {
    if (!existingCollectionId || !currentDisplayName || exportRequest.current) return;
    const controller = new AbortController();
    exportRequest.current = controller;
    setExportNotice(null);
    try {
      await downloadBinderCsv(existingCollectionId, currentDisplayName, controller.signal);
      if (controller.signal.aborted || !activeRef.current) return;
      setExportNotice({ kind: "success", text: `Downloaded ${currentDisplayName} CSV.` });
    } catch (error) {
      if (controller.signal.aborted || !activeRef.current) return;
      setExportNotice({
        kind: "error",
        text: error instanceof Error && error.message ? `Export failed: ${error.message}` : "Export failed.",
      });
    } finally {
      if (exportRequest.current === controller) exportRequest.current = null;
    }
  };

  const cardActions = collectionIdentityVerified && named && Boolean(writeToken && collection?.activeSnapshotId);
  const openTransfer = (action: LotTransferAction) => {
    if (!cardMenu || !collection?.activeSnapshotId) return;
    setExportNotice(null);
    setTransfer({
      action,
      item: cardMenu.item,
      trigger: cardMenu.trigger,
      expectedActiveSnapshotId: collection.activeSnapshotId,
    });
  };
  const openMenuTransfer = (action: LotTransferAction) => {
    if (!cardMenu || !collection?.activeSnapshotId) return;
    if (named && cardMenu.item.group && cardMenu.item.group.lots > 1 && cardMenu.item.oracleId) {
      setExportNotice(null);
      setCopiesDialog({ mode: action, item: cardMenu.item, trigger: cardMenu.trigger });
      return;
    }
    openTransfer(action);
  };
  const closeCopiesDialog = () => {
    const trigger = copiesDialog?.trigger ?? null;
    setCopiesDialog(null);
    if (!trigger) return;
    window.requestAnimationFrame(() => {
      if (!document.querySelector("dialog[open]") && trigger.isConnected && !trigger.closest("[hidden], [inert]")) {
        trigger.focus({ preventScroll: true });
      }
    });
  };
  const chooseCopy = (copy: CollectionItem, trigger: HTMLElement | null, copies: CollectionItem[]) => {
    if (!copiesDialog) return;
    if (copiesDialog.mode === "view") {
      setCopiesPreview({ items: copies, lotId: copy.lotId });
      onOpenLot(copy.lotId);
      return;
    }
    if (!collection?.activeSnapshotId) return;
    const focusTrigger =
      trigger ??
      copiesDialog.trigger ??
      (document.activeElement instanceof HTMLElement ? document.activeElement : document.body);
    setTransfer({
      action: copiesDialog.mode,
      item: copy,
      trigger: focusTrigger,
      expectedActiveSnapshotId: collection.activeSnapshotId,
      fromCopies: true,
    });
  };
  const finishTransfer = (
    item: CollectionItem,
    result: NamedCollectionLotTransferResponse,
    targetName: string | null,
  ) => {
    const fromCopies = transfer?.fromCopies === true;
    const copiesTrigger = fromCopies ? (copiesDialog?.trigger ?? null) : null;
    setTransfer(null);
    if (fromCopies) {
      setCopiesDialog(null);
      if (copiesTrigger) {
        window.requestAnimationFrame(() => {
          if (
            !document.querySelector("dialog[open]") &&
            copiesTrigger.isConnected &&
            !copiesTrigger.closest("[hidden], [inert]")
          ) {
            copiesTrigger.focus({ preventScroll: true });
          }
        });
      }
    }
    const items = collection?.items ?? [];
    const index = items.findIndex((entry) => entry.lotId === result.lotId);
    const shownName = item.displayName ?? item.cardName;
    const past = { move: "Moved", copy: "Copied", remove: "Removed" }[result.action];
    setExportNotice({
      kind: "success",
      text: `${past} ${result.quantity.toLocaleString()} ${shownName} ${targetName ? `to ${targetName}` : `from ${currentDisplayName}`}.`,
    });
    if (result.action !== "copy" && index >= 0) {
      if (collectionGroupPrintings) {
        if (!fromCopies) pendingTransferFocus.current = { lotId: undefined };
      } else {
        const { remainingLotId } = result;
        const nextItems = items.flatMap((entry) =>
          entry.lotId !== result.lotId
            ? [entry]
            : remainingLotId
              ? [{ ...entry, lotId: remainingLotId, quantity: entry.quantity - result.quantity }]
              : [],
        );
        const lots = remainingLotId ? 0 : 1;
        // Shown at once; the publication signal below reads the binder again.
        setCollection((current) =>
          current
            ? {
                ...current,
                activeSnapshotId: result.snapshotId,
                items: nextItems,
                totalLots: current.totalLots - lots,
                matchingLots: current.matchingLots - lots,
                totalQuantity: current.totalQuantity - result.quantity,
                matchingQuantity: current.matchingQuantity - result.quantity,
              }
            : current,
        );
        // The changed row has a new lot, so its old button is gone: focus the row, its neighbour or the search.
        pendingTransferFocus.current = { lotId: nextItems[Math.min(index, nextItems.length - 1)]?.lotId };
      }
    }
    onSaved?.();
    notifyCollectionPublicationChanged();
  };

  const submitRename = async () => {
    if (!canRename || !existingCollectionId) return;
    // Guard before any await so a second submit cannot slip through before the
    // disabled state paints, and before the empty-name validation below.
    if (renameSubmitting.current) return;
    const name = renameDraft.trim().normalize("NFC");
    if (!name) {
      setRenameError("Enter a name for this collection.");
      return;
    }
    renameSubmitting.current = true;
    const request = ++renameRequest.current;
    setRenameBusy(true);
    setRenameError("");
    try {
      const body = await writeApiJson<unknown>(basePath, {
        method: "PATCH",
        body: { displayName: renameDraft, expectedDisplayName: currentDisplayName },
        writeToken,
      });
      const parsed = parseWire(namedCollectionRenameResponseSchema, body);
      if (renameRequest.current !== request) return;
      // The runtime collection identity must match the requested public UUID.
      if (parsed.collectionId !== existingCollectionId) {
        throw new Error("The local service returned a collection that does not match the requested one.");
      }
      onSaved?.();
      if (parsed.displayName !== currentDisplayName) {
        // Metadata-only: the loaded card session and explorer state stay intact.
        // The overview owns the authoritative labels and its retained import
        // review; the invalidation signal there keeps the user's safe draft.
        setCollection((current) => (current ? { ...current, displayName: parsed.displayName } : current));
        onBinderRenamed?.(parsed.collectionId, parsed.displayName);
        onOverviewChanged();
      }
      setRenameOpen(false);
      setRenameError("");
      restoreRenameTriggerFocus();
    } catch (error) {
      if (renameRequest.current !== request) return;
      // A failed rename keeps the form open with the user's draft; re-read the
      // stored label first so a retry offers the value the service actually has.
      await refreshCollectionLabel();
      if (renameRequest.current !== request) return;
      setRenameError((error as Error).message);
    } finally {
      if (renameRequest.current === request) setRenameBusy(false);
      renameSubmitting.current = false;
    }
  };
  const appliedSearchPlan = useMemo(
    () => (collectionSearchMode === "card" ? planSearch(appliedCollectionQuery) : null),
    [appliedCollectionQuery, collectionSearchMode],
  );
  useBrowseHeights(screenRef);
  const loadedLots = collection?.items.length ?? 0;
  const loadedSets = collectionSets?.sets.length ?? 0;
  const collectionSetsHasMore =
    active &&
    collectionSearchMode === "set" &&
    collectionSetState === "ready" &&
    collectionSets !== null &&
    loadedSets < collectionSets.totalSets;
  const renderedSets = useWholeRows(collectionSetList, loadedSets, collectionSetsHasMore);
  // The loaded answer says what its rows are, also while the other printings mode is loading.
  const collectionTotalEntries = collection?.matchingCards ?? collection?.matchingLots ?? 0;
  const collectionHasMore =
    collectionState === "ready" && Boolean(collection?.activeSnapshotId) && loadedLots < collectionTotalEntries;
  const renderedLots = useWholeRows(cardList, loadedLots, collectionHasMore);
  const selectionAvailable = named && cardActions && active && collectionSearchMode === "card";
  const readySelectionLots = useMemo(
    () => (selectionLots.state === "ready" ? selectionLots.lots : []),
    [selectionLots],
  );
  const selectionLotIndex = useMemo(() => buildSelectionLotIndex(readySelectionLots), [readySelectionLots]);
  const selectedLots = useMemo(
    () => readySelectionLots.filter((lot) => selectedLotIds.has(lot.lotId)),
    [readySelectionLots, selectedLotIds],
  );
  const selectedCount = selectedLots.reduce((total, lot) => total + lot.quantity, 0);
  const leaveSelection = () => {
    setSelecting(false);
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    selectToggle.current?.focus();
  };
  const enterSelection = () => {
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    setSelectionLots({ state: "loading", lots: [], activeSnapshotId: null });
    setSelecting(true);
  };
  const loadSelectionLots = useCallback(async () => {
    if (!selecting || !selectionAvailable || !existingCollectionId) return;
    selectionRequest.current?.abort();
    const controller = new AbortController();
    selectionRequest.current = controller;
    const request = ++selectionRequestId.current;
    setSelectionLots({ state: "loading", lots: [], activeSnapshotId: null });
    try {
      const body = await readApiJson<unknown>(`${basePath}/lots?${collectionListQuery}`, {
        signal: controller.signal,
      });
      if (controller.signal.aborted || request !== selectionRequestId.current) return;
      const parsed = parseWire(namedCollectionLotsResponseSchema, body);
      if (parsed.collectionId !== existingCollectionId) {
        throw new Error("The local service returned a collection that does not match the requested one.");
      }
      setSelectionLots({ state: "ready", lots: parsed.lots, activeSnapshotId: parsed.activeSnapshotId });
    } catch (error) {
      if (controller.signal.aborted || request !== selectionRequestId.current || (error as Error).name === "AbortError")
        return;
      setSelectionLots({ state: "error", lots: [], activeSnapshotId: null });
    }
  }, [basePath, collectionListQuery, existingCollectionId, selecting, selectionAvailable]);
  const toggleTile = (item: CollectionItem, shiftKey: boolean) => {
    if (!selecting || selectionLots.state !== "ready") return;
    const tileKey = item.lotId;
    if (shiftKey && lastPickedTile.current) {
      const visible = (collection?.items ?? []).slice(0, renderedLots);
      const from = visible.findIndex((entry) => entry.lotId === lastPickedTile.current);
      const to = visible.findIndex((entry) => entry.lotId === tileKey);
      if (from >= 0 && to >= 0) {
        const [start, end] = from <= to ? [from, to] : [to, from];
        const rangeIds: string[] = [];
        for (let index = start; index <= end; index += 1) {
          for (const lot of selectionLotsForItem(visible[index]!, selectionLotIndex)) rangeIds.push(lot.lotId);
        }
        setSelectedLotIds((current) => {
          const next = new Set(current);
          for (const lotId of rangeIds) next.add(lotId);
          return next;
        });
        lastPickedTile.current = tileKey;
        return;
      }
    }
    const lotIds = selectionLotsForItem(item, selectionLotIndex).map((lot) => lot.lotId);
    setSelectedLotIds((current) => {
      const next = new Set(current);
      const allSelected = lotIds.length > 0 && lotIds.every((lotId) => next.has(lotId));
      if (allSelected) {
        for (const lotId of lotIds) next.delete(lotId);
      } else {
        for (const lotId of lotIds) next.add(lotId);
      }
      return next;
    });
    lastPickedTile.current = tileKey;
  };
  const selectAllLots = () => {
    setSelectedLotIds(new Set(readySelectionLots.map((lot) => lot.lotId)));
  };
  const clearSelectedLots = () => {
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
  };
  const openBulkDialog = (kind: BulkDialogState["kind"], trigger: HTMLElement | null) => {
    if (selectedCount === 0 || !selectedLots.length) return;
    const expectedActiveSnapshotId = selectionLots.activeSnapshotId ?? collection?.activeSnapshotId ?? "";
    if (!expectedActiveSnapshotId) return;
    setBulkDialog({ kind, trigger, lots: selectedLots, count: selectedCount, expectedActiveSnapshotId });
  };
  const reloadBinderInPlace = () => {
    void loadCollection(0, loadedRows.current || COLLECTION_BATCH_SIZE);
    if (selecting) setSelectionReloadKey((current) => current + 1);
    onSaved?.();
    notifyCollectionPublicationChanged();
  };
  const finishBulk = (result: NamedCollectionLotBulkResponse, text: string) => {
    setBulkDialog(null);
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    reloadBinderInPlace();
    setBulkUndo({ id: ++bulkUndoSequence.current, text, undo: result.undo });
  };
  const reloadAfterBulkConflict = () => {
    setBulkDialog(null);
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    if (selecting) setSelectionReloadKey((current) => current + 1);
    void loadCollection(0, loadedRows.current || COLLECTION_BATCH_SIZE);
  };
  const undoBulk = async () => {
    const notice = bulkUndo;
    const [first, second] = notice?.undo ?? [];
    if (!first || !notice?.undo || bulkUndoBusy) return;
    setBulkUndoBusy(true);
    try {
      parseWire(
        namedCollectionUndoResponseSchema,
        await writeApiJson<unknown>(
          `/api/collection/named/collections/${encodeURIComponent(first.collectionId)}/undo`,
          {
            method: "POST",
            writeToken,
            body: {
              expectedActiveSnapshotId: first.expectedActiveSnapshotId,
              ...(second ? { also: second } : {}),
            },
          },
        ),
      );
      const nextId = ++bulkUndoSequence.current;
      setBulkUndo((current) => (current?.id === notice.id ? { id: nextId, text: "Undone.", undo: null } : current));
      reloadBinderInPlace();
    } catch (error) {
      const changed = error instanceof ApiError && (error.status === 409 || error.status === 404);
      const nextId = ++bulkUndoSequence.current;
      setBulkUndo((current) =>
        current?.id === notice.id
          ? {
              id: nextId,
              text: changed
                ? "The binder changed since then, so this can't be undone."
                : `Nothing was undone. ${(error as Error).message}`,
              undo: null,
            }
          : current,
      );
    } finally {
      setBulkUndoBusy(false);
    }
  };

  useEffect(() => {
    if (active && collectionSearchMode === "card") return;
    setSelecting(false);
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    setBulkDialog(null);
  }, [active, collectionSearchMode]);
  const lastSelectionEntry = useRef(entrySignal);
  useEffect(() => {
    if (entrySignal === lastSelectionEntry.current) return;
    lastSelectionEntry.current = entrySignal;
    setSelecting(false);
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    setBulkDialog(null);
  }, [entrySignal]);
  useEffect(() => {
    if (!selecting) return;
    const identityMatches = named
      ? collection?.collectionId === existingCollectionId
      : collection?.collectionId === undefined;
    if (
      collectionState !== "error" &&
      !(collectionState === "ready" && identityMatches && !collection?.activeSnapshotId)
    )
      return;
    setSelecting(false);
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
    setBulkDialog(null);
  }, [collection, collectionState, existingCollectionId, named, selecting]);
  const lastSelectionScope = useRef(selectionScopeKey);
  useEffect(() => {
    if (selectionScopeKey === lastSelectionScope.current) return;
    lastSelectionScope.current = selectionScopeKey;
    setSelectedLotIds(new Set());
    lastPickedTile.current = null;
  }, [selectionScopeKey]);
  useEffect(() => {
    if (!selecting || !selectionAvailable) return;
    void loadSelectionLots();
    return () => {
      selectionRequest.current?.abort();
      selectionRequest.current = null;
      selectionRequestId.current += 1;
    };
  }, [loadSelectionLots, selecting, selectionAvailable, selectionReloadKey]);
  useEffect(() => {
    if (!selecting || !selectionAvailable) return;
    const onEscape = (event: globalThis.KeyboardEvent) => {
      const target = event.target as Element | null;
      // Menus, dialogs and text fields keep their own Escape.
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        target?.closest?.('[role="menu"],[role="dialog"],dialog,input:not([type="checkbox"])')
      )
        return;
      leaveSelection();
    };
    document.addEventListener("keydown", onEscape);
    return () => document.removeEventListener("keydown", onEscape);
  });
  useLayoutEffect(() => {
    const root = screenRef.current;
    if (!root) return;
    const element = selectBar.current;
    if (!element) {
      root.style.removeProperty("--collection-select-bar-height");
      return;
    }
    const sync = () => {
      if (element.offsetHeight) root.style.setProperty("--collection-select-bar-height", `${element.offsetHeight}px`);
    };
    sync();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--collection-select-bar-height");
    };
  }, [selecting, selectionAvailable, selectionLots.state]);
  const bulkUndoNoticeId = bulkUndo?.id ?? null;
  useEffect(() => {
    if (bulkUndoNoticeId === null) return;
    const timer = window.setTimeout(() => setBulkUndo(null), UNDO_WINDOW_MS);
    return () => window.clearTimeout(timer);
  }, [bulkUndoNoticeId]);
  const applyBinderSort = (sort: CollectionSort, direction: "asc" | "desc") => {
    setCollectionSort(sort);
    setCollectionDirection(direction);
    saveBinderSort(binderSortKey, { sort, direction });
  };
  const applyBinderGroupPrintings = (groupPrintings: boolean) => {
    setCollectionGroupPrintings(groupPrintings);
    saveBinderGroupPrintings(binderSortKey, groupPrintings);
    setCollectionPreviewIndex(null);
  };
  const copiesTitle =
    copiesDialog === null
      ? ""
      : copiesDialog.mode === "view"
        ? (copiesDialog.item.displayName ?? copiesDialog.item.cardName)
        : copiesDialog.mode === "move"
          ? "Which copy do you want to move?"
          : copiesDialog.mode === "copy"
            ? "Which copy do you want to copy?"
            : "Which copy do you want to remove?";
  const copiesSubtitle = copiesDialog?.item.group
    ? `${copiesDialog.item.group.quantity.toLocaleString()} copies · ${
        copiesDialog.item.group.value === null ? "Unknown" : formatMoney(copiesDialog.item.group.value, "USD")
      }`
    : undefined;
  const filterChips = collectionFilterChips(collectionFilters);
  const collectionSearchBar = (
    <div className="search-panel collection-search-panel" aria-label="Collection search">
      <div
        className="search-panel-row cards-search-row cards-explorer-controls"
        role="group"
        aria-label="Collection controls"
      >
        <button
          type="button"
          className="back-to-directory"
          aria-label={selectedCollectionSet ? "Back to sets" : "Back to collections"}
          title={selectedCollectionSet ? "Back to sets" : "Back to collections"}
          onClick={() => {
            if (selectedCollectionSet) {
              if (!leaveSetStep()) showSetPlace({ mode: "set", set: null });
              return;
            }
            onBackToCollections();
          }}
        >
          <Icon name="back" className="back-arrow-icon" />
        </button>
        <div className="page-tabs" role="group" aria-label="Collection search mode">
          <button
            type="button"
            aria-pressed={collectionSearchMode === "card"}
            onClick={() => {
              setSelectedCollectionSet(null);
              setCollectionSearchMode("card");
              setCollectionPreviewIndex(null);
            }}
          >
            Card
          </button>
          <button
            type="button"
            aria-pressed={collectionSearchMode === "set"}
            onClick={() => {
              setSelectedCollectionSet(null);
              setCollectionSearchMode("set");
              setCollectionPreviewIndex(null);
              setCollectionFilterOverlayOpen(false);
            }}
          >
            Set
          </button>
        </div>
        <label htmlFor={`${idPrefix}-collection-search`} className="visually-hidden">
          {selectedCollectionSet
            ? "Filter cards in set"
            : collectionSearchMode === "card"
              ? "Card name"
              : "Set name or code"}
        </label>
        <div className="search-field">
          <Icon name="search" className="search-mark" />
          <input
            id={`${idPrefix}-collection-search`}
            type="search"
            autoComplete="off"
            placeholder={
              selectedCollectionSet
                ? "Filter owned card names…"
                : collectionSearchMode === "card"
                  ? "Search this binder by name, or t:elf mv<=3 -is:foil"
                  : "Search owned sets…"
            }
            value={collectionQuery}
            onKeyDown={(event) => {
              // Enter/submit applies the current field action immediately; the
              // live filter semantics are unchanged.
              if (event.key === "Enter") {
                event.preventDefault();
                setAppliedCollectionQuery(collectionQuery);
              }
            }}
            onChange={(event) => {
              setCollectionQuery(event.target.value);
              setCollectionPreviewIndex(null);
            }}
          />
          {(collectionSearchMode === "card" ? collectionSearching : collectionSetState === "loading") && (
            <small role="status">Searching…</small>
          )}
          {collectionQuery && (
            <button
              type="button"
              className="search-submit"
              onClick={() => {
                setCollectionQuery("");
                setCollectionPreviewIndex(null);
              }}
              aria-label="Clear collection search"
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
          )}
          {collectionSearchMode === "card" && named && (
            <QuickOptions groupPrintings={collectionGroupPrintings} onChange={applyBinderGroupPrintings} />
          )}
        </div>
        {collectionSearchMode === "card" && (
          <button
            ref={collectionFilterTrigger}
            type="button"
            className="search-filters-button"
            onClick={() => setCollectionFilterOverlayOpen(true)}
            aria-expanded={collectionFilterOverlayOpen}
          >
            Filters
            {collectionFilters.length > 0 && (
              <span className="search-filters-count" aria-hidden="true">
                {collectionFilters.length}
              </span>
            )}
          </button>
        )}
      </div>
    </div>
  );
  const copiesPreviewIndex =
    routedLotId && copiesPreview ? copiesPreview.items.findIndex((item) => item.lotId === routedLotId) : -1;
  const previewItems =
    copiesPreviewIndex >= 0
      ? copiesPreview!.items
      : collectionPreviewIndex !== null && collection?.items.length
        ? collection.items
        : routedLot
          ? [routedLot]
          : null;
  const previewInitialIndex = copiesPreviewIndex >= 0 ? copiesPreviewIndex : (collectionPreviewIndex ?? 0);

  return (
    <section
      ref={screenRef}
      className="collection-page browse-page browse-page--sticky-search"
      aria-labelledby={`${idPrefix}-title`}
    >
      <header className="collection-detail-header">
        {selectedCollectionSet && (
          <button
            type="button"
            className="back-to-directory"
            aria-label="Back to collections"
            title="Back to collections"
            onClick={onBackToCollections}
          >
            <Icon name="back" className="back-arrow-icon" />
          </button>
        )}
        <div className={`collection-title-row${renameOpen && canRename ? " collection-title-row--editing" : ""}`}>
          <h1 className="collection-detail-title" id={`${idPrefix}-title`}>
            {named ? currentDisplayName || "Named collection" : "Your collection"}
          </h1>
          {canRename && (
            <div className="collection-rename">
              {renameOpen ? (
                <form
                  className="collection-rename-form"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void submitRename();
                  }}
                >
                  <input
                    id={`${idPrefix}-rename`}
                    ref={renameInput}
                    type="text"
                    value={renameDraft}
                    maxLength={100}
                    autoComplete="off"
                    aria-label="Collection name"
                    aria-invalid={Boolean(renameError)}
                    aria-describedby={renameError ? `${idPrefix}-rename-error` : undefined}
                    disabled={renameBusy}
                    onChange={(event) => {
                      setRenameDraft(event.target.value);
                      setRenameError("");
                    }}
                    onKeyDown={(event) => {
                      if (event.key === "Escape") {
                        event.preventDefault();
                        closeRename();
                      }
                    }}
                  />
                  <button
                    type="submit"
                    disabled={renameBusy}
                    aria-label={renameBusy ? "Saving…" : "Save"}
                    title="Save collection name"
                  >
                    <span aria-hidden="true">
                      {renameBusy ? "…" : <Icon name="check" className="ui-icon--button" />}
                    </span>
                  </button>
                  <button type="button" disabled={renameBusy} onClick={closeRename} aria-label="Cancel" title="Cancel">
                    <span aria-hidden="true">
                      <Icon name="close" className="ui-icon--button" />
                    </span>
                  </button>
                  {renameError && (
                    <p className="collection-rename-error" id={`${idPrefix}-rename-error`} role="alert">
                      {renameError}
                    </p>
                  )}
                </form>
              ) : (
                <button
                  type="button"
                  className="collection-rename-trigger"
                  ref={renameTrigger}
                  disabled={!writeToken || renameBusy}
                  onClick={openRename}
                  aria-label="Rename"
                  title="Rename collection"
                >
                  <span aria-hidden="true">
                    <Icon name="pencil" className="ui-icon--button" />
                  </span>
                </button>
              )}
            </div>
          )}
          {active &&
            named &&
            existingCollectionId &&
            collectionIdentityVerified &&
            collection &&
            currentDisplayName && (
              <div className="collection-binder-header-actions">
                <span className="collection-binder-count">{cardCountText(collection.totalQuantity)}</span>
                <button
                  type="button"
                  className="secondary-button"
                  aria-expanded={breakdownOpen}
                  aria-controls={breakdownPanelId}
                  onClick={toggleBreakdown}
                >
                  Breakdown
                </button>
                <BinderBoxMenu
                  collectionId={existingCollectionId}
                  displayName={currentDisplayName}
                  copyCount={collection.totalQuantity}
                  writeToken={writeToken}
                  retirementPending={retirementPending}
                  onEdit={() =>
                    setEditTarget({
                      collectionId: existingCollectionId,
                      displayName: currentDisplayName,
                      accentColor: collection.accentColor,
                      coverImage: collection.coverImage,
                    })
                  }
                  onExport={() => void exportBinderCsv()}
                  onRequestMerge={onRequestMerge}
                  onRequestCardMerge={onRequestCardMerge}
                  onRequestPriceReset={onRequestPriceReset}
                  onRequestRetire={onRequestRetire}
                  showFoilToggle
                />
              </div>
            )}
          {!named && csvExportPath && (
            <CollectionExportControls
              active={active}
              available={exportAvailable}
              csvExportPath={csvExportPath}
              exportTargetKey={exportTargetKey}
              fileName={namedDisplayName}
            />
          )}
        </div>
      </header>
      {named && (
        <section
          id={breakdownPanelId}
          className="collection-binder-breakdown collection-overview-panel"
          aria-label="Breakdown"
          hidden={!breakdownOpen}
        >
          {breakdownOpen && (
            <div className="collection-binder-breakdown__inner">
              {!currentBreakdownFailed && (
                <div className="collection-overview-panel__top">
                  <BreakdownChange weekChange={currentBreakdown?.weekChange} hideValues={hideBreakdownValues} />
                </div>
              )}
              <ValueTrend
                collectionId={existingCollectionId}
                hideValues={hideBreakdownValues}
                active={active && serviceAvailable}
              />
              <CollectionBreakdown
                breakdown={currentBreakdown}
                failed={currentBreakdownFailed}
                loading={breakdownLoading}
                hideValues={hideBreakdownValues}
                by={breakdownBy}
                onBy={setBreakdownBy}
                onRetry={() => setBreakdownAttempt((value) => value + 1)}
              />
            </div>
          )}
        </section>
      )}
      {editTarget && editTarget.collectionId === existingCollectionId && (
        // The same binder dialog the overview tile's Edit opens (name, colour, cover).
        <BinderDialog
          key={editTarget.collectionId}
          writeToken={writeToken}
          editing={editTarget}
          onCancel={() => setEditTarget(null)}
          onSaved={(collectionId, displayName, presentation) => {
            onSaved?.();
            setEditTarget(null);
            // Colour/cover-only edits touch no stock, but the overview tile must
            // show the stored value when the user returns to it.
            const changed =
              displayName !== editTarget.displayName ||
              presentation.accentColor !== editTarget.accentColor ||
              presentation.coverImage !== editTarget.coverImage;
            setCollection((current) => (current ? { ...current, displayName, ...presentation } : current));
            if (collectionId !== existingCollectionId || !changed) return;
            onBinderRenamed?.(collectionId, displayName);
            onOverviewChanged();
          }}
        />
      )}
      <div className="collection-hero collection-hero--browse browse-hero">
        <div className="collection-hero-copy browse-hero-copy">{collectionSearchBar}</div>
      </div>

      {message && (
        <div className="collection-notice collection-notice--error" role="alert">
          <span>{message}</span>
          <button
            type="button"
            className="collection-notice-dismiss"
            aria-label="Dismiss collection message"
            onClick={() => setMessage("")}
          >
            <Icon name="close" />
          </button>
        </div>
      )}
      {exportNotice && (
        <div className="deck-message" role={exportNotice.kind === "error" ? "alert" : "status"}>
          <span>{exportNotice.text}</span>
          <button type="button" onClick={() => setExportNotice(null)}>
            Dismiss
          </button>
        </div>
      )}
      <section className="current-collection browse-directory" aria-label="Collection contents">
        {selectedCollectionSet && (
          <div className="section-heading browse-heading">
            <div>
              <h2>
                {selectedCollectionSet.setName} ({selectedCollectionSet.setCode.toUpperCase()})
              </h2>
            </div>
          </div>
        )}

        {collectionSearchMode === "card" && collectionState === "loading" && (
          <div className="loading" role="status">
            {serviceAvailable
              ? "Loading your collection…"
              : "Waiting for the local service. If it has stopped, start the app and reload this page."}
          </div>
        )}
        {collectionSearchMode === "card" && collectionState === "error" && (
          <div className="collection-empty collection-empty--filtered" role="alert">
            <h3>Could not load collection</h3>
            <p>This binder could not be read. Try again in a moment.</p>
            <details className="error-details">
              <summary>Details</summary>
              <p>{message}</p>
            </details>
            <button type="button" className="secondary-button" onClick={() => void loadCollection()}>
              Retry
            </button>
          </div>
        )}
        {collectionSearchMode === "set" && collectionSetState === "loading" && (
          <div className="loading" role="status">
            Loading collection set progress…
          </div>
        )}
        {collectionSearchMode === "card" &&
          collectionState === "ready" &&
          collection &&
          collection.activeSnapshotId && (
            <>
              <div
                className="directory-toolbar collection-view-toolbar card-directory-toolbar"
                role="group"
                aria-label="Collection directory controls"
              >
                <div className="directory-summary">
                  {(selectedCollectionSet ||
                    collectionQuery.trim() ||
                    appliedCollectionQuery.trim() ||
                    collectionFilters.length > 0) && (
                    <span className="directory-count">
                      {collection.matchingQuantity.toLocaleString()} of {cardCountText(collection.totalQuantity)}
                    </span>
                  )}
                  <div className="directory-chip-scroll">
                    {appliedSearchPlan && appliedSearchPlan.chips.length > 0 && (
                      <SearchChips
                        chips={appliedSearchPlan.chips}
                        idPrefix={idPrefix}
                        showWarning={false}
                        onRemove={(span) => {
                          const next = removeSearchSpan(appliedCollectionQuery, span);
                          setCollectionQuery(next);
                          setAppliedCollectionQuery(next);
                          setCollectionPreviewIndex(null);
                        }}
                      />
                    )}
                    {filterChips.length > 0 && (
                      <ul className="search-chip-list catalog-filter-chips" aria-label="Active filters">
                        {filterChips.map((chip) => (
                          <li className="search-chip" key={`${chip.label}-${chip.removeIndexes.join("-")}`}>
                            <span className="search-chip-source">{chip.label}</span>
                            <button
                              type="button"
                              aria-label={`Remove ${chip.label}`}
                              onClick={() => {
                                setCollectionFilters((current) =>
                                  current.filter((_, index) => !chip.removeIndexes.includes(index)),
                                );
                                setCollectionPreviewIndex(null);
                              }}
                            >
                              <Icon name="close" className="ui-icon--button" />
                            </button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </div>
                  {filterChips.length >= 2 && (
                    <button
                      type="button"
                      className="secondary-button directory-clear-filters"
                      onClick={() => {
                        setCollectionFilters([]);
                        setCollectionPreviewIndex(null);
                      }}
                    >
                      Clear all
                    </button>
                  )}
                </div>
                <div className="directory-actions" role="group" aria-label="Collection sorting and view">
                  <label className="directory-sort">
                    Sort:
                    <select
                      aria-label="Sort by"
                      value={collectionSort}
                      onChange={(event) => {
                        applyBinderSort(event.target.value as CollectionSort, collectionDirection);
                        setCollectionPreviewIndex(null);
                      }}
                    >
                      <option value="name">Name</option>
                      <option value="set">Set</option>
                      <option value="collector-number">Collector number</option>
                      <option value="rarity">Rarity</option>
                      <option value="quantity">Quantity</option>
                      <option value="price">Current price</option>
                    </select>
                  </label>
                  <SortDirectionButton
                    direction={collectionDirection}
                    onToggle={() => {
                      applyBinderSort(collectionSort, collectionDirection === "asc" ? "desc" : "asc");
                      setCollectionPreviewIndex(null);
                    }}
                  />
                  <div className="view-switch" role="group" aria-label="Collection view options">
                    {(
                      [
                        ["list", "List"],
                        ["grid", "Grid"],
                      ] as Array<[CollectionView, string]>
                    ).map(([value, label]) => (
                      <button
                        type="button"
                        key={value}
                        aria-pressed={collectionView === value}
                        onClick={() => setCollectionView(value)}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  {selectionAvailable && (
                    <button
                      ref={selectToggle}
                      type="button"
                      className="secondary-button"
                      aria-pressed={selecting}
                      onClick={() => (selecting ? leaveSelection() : enterSelection())}
                    >
                      Select
                    </button>
                  )}
                  {collectionView === "grid" && <CardSizeSlider />}
                </div>
                {appliedSearchPlan && <SearchChipWarning chips={appliedSearchPlan.chips} />}
              </div>
              <div
                ref={cardList}
                className={`collection-list collection-list--${collectionView} browse-grid browse-grid--${collectionView}`}
              >
                {collection.items.slice(0, renderedLots).map((item) => {
                  const itemLots = selectionAvailable && selecting ? selectionLotsForItem(item, selectionLotIndex) : [];
                  return (
                    <CollectionCard
                      item={item}
                      view={collectionView}
                      writeToken={writeToken}
                      onPreview={(trigger) => {
                        if (named && item.group && item.group.lots > 1 && item.oracleId) {
                          setExportNotice(null);
                          setCopiesDialog({ mode: "view", item, trigger: trigger ?? null });
                        } else {
                          onOpenLot(item.lotId);
                        }
                      }}
                      onOpenMenu={cardActions ? (trigger, x, y) => setCardMenu({ item, trigger, x, y }) : undefined}
                      selection={
                        selectionAvailable && selecting
                          ? {
                              selected: itemLots.length > 0 && itemLots.every((lot) => selectedLotIds.has(lot.lotId)),
                              onToggle: (shiftKey) => toggleTile(item, shiftKey),
                            }
                          : undefined
                      }
                      key={item.lotId}
                    />
                  );
                })}
              </div>
              {collectionTotalEntries === 0 && collectionQuery === appliedCollectionQuery && !collectionSearching && (
                <div className="collection-empty collection-empty--filtered" role="status">
                  <Icon name="search" className="collection-empty-icon" />
                  {!appliedCollectionQuery && collectionFilters.length === 0 && !selectedCollectionSet ? (
                    <>
                      <h3>This binder is empty.</h3>
                      <p>Use Import on the Collections overview to add cards.</p>
                    </>
                  ) : (
                    <>
                      <h3>No results</h3>
                      <p>Remove a filter or broaden the card-name search to see more of your collection.</p>
                    </>
                  )}
                </div>
              )}
              <LoadMore
                hasMore={collectionHasMore}
                loading={loadingMore || collectionSearching}
                failed={loadMoreFailed}
                onLoad={() => void loadCollection(loadedLots)}
                shown={renderedLots}
                total={collectionTotalEntries}
              />
              {selectionAvailable && selecting && (
                <div
                  ref={selectBar}
                  className="build-select-bar collection-select-bar"
                  role="region"
                  aria-label="Selection actions"
                >
                  {selectionLots.state === "loading" ? (
                    <span role="status">Loading cards…</span>
                  ) : selectionLots.state === "error" ? (
                    <>
                      <span role="alert">The cards could not be read.</span>
                      <button type="button" className="secondary-button" onClick={() => void loadSelectionLots()}>
                        Try again
                      </button>
                    </>
                  ) : (
                    <span role="status">{cardCountText(selectedCount)} selected</span>
                  )}
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectionLots.state !== "ready" || readySelectionLots.length === 0}
                    onClick={selectAllLots}
                  >
                    Select all
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectedCount === 0}
                    onClick={clearSelectedLots}
                  >
                    Clear
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectedCount === 0}
                    onClick={(event) => openBulkDialog("move", event.currentTarget)}
                  >
                    Move to…
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectedCount === 0}
                    onClick={(event) => openBulkDialog("copy", event.currentTarget)}
                  >
                    Copy to…
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectedCount === 0}
                    onClick={(event) => openBulkDialog("edit", event.currentTarget)}
                  >
                    Edit…
                  </button>
                  <button
                    type="button"
                    className="secondary-button"
                    disabled={selectedCount === 0}
                    onClick={(event) => openBulkDialog("remove", event.currentTarget)}
                  >
                    Remove…
                  </button>
                  <small>Esc to leave selection</small>
                </div>
              )}
            </>
          )}
        {collectionSearchMode === "set" && collectionSetState === "ready" && collectionSets && (
          <>
            <div
              className="directory-toolbar collection-view-toolbar collection-set-toolbar"
              role="group"
              aria-label="Collection set controls"
            >
              <div className="directory-summary">
                <span className="directory-count collection-result-count">
                  {renderedSets.toLocaleString()} of {collectionSets.totalSets.toLocaleString()}{" "}
                  {collectionSets.totalSets === 1 ? "set" : "sets"} shown
                </span>
              </div>
              <div className="directory-actions" role="group" aria-label="Collection set sorting">
                <label className="directory-sort">
                  Sort:
                  <select
                    aria-label="Sort by"
                    value={collectionSetSort}
                    onChange={(event) => setCollectionSetSort(event.target.value as CollectionSetSort)}
                  >
                    <option value="release">Release date</option>
                    <option value="name">Set name</option>
                    <option value="code">Abbreviation</option>
                    <option value="count">Cards in set</option>
                    <option value="completion">Completion</option>
                    <option value="owned">Owned cards</option>
                  </select>
                </label>
                <SortDirectionButton
                  direction={collectionSetDirection}
                  onToggle={() => setCollectionSetDirection((direction) => (direction === "asc" ? "desc" : "asc"))}
                />
                <label className="collection-hide-unowned">
                  <input
                    type="checkbox"
                    checked={hideUnownedSets}
                    onChange={(event) => setHideUnownedSets(event.target.checked)}
                  />
                  <span>Hide sets with no owned cards</span>
                </label>
              </div>
            </div>
            <div
              className="collection-set-directory"
              role="region"
              aria-label="Collection set progress"
              ref={collectionSetList}
            >
              {collectionSets.sets.slice(0, renderedSets).map((set) => {
                const percent = Math.max(0, Math.min(100, set.completionPercent));
                return (
                  <button
                    type="button"
                    className="collection-set-option"
                    key={set.setCode}
                    onClick={() => {
                      openSetStep();
                      showSetPlace({ mode: "card", set });
                    }}
                  >
                    <span className="set-tile-head">
                      <span aria-hidden="true">
                        <DeckSetIcon setCode={set.setCode} rarity={undefined} />
                      </span>
                      <span className="set-code">{set.setCode.toUpperCase()}</span>
                    </span>
                    <h3>{set.setName}</h3>
                    <p>
                      {set.releasedAt.state === "known"
                        ? `Released ${formatDate(set.releasedAt.value)}`
                        : "Release date unknown"}
                    </p>
                    <div
                      className="collection-progress"
                      role="progressbar"
                      aria-label={`${set.setName} completion`}
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.round(percent)}
                      aria-valuetext={`${set.ownedCards.toLocaleString()} of ${set.totalCards.toLocaleString()} cards collected, ${percent.toFixed(1)} percent`}
                    >
                      <span style={{ width: `${percent}%` }} />
                    </div>
                    <strong>
                      {set.ownedCards.toLocaleString()} / {set.totalCards.toLocaleString()} · {percent.toFixed(1)}%
                    </strong>
                  </button>
                );
              })}
            </div>
            <LoadMore
              hasMore={collectionSetsHasMore}
              loading={collectionSetState !== "ready" || loadingMoreSets}
              failed={loadMoreSetsFailed}
              onLoad={() => void loadCollectionSets(loadedSets)}
              shown={renderedSets}
              total={collectionSets.totalSets}
            />
          </>
        )}
        {collectionSearchMode === "card" &&
          collectionState === "ready" &&
          collection &&
          !collection.activeSnapshotId && (
            <div className="collection-empty">
              <Icon name="list" className="collection-empty-icon" />
              <h3>No cards are active in this collection</h3>
              <p>Imports are started from the Collections overview.</p>
            </div>
          )}
      </section>

      {routedLotId && copiesPreviewIndex < 0 && routedLotState === "loading" && (
        <div className="route-preview-status" role="status">
          Loading collection card…
        </div>
      )}
      {routedLotId && copiesPreviewIndex < 0 && routedLotState === "error" && (
        <div className="route-preview-status route-preview-status--error" role="alert">
          <span>{routedLotMessage}</span>
          <button type="button" onClick={onCloseLot}>
            Close
          </button>
        </div>
      )}
      {routedLotId && previewItems && (copiesPreviewIndex >= 0 || routedLotState === "ready") ? (
        <CollectionImagePreview
          items={previewItems}
          initialIndex={previewInitialIndex}
          onClose={onCloseLot}
          onNavigate={onReplaceLot}
          writeToken={writeToken}
          collectionId={named ? existingCollectionId : undefined}
          expectedActiveSnapshotId={collection?.activeSnapshotId ?? null}
          onCorrected={(result) => {
            // Keep the open preview on the corrected lot while the full page
            // reload fetches its new image, price and binder totals.
            setCopiesPreview((current) =>
              current
                ? {
                    ...current,
                    items: current.items.map((entry) =>
                      entry.lotId === result.replacedLotId
                        ? { ...entry, lotId: result.lotId, printingId: result.printingId, finish: result.finish }
                        : entry,
                    ),
                  }
                : current,
            );
            setCollection((current) =>
              current
                ? {
                    ...current,
                    activeSnapshotId: result.snapshotId,
                    items: current.items.map((entry) =>
                      entry.lotId === result.replacedLotId
                        ? { ...entry, lotId: result.lotId, printingId: result.printingId, finish: result.finish }
                        : entry,
                    ),
                  }
                : current,
            );
            onReplaceLot(result.lotId);
            void loadCollection(0, loadedRows.current);
          }}
        />
      ) : null}

      {cardActions && (
        <AddToDeckAction
          ref={wishlistAction}
          menuOnly
          writeToken={writeToken}
          card={{
            cardName: wishlistCard.current?.cardName ?? "",
            printingId: wishlistCard.current?.printingId,
            finish: wishlistCard.current?.finish,
          }}
        />
      )}
      {cardMenu && (
        <ContextMenu
          key={`${cardMenu.item.lotId}:${cardMenu.x}:${cardMenu.y}`}
          label={`${cardMenu.item.displayName ?? cardMenu.item.cardName} actions`}
          x={cardMenu.x}
          y={cardMenu.y}
          actions={[
            ...(["move", "copy"] as const).map((action) => ({
              label: action === "move" ? "Move to binder…" : "Copy to binder…",
              onSelect: () => openMenuTransfer(action),
              disabled: hasOtherBinder === false,
              title: hasOtherBinder === false ? "There is no other binder." : undefined,
            })),
            {
              label: "Add to wishlist…",
              onSelect: () => wishlistAction.current?.openWishlistAt(cardMenu.x, cardMenu.y, cardMenu.trigger),
            },
            { label: "Remove from binder…", onSelect: () => openMenuTransfer("remove"), danger: true },
          ]}
          onClose={(restoreFocus) => {
            setCardMenu(null);
            if (restoreFocus) cardMenu.trigger.focus({ preventScroll: true });
          }}
        />
      )}
      {transfer && existingCollectionId && (
        <CollectionLotTransferDialog
          {...transfer}
          collectionId={existingCollectionId}
          binderName={currentDisplayName}
          writeToken={writeToken}
          onClose={() => setTransfer(null)}
          onReload={() => {
            setTransfer(null);
            if (transfer.fromCopies) setCopiesDialog(null);
            notifyCollectionPublicationChanged();
          }}
          onDone={(result, targetName) => finishTransfer(transfer.item, result, targetName)}
        />
      )}
      {bulkDialog && existingCollectionId && (
        <>
          {(bulkDialog.kind === "move" || bulkDialog.kind === "copy") && (
            <CollectionLotBulkTransferDialog
              key={bulkDialog.kind}
              action={bulkDialog.kind}
              count={bulkDialog.count}
              lots={bulkDialog.lots}
              collectionId={existingCollectionId}
              expectedActiveSnapshotId={bulkDialog.expectedActiveSnapshotId}
              writeToken={writeToken}
              trigger={bulkDialog.trigger}
              onClose={() => setBulkDialog(null)}
              onReload={reloadAfterBulkConflict}
              onDone={(result, targetName) =>
                finishBulk(
                  result,
                  `${bulkDialog.kind === "move" ? "Moved" : "Copied"} ${cardCountText(bulkDialog.count)} to ${targetName ?? ""}`,
                )
              }
            />
          )}
          {bulkDialog.kind === "edit" && (
            <CollectionLotBulkEditDialog
              key="edit"
              count={bulkDialog.count}
              lots={bulkDialog.lots}
              collectionId={existingCollectionId}
              expectedActiveSnapshotId={bulkDialog.expectedActiveSnapshotId}
              writeToken={writeToken}
              trigger={bulkDialog.trigger}
              onClose={() => setBulkDialog(null)}
              onReload={reloadAfterBulkConflict}
              onDone={(result) => finishBulk(result, `Changed ${cardCountText(bulkDialog.count)}`)}
            />
          )}
          {bulkDialog.kind === "remove" && (
            <CollectionLotBulkRemoveDialog
              key="remove"
              count={bulkDialog.count}
              lots={bulkDialog.lots}
              collectionId={existingCollectionId}
              expectedActiveSnapshotId={bulkDialog.expectedActiveSnapshotId}
              writeToken={writeToken}
              trigger={bulkDialog.trigger}
              onClose={() => setBulkDialog(null)}
              onReload={reloadAfterBulkConflict}
              onDone={(result) => finishBulk(result, `Removed ${cardCountText(bulkDialog.count)}`)}
            />
          )}
        </>
      )}
      {copiesDialog?.item.oracleId && (
        <CollectionCopiesDialog
          title={copiesTitle}
          subtitle={copiesSubtitle}
          basePath={basePath}
          named={named}
          collectionId={existingCollectionId}
          query={collectionListQuery}
          oracleId={copiesDialog.item.oracleId}
          writeToken={writeToken}
          refreshKey={collection?.activeSnapshotId ?? ""}
          onClose={closeCopiesDialog}
          onChoose={chooseCopy}
        />
      )}
      {collectionFilterOverlayOpen && (
        <div
          className="filter-overlay collection-filter-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby={`${idPrefix}-filters-title`}
        >
          <button
            type="button"
            className="filter-overlay-backdrop"
            aria-label="Dismiss filters"
            onClick={closeCollectionFilters}
          />
          <div
            className="filter-overlay-panel"
            ref={collectionFilterOverlay}
            onKeyDown={(event) => containFocus(event.currentTarget, event)}
          >
            <button
              type="button"
              className="preview-close filter-overlay-close"
              onClick={closeCollectionFilters}
              aria-label="Close filters"
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
            <CollectionFilterPanel
              idPrefix={`${idPrefix}-filters`}
              filters={collectionFilters}
              sort={collectionSort}
              direction={collectionDirection}
              resultCount={collection?.matchingQuantity}
              loading={collectionSearching || collectionState !== "ready"}
              onClose={closeCollectionFilters}
              onChange={(filters) => {
                setCollectionFilters(filters);
                setCollectionPreviewIndex(null);
              }}
              onApplySort={(sort, direction) => {
                applyBinderSort(sort, direction);
                setCollectionPreviewIndex(null);
              }}
            />
          </div>
        </div>
      )}
      {bulkUndo && active && (
        <div className="deck-undo-toast deck-action-notice collection-undo-toast" role="status" aria-live="polite">
          <span>{bulkUndo.text}</span>
          {bulkUndo.undo && (
            <button type="button" disabled={bulkUndoBusy} onClick={() => void undoBulk()}>
              <span>Undo</span>
            </button>
          )}
          <button type="button" aria-label="Dismiss" onClick={() => setBulkUndo(null)}>
            <Icon name="close" className="ui-icon--button" />
          </button>
        </div>
      )}
    </section>
  );
}
