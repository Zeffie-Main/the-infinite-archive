import { apiHealthSchema } from "@mtg-tool/shared";
import { StrictMode, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { applyAccentPreference, readAccentPreference } from "./accent-preference.js";
import { onServiceState, parseWire, readApiJson } from "./api/client.js";
import { AppErrorBoundary } from "./app-error-boundary.js";
import { followCardSize } from "./card-size-preference.js";
import { CardsScreen } from "./cards/CardsScreen.js";
import { requireBrowserResult } from "./cards/printing-wire.js";
import { RoutePreviewStatus } from "./cards/route-preview-status.js";
import { ChatPanel } from "./chat/chat-panel.js";
import { CollectionOverview } from "./collection/CollectionOverview.js";
import { CollectionScreen, type CollectionScreenScope } from "./collection/CollectionScreen.js";
import { CollectionCardMergeDialog } from "./collection/collection-card-merge-dialog.js";
import { CollectionPriceResetDialog, priceResetNotice } from "./collection/collection-price-reset-dialog.js";
import { CollectionMergeDialog, type MergeTarget } from "./collection/collection-merge-dialog.js";
import { collectionPublicationChangedEvent } from "./collection/collection-publication-signal.js";
import {
  type RetirementTarget,
  useCollectionRetirementController,
} from "./collection/collection-retirement-controller.js";
import {
  CollectionRetirementDialog,
  CollectionRetirementErrorNotice,
} from "./collection/collection-retirement-dialog.js";
import { DeckCardDetails } from "./decks/deck-card-details.js";
import { keepShownOrderForDeck } from "./decks/deck-navigation.js";
import type { DeckSaveState } from "./decks/edit-buffer.js";
import { type DeckCardNavigation, type DeckEditorActions, DecksScreen } from "./decks.js";
import { applyFoilPreference, readFoilPreference } from "./foil-preference.js";
import { HomeScreen } from "./home/home.js";
import { AutomaticBackupReminder, useAutomaticBackupReminder } from "./maintenance/automatic-backup-reminder.js";
import { emptyCatalogServiceText, FirstRunNotice, isFirstRunNoticeVisible } from "./maintenance/first-run-notice.js";
import { MaintenanceGear } from "./maintenance/maintenance-gear.js";
import { useMaintenance } from "./maintenance/useMaintenance.js";
import { applyMotionPreference, readMotionPreference } from "./motion-preference.js";
import {
  type AppRoute,
  askBeforeLeaving,
  collectionDeckHash,
  collectionDecksHash,
  collectionLotHash,
  collectionMainHash,
  collectionOverviewHash,
  deckHash,
  deckPrintingHash,
  hashChangeVetoed,
  namedCollectionHash,
  namedCollectionLotHash,
  parseAppRoute,
  parseSettingsSection,
  preconExploreHash,
  preconPrintingHash,
  type SettingsSection,
  wishlistHash,
  wishlistPrintingHash,
} from "./navigation.js";
import type { Finish } from "./printing-groups.js";
import { RuleBookScreen } from "./rule-book/rule-book-screen.js";
import { type BuildState, buildNoticeText, readBuildState } from "./shared/build-status.js";
import { TradesScreen } from "./trades/TradesScreen.js";
import { WishlistScreen } from "./wishlist/WishlistScreen.js";
import "./styles.css";
import "./guild-themes.css";
import "./light-theme.css";
import "./shared/browse-layout.css";
import "./shared/sheet.css";
import { applyViewportScale } from "./shared/viewport-scale.js";
import { applyStartScreen, rememberStartScreen } from "./start-screen-preference.js";
import { applyThemePreference, readThemePreference } from "./theme-preference.js";
import { PageScrollbar } from "./shared/page-scrollbar.js";
import { hasWindowControls, WindowControls, windowDragProps } from "./shared/window-controls.js";

function App() {
  const backupReminder = useAutomaticBackupReminder();
  const [settingsSection, setSettingsSection] = useState(() => parseSettingsSection(window.location.hash));
  const [route, setRoute] = useState<AppRoute>(() => parseAppRoute(window.location.hash));
  const activeView = route.view;
  const activeDeckId = route.view === "decks" ? (route.deckId ?? "") : "";
  const activePreconId = route.view === "decks" ? route.preconId : undefined;
  const activeWishlistId = route.view === "wishlist" ? route.wishlistId : undefined;
  const activeTradeId = route.view === "trades" ? route.tradeId : undefined;
  // A card-details overlay belongs to the saved deck, read-only precon or wishlist still underneath it.
  const activeCardOwner = activePreconId
    ? ({ kind: "precon", id: activePreconId } as const)
    : activeDeckId
      ? ({ kind: "deck", id: activeDeckId } as const)
      : activeWishlistId
        ? ({ kind: "wishlist", id: activeWishlistId } as const)
        : null;
  const collectionRoute = route.view === "collection" ? route : null;
  const activeCollectionScope: CollectionScreenScope | null =
    collectionRoute?.scope === "named" && collectionRoute.collectionId
      ? { kind: "named", collectionId: collectionRoute.collectionId }
      : collectionRoute?.scope === "main"
        ? { kind: "main" }
        : null;
  const activeCollectionKey = activeCollectionScope
    ? activeCollectionScope.kind === "named"
      ? `named-${activeCollectionScope.collectionId}`
      : activeCollectionScope.kind
    : null;
  // A late retirement acknowledgement may only navigate when the same visible
  // collection route is still selected. The ref is updated with the render so
  // it never depends on an outdated closure.
  const routeRef = useRef(route);
  routeRef.current = route;
  // Pinned bars below the top bar ride on its real height, which grows when the
  // service status wraps at narrow widths.
  const topbar = useRef<HTMLElement>(null);
  useEffect(() => {
    const element = topbar.current;
    if (!element) return;
    const root = document.documentElement;
    const sync = () => root.style.setProperty("--topbar-height", `${element.offsetHeight}px`);
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(element);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--topbar-height");
    };
  }, []);
  // #collection/new is a compatibility alias for the overview import panel, not
  // a second import screen.
  const overviewActive =
    activeView === "collection" && (activeCollectionScope === null || collectionRoute?.scope === "new");
  const focusOverviewImport = activeView === "collection" && collectionRoute?.scope === "new";
  const [visitedCollectionOverview, setVisitedCollectionOverview] = useState(overviewActive);
  const [collectionScopes, setCollectionScopes] = useState<Array<{ key: string; scope: CollectionScreenScope }>>([]);
  // #535: a binder opened from the Collections list is a fresh visit. The count
  // is per scope, so opening another binder cannot disturb a retained screen.
  const [binderEntries, setBinderEntries] = useState<Record<string, number>>({});
  const openBinder = (key: string, hash: string) => {
    setBinderEntries((current) => ({ ...current, [key]: (current[key] ?? 0) + 1 }));
    window.location.hash = hash;
  };
  const [collectionOverviewSignal, setCollectionOverviewSignal] = useState(0);
  const [health, setHealth] = useState<"checking" | "available" | "empty" | "offline">("checking");
  const [buildState, setBuildState] = useState<BuildState>("current");
  const [writeToken, setWriteToken] = useState("");
  const [cardNameCount, setCardNameCount] = useState<number | null>(null);
  const [deckNavigation, setDeckNavigation] = useState<{
    owner: { kind: "deck" | "precon" | "wishlist"; id: string };
    items: DeckCardNavigation[];
    index: number;
  } | null>(null);
  const deckNavigationRef = useRef<{
    owner: { kind: "deck" | "precon" | "wishlist"; id: string };
    items: DeckCardNavigation[];
    index: number;
  } | null>(null);
  const deckEditorActionsRef = useRef<DeckEditorActions | null>(null);
  const deckNavigationRequestRef = useRef(0);
  const deckCardRequestRef = useRef<AbortController | null>(null);
  const [deckSaveState, setDeckSaveState] = useState<DeckSaveState>();
  const [deckCardError, setDeckCardError] = useState("");
  useEffect(
    () => () => {
      deckCardRequestRef.current?.abort();
      deckNavigationRequestRef.current += 1;
    },
    [activeView, activeDeckId],
  );
  const [browserOnline, setBrowserOnline] = useState(navigator.onLine);
  const [visitedTabs, setVisitedTabs] = useState(() => ({
    cards: route.view === "cards",
    collection: route.view === "collection",
    decks: route.view === "decks",
    wishlist: route.view === "wishlist",
    trades: route.view === "trades",
  }));
  // Bumped once when a catalog refresh succeeds. CollectionScreen watches it to
  // reload its own data (D068) instead of every tab refetching on every poll.
  const [collectionReloadSignal, setCollectionReloadSignal] = useState(0);
  const [renamedBinder, setRenamedBinder] = useState<{ collectionId: string; displayName: string } | null>(null);
  const [validationReloadSignal, setValidationReloadSignal] = useState(0);

  const healthController = useRef<AbortController | null>(null);
  const readHealth = useCallback(() => {
    healthController.current?.abort();
    const controller = new AbortController();
    healthController.current = controller;
    readApiJson("/api/health", { signal: controller.signal })
      .then((body) => parseWire(apiHealthSchema, body))
      .then((body) => {
        if (controller.signal.aborted) return;
        setWriteToken(body.writeToken);
        setCardNameCount(body.catalog?.distinctCardNames ?? null);
        setHealth(body.catalog ? "available" : "empty");
      })
      .catch((error) => {
        if (!controller.signal.aborted && (error as Error).name !== "AbortError") setHealth("offline");
      });
  }, []);
  useEffect(() => {
    readHealth();
    return () => {
      healthController.current?.abort();
      healthController.current = null;
    };
  }, [activeView, readHealth]);
  // One lost request does not mean the service stopped: ask it before showing "offline".
  useEffect(() => onServiceState(readHealth), [readHealth]);
  // While the service is down, keep asking until it answers so the dot recovers.
  useEffect(() => {
    if (health !== "offline") return;
    const timer = window.setInterval(readHealth, 5_000);
    return () => window.clearInterval(timer);
  }, [health, readHealth]);

  // The shell is shared by every tab. Poll while visible and re-read on focus so
  // a build finished while the app is open becomes visible without a reload;
  // failed or unavailable reads keep the notice quiet.
  useEffect(() => {
    const controller = new AbortController();
    let request = 0;
    const read = () => {
      if (document.visibilityState === "hidden") return;
      const current = ++request;
      readBuildState(AbortSignal.any([controller.signal, AbortSignal.timeout(10_000)]))
        .then((state) => {
          if (current === request) setBuildState(state);
        })
        .catch(() => {
          if (current === request) setBuildState("current");
        });
    };
    read();
    const timer = window.setInterval(read, 15_000);
    const onFocus = () => read();
    const onVisibility = () => {
      if (document.visibilityState === "visible") read();
    };
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      request += 1;
      controller.abort();
      window.clearInterval(timer);
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, []);

  useEffect(() => {
    const updateConnection = () => setBrowserOnline(navigator.onLine);
    window.addEventListener("online", updateConnection);
    window.addEventListener("offline", updateConnection);
    return () => {
      window.removeEventListener("online", updateConnection);
      window.removeEventListener("offline", updateConnection);
    };
  }, []);

  useEffect(() => {
    const updateView = (event: HashChangeEvent) => {
      if (hashChangeVetoed(event)) return;
      const section = parseSettingsSection(window.location.hash);
      setSettingsSection(section);
      if (!section) setRoute(parseAppRoute(window.location.hash));
    };
    window.addEventListener("hashchange", updateView);
    return () => window.removeEventListener("hashchange", updateView);
  }, []);

  const openSettings = (section?: SettingsSection) => {
    const hash = section ? `#settings/${section}` : "#settings";
    if (parseSettingsSection(window.location.hash)) {
      window.history.replaceState(window.history.state, "", hash);
    } else {
      window.history.pushState({ settingsFrom: window.location.hash }, "", hash);
    }
    setSettingsSection(section ?? "display");
  };

  const closeSettings = () => {
    if (typeof window.history.state?.settingsFrom === "string") {
      window.history.back();
    } else {
      window.history.replaceState(null, "", "#home");
      setRoute({ view: "home" });
      setSettingsSection(null);
    }
  };

  // Keep one mounted Collection explorer per visited collection so its filters,
  // sort, paging and pending responses survive tab switches, browser Back/Forward
  // and card-detail returns. An explicit binder-list open starts a fresh visit
  // (binderEntries); the scope object is recreated each render, so the stable key
  // is the real dependency and activeCollectionScope is intentionally absent.
  useEffect(() => {
    if (!activeCollectionScope || !activeCollectionKey) return;
    setCollectionScopes((current) =>
      current.some((entry) => entry.key === activeCollectionKey)
        ? current
        : [...current, { key: activeCollectionKey, scope: activeCollectionScope }],
    );
  }, [activeCollectionKey]);

  // The landing overview is mounted lazily on its first real visit and then
  // retained (hidden) so warm tab/detail round trips keep cached named/legacy
  // summaries; physical locations revalidate when the overview becomes visible.
  useEffect(() => {
    if (overviewActive) setVisitedCollectionOverview(true);
  }, [overviewActive]);

  useEffect(() => {
    if (route.view === "cards") setVisitedTabs((current) => (current.cards ? current : { ...current, cards: true }));
    if (route.view === "collection")
      setVisitedTabs((current) => (current.collection ? current : { ...current, collection: true }));
    if (route.view === "decks") setVisitedTabs((current) => (current.decks ? current : { ...current, decks: true }));
    if (route.view === "wishlist")
      setVisitedTabs((current) => (current.wishlist ? current : { ...current, wishlist: true }));
    if (route.view === "trades") setVisitedTabs((current) => (current.trades ? current : { ...current, trades: true }));
  }, [route.view]);

  useEffect(() => {
    if (route.view !== "rule-book") rememberStartScreen(route.view === "trades" ? "home" : route.view);
  }, [route.view]);

  const serviceAvailable = health === "available" || health === "empty";
  const onCatalogRefreshSucceeded = useCallback(() => setCollectionReloadSignal((current) => current + 1), []);
  // One controller for the whole shell: status reads, the running-state poller,
  // messages, and the guarded start/cancel writes all live here, so switching tabs
  // cannot duplicate a job, poller, message, or request.
  const onRulesRefreshSucceeded = useCallback(() => setValidationReloadSignal((current) => current + 1), []);
  const maintenance = useMaintenance({
    serviceAvailable,
    writeToken,
    onCatalogRefreshSucceeded,
    onRulesRefreshSucceeded,
  });
  // The legacy (combined) store reports no availability field; a selected split
  // store always does. With no catalog, only a first run looks like this.
  const firstRunMode = isFirstRunNoticeVisible(health, maintenance);

  // A retirement changes source inventory and physical/export targets even when
  // the write result is uncertain. Reuse the shell's existing invalidation
  // signals and the maintenance controller's collection-head invalidation hook
  // instead of inventing a second cache.
  const notifyCollectionChanged = maintenance.notifyCollectionChanged;
  const invalidateCollectionPublication = useCallback(() => {
    setCollectionOverviewSignal((current) => current + 1);
    setCollectionReloadSignal((current) => current + 1);
    setValidationReloadSignal((current) => current + 1);
    void notifyCollectionChanged();
  }, [notifyCollectionChanged]);

  // Registration writes run from the deck route, outside this shell's callbacks.
  // Reuse the same publication invalidation so the retained overview and any
  // mounted binder detail re-read their counts when the user returns.
  useEffect(() => {
    window.addEventListener(collectionPublicationChangedEvent, invalidateCollectionPublication);
    return () => window.removeEventListener(collectionPublicationChangedEvent, invalidateCollectionPublication);
  }, [invalidateCollectionPublication]);

  // Only a strict matching acknowledgement can navigate back, and only while
  // this exact named collection is still the visible route. Any closed dialog,
  // later navigation, or late callback has already been fenced by the controller.
  const onRetirementAcknowledged = useCallback((target: RetirementTarget) => {
    const current = routeRef.current;
    if (current.view !== "collection" || current.scope !== "named" || current.collectionId !== target.collectionId) {
      return;
    }
    window.location.hash = collectionOverviewHash();
  }, []);

  const collectionRetirement = useCollectionRetirementController({
    writeToken,
    currentOwnerKey: activeCollectionKey,
    onPublicationSettled: invalidateCollectionPublication,
    onRetired: onRetirementAcknowledged,
  });

  const [mergeTarget, setMergeTarget] = useState<(MergeTarget & { ownerHash: string }) | null>(null);
  const mergeOwner = useRef(mergeTarget);
  const [mergePending, setMergePending] = useState(false);
  const [mergedDestination, setMergedDestination] = useState<string | null>(null);
  const [cardMergeTarget, setCardMergeTarget] = useState<(MergeTarget & { ownerHash: string }) | null>(null);
  const cardMergeOwner = useRef(cardMergeTarget);
  const [cardMergePending, setCardMergePending] = useState(false);
  const [priceResetTarget, setPriceResetTarget] = useState<(MergeTarget & { ownerHash: string }) | null>(null);
  const priceResetOwner = useRef(priceResetTarget);
  const [priceResetPending, setPriceResetPending] = useState(false);
  const [priceResetNoticeText, setPriceResetNoticeText] = useState<string | null>(null);
  const collectionOverview = useRef<HTMLDivElement>(null);
  const binderWritePending = collectionRetirement.pending || mergePending || cardMergePending || priceResetPending;
  const openMerge = (target: MergeTarget) => {
    if (
      !mergeOwner.current &&
      !cardMergeOwner.current &&
      !priceResetOwner.current &&
      !binderWritePending &&
      !collectionRetirement.confirmation &&
      writeToken
    ) {
      const owner = { ...target, ownerHash: window.location.hash };
      mergeOwner.current = owner;
      setMergeTarget(owner);
    }
  };
  const openCardMerge = (target: MergeTarget) => {
    if (
      !mergeOwner.current &&
      !cardMergeOwner.current &&
      !priceResetOwner.current &&
      !binderWritePending &&
      !collectionRetirement.confirmation &&
      writeToken
    ) {
      const owner = { ...target, ownerHash: window.location.hash };
      cardMergeOwner.current = owner;
      setCardMergeTarget(owner);
    }
  };
  const openPriceReset = (target: MergeTarget) => {
    if (
      !mergeOwner.current &&
      !cardMergeOwner.current &&
      !priceResetOwner.current &&
      !binderWritePending &&
      !collectionRetirement.confirmation &&
      writeToken
    ) {
      const owner = { ...target, ownerHash: window.location.hash };
      priceResetOwner.current = owner;
      setPriceResetTarget(owner);
    }
  };
  const closeMerge = () => {
    mergeOwner.current = null;
    setMergeTarget(null);
  };
  const closeCardMerge = () => {
    cardMergeOwner.current = null;
    setCardMergeTarget(null);
  };
  const closePriceReset = () => {
    priceResetOwner.current = null;
    setPriceResetTarget(null);
  };

  useEffect(() => {
    if (!mergeTarget) return;
    const leave = () => {
      if (!parseSettingsSection(window.location.hash) && window.location.hash !== mergeTarget.ownerHash) closeMerge();
    };
    window.addEventListener("hashchange", leave);
    leave();
    return () => window.removeEventListener("hashchange", leave);
  }, [mergeTarget, route]);

  useEffect(() => {
    if (!cardMergeTarget) return;
    const leave = () => {
      if (!parseSettingsSection(window.location.hash) && window.location.hash !== cardMergeTarget.ownerHash)
        closeCardMerge();
    };
    window.addEventListener("hashchange", leave);
    leave();
    return () => window.removeEventListener("hashchange", leave);
  }, [cardMergeTarget, route]);

  useEffect(() => {
    if (!priceResetTarget) return;
    const leave = () => {
      if (!parseSettingsSection(window.location.hash) && window.location.hash !== priceResetTarget.ownerHash)
        closePriceReset();
    };
    window.addEventListener("hashchange", leave);
    leave();
    return () => window.removeEventListener("hashchange", leave);
  }, [priceResetTarget, route]);

  useEffect(() => {
    if (!overviewActive || !mergedDestination) return;
    const overview = collectionOverview.current;
    const destination = overview?.querySelector<HTMLAnchorElement>(`[data-collection-id="${mergedDestination}"] a`);
    (destination ?? overview?.querySelector<HTMLElement>(".collection-overview"))?.focus();
    setMergedDestination(null);
  }, [overviewActive, mergedDestination]);

  const deckCardPrintingId = route.view === "decks" || route.view === "wishlist" ? route.printingId : undefined;
  useEffect(() => setDeckCardError(""), [route]);
  // The row that opened the card can be gone or replaced by the time it closes; the last one shown takes the focus.
  const deckCardOpen = Boolean(activeCardOwner && deckCardPrintingId);
  const lastDeckCard = useRef("");
  if (deckCardOpen && (route.view === "decks" || route.view === "wishlist")) lastDeckCard.current = route.entryId ?? "";
  useEffect(() => {
    if (!deckCardOpen) return;
    return () => {
      const entryId = CSS.escape(lastDeckCard.current);
      if (entryId && document.activeElement === document.body)
        document
          .querySelector<HTMLElement>(`[data-entry-id="${entryId}"], [data-token-id="${entryId}"] button`)
          ?.focus();
    };
  }, [deckCardOpen]);

  const pushOverlayRoute = (hash: string) => {
    window.history.pushState({ ...window.history.state, mtgToolOverlay: true }, "", hash);
    setRoute(parseAppRoute(hash));
  };
  const closeOverlayRoute = (fallbackHash: string) => {
    if (window.history.state?.mtgToolOverlay) window.history.back();
    else window.location.hash = fallbackHash;
  };
  const closeCardPreview = () => {
    deckNavigationRequestRef.current += 1;
    deckCardRequestRef.current?.abort();
    setDeckCardError("");
    if ((route.view === "decks" || route.view === "wishlist") && route.printingId)
      closeOverlayRoute(
        route.view === "decks" && activeDeckId
          ? route.fromCollection
            ? collectionDeckHash(activeDeckId)
            : deckHash(activeDeckId)
          : activePreconId
            ? preconExploreHash(activePreconId)
            : activeWishlistId
              ? wishlistHash(activeWishlistId)
              : "#cards",
      );
  };
  const pushCardsRoute = (hash: string) => {
    window.history.pushState({ ...window.history.state, mtgToolOverlay: true }, "", hash);
    setRoute(parseAppRoute(hash));
  };
  const replaceRoute = (hash: string) => {
    window.history.replaceState({ ...window.history.state, mtgToolOverlay: false }, "", hash);
    setRoute(parseAppRoute(hash));
  };
  /** The address of one card's details over the deck, precon or wishlist that is open. */
  const cardOwnerHash = (printingId: string, entryId?: string) => {
    if (activeCardOwner?.kind === "precon") return preconPrintingHash(activeCardOwner.id, printingId, entryId);
    if (activeCardOwner?.kind === "wishlist") return wishlistPrintingHash(activeCardOwner.id, printingId, entryId);
    return deckPrintingHash(
      activeDeckId,
      printingId,
      entryId,
      route.view === "decks" ? route.fromCollection : undefined,
    );
  };
  const showDeckCard = (printingId: string, entryId?: string) => {
    const hash = cardOwnerHash(printingId, entryId);
    window.history.replaceState({ ...window.history.state, mtgToolOverlay: true }, "", hash);
    setRoute(parseAppRoute(hash));
  };
  /** A token's row is named after its printing, so a new one renames it in the tokens being stepped through. */
  const replaceDeckToken = (entryId: string, printingId: string, tokenId: string) => {
    const current = deckNavigationRef.current;
    if (!current) return;
    const navigation = {
      ...current,
      items: current.items.map((item) =>
        item.token && item.entryId === entryId ? { ...item, entryId: tokenId, oracleId: tokenId, printingId } : item,
      ),
    };
    deckNavigationRef.current = navigation;
    setDeckNavigation(navigation);
    showDeckCard(printingId, tokenId);
  };
  const openDeckCard = async (
    reference: { oracleId: string; printingId?: string; finish?: Finish },
    items: DeckCardNavigation[],
    index: number,
  ) => {
    const owner = activeCardOwner;
    if (!owner) return;
    deckCardRequestRef.current?.abort();
    const controller = new AbortController();
    deckCardRequestRef.current = controller;
    const request = ++deckNavigationRequestRef.current;
    let printingId = reference.printingId;
    if (!printingId) {
      try {
        const body = requireBrowserResult(
          await readApiJson<unknown>(
            `/api/cards/printings?oracleId=${encodeURIComponent(reference.oracleId)}&currency=USD`,
            { signal: AbortSignal.any([controller.signal, AbortSignal.timeout(30_000)]) },
          ),
        );
        printingId = body.card.resolvedPrintingId ?? body.variants[0]?.printingId;
      } catch (error) {
        if (controller.signal.aborted || request !== deckNavigationRequestRef.current) return;
        setDeckCardError((error as Error).message);
        return;
      }
    }
    if (controller.signal.aborted || request !== deckNavigationRequestRef.current) return;
    if (printingId) {
      const navigation = { owner, items, index };
      deckNavigationRef.current = navigation;
      setDeckNavigation(navigation);
      pushOverlayRoute(cardOwnerHash(printingId, items[index]?.entryId));
    }
  };

  const navigateDeckCard = async (offset: number) => {
    const current = deckNavigationRef.current;
    const owner = activeCardOwner;
    if (
      !current ||
      !owner ||
      current.owner.kind !== owner.kind ||
      current.owner.id !== owner.id ||
      current.items.length === 0
    )
      return;
    const index = (current.index + offset + current.items.length) % current.items.length;
    const navigation = { ...current, index };
    const request = ++deckNavigationRequestRef.current;
    deckNavigationRef.current = navigation;
    setDeckNavigation(navigation);
    const target = navigation.items[index];
    if (!target) return;
    let printingId = target.printingId;
    if (!printingId) {
      try {
        const body = requireBrowserResult(
          await readApiJson<unknown>(
            `/api/cards/printings?oracleId=${encodeURIComponent(target.oracleId)}&currency=USD`,
          ),
        );
        if (request !== deckNavigationRequestRef.current) return;
        printingId = body.card.resolvedPrintingId ?? body.variants[0]?.printingId;
      } catch (error) {
        if (request !== deckNavigationRequestRef.current) return;
        setDeckCardError((error as Error).message);
        return;
      }
    }
    if (request !== deckNavigationRequestRef.current) return;
    if (printingId) {
      showDeckCard(printingId, target.entryId);
    }
  };

  const onDeckEntriesLoaded = useCallback(
    (loadedDeckId: string, loadedItems: DeckCardNavigation[]) => {
      setDeckNavigation((current) => {
        const sameOwner = current?.owner.kind === "deck" && current.owner.id === loadedDeckId;
        // The overlay route reloads the deck; a token preview keeps its own visible-token sequence.
        if (sameOwner && current.items.some((item) => item.token)) return current;
        // The editor opens a no-printing entry on its facts' default printing; keep it across reloads.
        const defaults = new Map(
          sameOwner
            ? current.items.flatMap((item) =>
                !item.printingLocked && item.printingId ? [[item.entryId, item.printingId] as const] : [],
              )
            : [],
        );
        const shownItems = keepShownOrderForDeck(
          current,
          loadedDeckId,
          loadedItems,
          route.view === "decks" && route.deckId === loadedDeckId && Boolean(route.printingId),
        );
        const items = shownItems.map((item) =>
          item.printingId || !defaults.has(item.entryId) ? item : { ...item, printingId: defaults.get(item.entryId) },
        );
        const routeIndex =
          route.view === "decks" && route.deckId === loadedDeckId && route.printingId
            ? items.findIndex((item) =>
                route.entryId ? item.entryId === route.entryId : item.printingId === route.printingId,
              )
            : -1;
        const sameItems =
          sameOwner &&
          current.items.length === items.length &&
          current.items.every(
            (item, index) =>
              item.entryId === items[index]?.entryId &&
              item.quantity === items[index]?.quantity &&
              item.printingLocked === items[index]?.printingLocked &&
              item.board === items[index]?.board &&
              item.printingId === items[index]?.printingId &&
              item.finish === items[index]?.finish &&
              item.editable === items[index]?.editable,
          );
        if (sameItems) {
          const navigation =
            routeIndex >= 0 && current.index !== routeIndex ? { ...current, index: routeIndex } : current;
          deckNavigationRef.current = navigation;
          return navigation;
        }
        const navigation = {
          owner: { kind: "deck" as const, id: loadedDeckId },
          items,
          index: routeIndex >= 0 ? routeIndex : 0,
        };
        deckNavigationRef.current = navigation;
        return navigation;
      });
    },
    [route],
  );

  const buildNotice = buildNoticeText(buildState);
  const emptyServiceText = health === "empty" ? emptyCatalogServiceText(maintenance.catalogMaintenance?.refresh) : null;
  const serviceState =
    health === "checking"
      ? { text: "Checking the card list", hidden: true }
      : health === "available"
        ? browserOnline
          ? { text: "Cards ready", hidden: true }
          : { text: "Offline. Showing saved cards.", hidden: false }
        : health === "empty"
          ? { text: emptyServiceText!, hidden: false }
          : { text: "The app isn't answering", hidden: false };
  const serviceStateClass =
    (health === "available" && browserOnline) || emptyServiceText === "Card list ready"
      ? "available"
      : emptyServiceText === "Setting up the card list"
        ? "busy"
        : "offline";
  const desktopWindow = hasWindowControls();
  const dragProps = windowDragProps();
  const ownDeckNavigation =
    deckNavigation &&
    activeCardOwner &&
    deckNavigation.owner.kind === activeCardOwner.kind &&
    deckNavigation.owner.id === activeCardOwner.id
      ? deckNavigation
      : undefined;
  const routedEntryId = route.view === "decks" || route.view === "wishlist" ? route.entryId : undefined;
  const linkedDeckCards = ownDeckNavigation?.items.filter((item) =>
    routedEntryId ? item.entryId === routedEntryId : item.printingId === deckCardPrintingId,
  );
  const steppedDeckCard = ownDeckNavigation?.items[ownDeckNavigation.index];
  const shownDeckCard =
    steppedDeckCard && linkedDeckCards?.includes(steppedDeckCard) ? steppedDeckCard : linkedDeckCards?.[0];

  return (
    <div className="app-shell">
      <header
        ref={topbar}
        className={`topbar topbar--maintenance${desktopWindow ? " topbar--window-controls" : ""}${dragProps.onPointerDown ? " topbar--app-drag" : ""}`}
        {...dragProps}
      >
        <a
          className="brand"
          href="/"
          aria-label="The Infinite Archive home"
          onClick={(event) => {
            // The brand is a full page load, so a plain same-tab activation (click or Enter) asks first; modified clicks and a clean draft keep the native link.
            const plain = event.button === 0 && !(event.ctrlKey || event.metaKey || event.shiftKey || event.altKey);
            if (plain && !event.defaultPrevented && askBeforeLeaving(() => window.location.assign("/")))
              event.preventDefault();
          }}
        >
          <svg className="brand-mark" viewBox="0 0 34 34" aria-hidden="true" focusable="false">
            {/* Same drawing as the desktop icon (apps/desktop/build/icon.svg); ring and letters take the accent. */}
            <circle className="brand-mark-disc" cx="17" cy="17" r="17" />
            <circle className="brand-mark-ring" cx="17" cy="17" r="13.6" />
            <g className="brand-mark-gems">
              <circle cx="17" cy="3.4" r="2.85" fill="#f4ecd2" />
              <circle cx="29.934" cy="12.797" r="2.85" fill="#3f9be0" />
              <circle cx="24.994" cy="28.003" r="2.85" fill="#77727d" />
              <circle cx="9.006" cy="28.003" r="2.85" fill="#e2553b" />
              <circle cx="4.066" cy="12.797" r="2.85" fill="#3fa564" />
            </g>
            <path
              transform="translate(17 17) scale(1.16) translate(-17 -17)"
              d="M11.5 12.8H14.7M13.1 12.8v8.4M11.5 21.2H14.7M18.6 21.2 20.6 12.8l1.9 8.4"
            />
          </svg>
          <span>The Infinite Archive</span>
        </a>
        <nav aria-label="Primary navigation">
          <a className={activeView === "home" ? "nav-active" : ""} href="#home">
            Home
          </a>
          <a className={activeView === "cards" ? "nav-active" : ""} href="#cards">
            Cards
          </a>
          <a className={activeView === "collection" ? "nav-active" : ""} href="#collection">
            Collections
          </a>
          <a className={activeView === "decks" ? "nav-active" : ""} href="#decks">
            Decks
          </a>
          <a className={activeView === "wishlist" ? "nav-active" : ""} href="#wishlist">
            Wishlist
          </a>
          <a className={activeView === "trades" ? "nav-active" : ""} href="#trades">
            Trades
          </a>
        </nav>
        <div className="topbar-actions">
          {buildNotice && (
            <div className="build-notice" role="status" data-build-state={buildState}>
              {buildNotice}
            </div>
          )}
          <div
            className={`service-state service-state--${serviceStateClass}${serviceState.hidden ? " visually-hidden" : ""}`}
            role="status"
          >
            <span aria-hidden="true" /> {serviceState.text}
          </div>
          <MaintenanceGear
            section={settingsSection}
            onOpen={openSettings}
            onClose={closeSettings}
            controller={maintenance}
            browserOnline={browserOnline}
            writeToken={writeToken}
            collectionReloadSignal={collectionReloadSignal}
            renamedBinder={renamedBinder}
          />
          {desktopWindow && <WindowControls />}
        </div>
      </header>
      <AutomaticBackupReminder reminder={backupReminder} onOpenSettings={() => openSettings("backups")} />

      <main
        className={
          activeView === "cards"
            ? "main--cards"
            : activeView === "collection"
              ? "main--collection"
              : activeView === "home"
                ? "main--home"
                : activeView === "rule-book"
                  ? "main--rule-book"
                  : (activeView === "decks" && (activeDeckId || activePreconId)) || activeWishlistId || activeTradeId
                    ? "main--deck-detail"
                    : undefined
        }
      >
        {firstRunMode && (
          <FirstRunNotice
            catalogMaintenance={maintenance.catalogMaintenance}
            startRefresh={maintenance.startRefresh}
            browserOnline={browserOnline}
          />
        )}
        {activeView === "home" && (
          <HomeScreen
            writeToken={writeToken}
            catalogAvailable={health === "available"}
            refresh={maintenance.catalogMaintenance?.refresh ?? null}
          />
        )}
        {route.view === "rule-book" && <RuleBookScreen route={route} writeToken={writeToken} />}
        {(visitedTabs.cards || activeView === "cards") && (
          <CardsScreen
            writeToken={writeToken}
            route={route}
            active={activeView === "cards"}
            cardNameCount={cardNameCount}
            onPushCardsRoute={pushCardsRoute}
            onReplaceCard={(hash) => {
              window.history.replaceState(window.history.state, "", hash);
              setRoute(parseAppRoute(hash));
            }}
            onCloseCard={() => closeOverlayRoute("#cards")}
          />
        )}
        {visitedTabs.collection && (
          <>
            {activeView === "collection" && collectionRetirement.error && (
              <CollectionRetirementErrorNotice
                message={collectionRetirement.error}
                onDismiss={collectionRetirement.dismissError}
              />
            )}
            {/* Kept mounted after the first real overview visit so returning is
                instant, but the overview only reads while it is the visible
                screen; a scoped detail suppresses its aggregate reads. */}
            {(visitedCollectionOverview || overviewActive) && (
              <div ref={collectionOverview} hidden={!overviewActive} inert={!overviewActive}>
                <CollectionOverview
                  onSaved={backupReminder.afterSave}
                  active={overviewActive}
                  serviceAvailable={serviceAvailable}
                  writeToken={writeToken}
                  reloadSignal={collectionOverviewSignal + collectionReloadSignal}
                  focusImport={focusOverviewImport}
                  locationView={collectionRoute?.scope === "decks" ? "decks" : "binders"}
                  onSelectLocationView={(view) => {
                    replaceRoute(view === "decks" ? collectionDecksHash() : collectionOverviewHash());
                  }}
                  onSelectMain={() => openBinder("main", collectionMainHash())}
                  onSelectNamed={(collectionId) =>
                    openBinder(`named-${collectionId}`, namedCollectionHash(collectionId))
                  }
                  onBinderRenamed={(collectionId, displayName) => setRenamedBinder({ collectionId, displayName })}
                  onImportApplied={() => {
                    backupReminder.afterSave();
                    setCollectionOverviewSignal((current) => current + 1);
                  }}
                  retirementPending={binderWritePending}
                  onRequestMerge={openMerge}
                  onRequestCardMerge={openCardMerge}
                  onRequestPriceReset={openPriceReset}
                  onRequestRetire={collectionRetirement.open}
                  onCollectionChanged={() => {
                    // This signal refreshes named maintenance targets after a
                    // dispatched import settles, including an uncertain receipt.
                    setCollectionReloadSignal((current) => current + 1);
                    void maintenance.notifyCollectionChanged();
                  }}
                />
              </div>
            )}
            {collectionScopes.map(({ key, scope }) => {
              const active = activeView === "collection" && activeCollectionKey === key;
              const fallback =
                scope.kind === "named"
                  ? namedCollectionHash(scope.collectionId)
                  : scope.kind === "main"
                    ? collectionMainHash()
                    : collectionOverviewHash();
              return (
                <div key={key} hidden={!active} inert={!active}>
                  <CollectionScreen
                    onSaved={backupReminder.afterSave}
                    scope={scope}
                    active={active}
                    entrySignal={binderEntries[key] ?? 0}
                    writeToken={writeToken}
                    serviceAvailable={serviceAvailable}
                    browserOnline={browserOnline}
                    collectionReloadSignal={collectionReloadSignal}
                    renamedBinder={renamedBinder}
                    onBinderRenamed={(collectionId, displayName) => setRenamedBinder({ collectionId, displayName })}
                    routedLotId={active && route.view === "collection" ? route.lotId : undefined}
                    onOpenLot={(lotId) =>
                      pushOverlayRoute(
                        scope.kind === "named"
                          ? namedCollectionLotHash(scope.collectionId, lotId)
                          : collectionLotHash(lotId),
                      )
                    }
                    onReplaceLot={(lotId) => {
                      const hash =
                        scope.kind === "named"
                          ? namedCollectionLotHash(scope.collectionId, lotId)
                          : collectionLotHash(lotId);
                      window.history.replaceState({ ...window.history.state, mtgToolOverlay: true }, "", hash);
                      setRoute(parseAppRoute(hash));
                    }}
                    onCloseLot={() => closeOverlayRoute(fallback)}
                    onBackToCollections={() => {
                      window.location.hash = collectionOverviewHash();
                    }}
                    onOverviewChanged={() => setCollectionOverviewSignal((current) => current + 1)}
                    retirementPending={binderWritePending}
                    onRequestMerge={openMerge}
                    onRequestCardMerge={openCardMerge}
                    onRequestPriceReset={openPriceReset}
                    onRequestRetire={collectionRetirement.open}
                  />
                </div>
              );
            })}
          </>
        )}
        {visitedTabs.decks && (
          <div hidden={activeView !== "decks"}>
            <DecksScreen
              onSaved={backupReminder.afterSave}
              validationReloadSignal={validationReloadSignal}
              writeToken={writeToken}
              deckId={activeDeckId}
              openCardEntryId={route.view === "decks" ? route.entryId : undefined}
              preconId={activePreconId}
              catalogRequired={firstRunMode}
              onOpenDeck={(deckId) => {
                window.location.hash = deckHash(deckId);
              }}
              onBackToDecks={() => {
                // A deck opened from Collections > Decks returns to that tab; its
                // retained view state keeps the Decks list selected.
                window.location.hash = route.view === "decks" && route.fromCollection ? collectionDecksHash() : "decks";
              }}
              onOpenCard={(reference, items, index) => {
                void openDeckCard(reference, items, index);
              }}
              onDeckEntriesLoaded={onDeckEntriesLoaded}
              onEditorActionsReady={(actions) => {
                deckEditorActionsRef.current = actions;
                if (actions) setDeckSaveState(actions.saveState);
              }}
            />
          </div>
        )}
        {visitedTabs.wishlist && (
          <div hidden={activeView !== "wishlist"}>
            <WishlistScreen
              writeToken={writeToken}
              active={activeView === "wishlist"}
              wishlistId={activeWishlistId}
              catalogRequired={firstRunMode}
              onSaved={backupReminder.afterSave}
              onOpenCard={(reference, items, index) => {
                void openDeckCard(reference, items, index);
              }}
            />
          </div>
        )}
        {visitedTabs.trades && (
          <div hidden={activeView !== "trades"}>
            <TradesScreen
              writeToken={writeToken}
              active={activeView === "trades"}
              tradeId={activeTradeId}
              catalogRequired={firstRunMode}
              onSaved={backupReminder.afterSave}
            />
          </div>
        )}
      </main>
      {collectionRetirement.confirmation && (
        <CollectionRetirementDialog
          confirmation={collectionRetirement.confirmation}
          onCancel={collectionRetirement.close}
          onConfirm={collectionRetirement.confirm}
          onRefresh={collectionRetirement.refreshAfterProblem}
        />
      )}
      {mergeTarget && (
        <CollectionMergeDialog
          target={mergeTarget}
          writeToken={writeToken}
          onClose={closeMerge}
          onRefresh={() => {
            closeMerge();
            invalidateCollectionPublication();
          }}
          onPendingChange={setMergePending}
          onMerged={(result) => {
            invalidateCollectionPublication();
            if (mergeOwner.current !== mergeTarget || window.location.hash !== mergeTarget.ownerHash) return;
            closeMerge();
            setMergedDestination(result.destinationId);
            if (activeCollectionKey === `named-${result.sourceId}`) {
              window.location.hash = collectionOverviewHash();
            }
          }}
        />
      )}
      {cardMergeTarget && (
        <CollectionCardMergeDialog
          target={cardMergeTarget}
          writeToken={writeToken}
          onClose={closeCardMerge}
          onRefresh={() => {
            closeCardMerge();
            invalidateCollectionPublication();
          }}
          onPendingChange={setCardMergePending}
          onMerged={() => {
            invalidateCollectionPublication();
            closeCardMerge();
          }}
        />
      )}
      {priceResetTarget && (
        <CollectionPriceResetDialog
          target={priceResetTarget}
          writeToken={writeToken}
          onClose={closePriceReset}
          onRefresh={() => {
            closePriceReset();
            invalidateCollectionPublication();
          }}
          onPendingChange={setPriceResetPending}
          onReset={(result) => {
            invalidateCollectionPublication();
            closePriceReset();
            setPriceResetNoticeText(priceResetNotice(result.changedCopies));
          }}
        />
      )}
      {priceResetNoticeText && (
        <div className="deck-message" role="status">
          <span>{priceResetNoticeText}</span>
          <button type="button" onClick={() => setPriceResetNoticeText(null)}>
            Dismiss
          </button>
        </div>
      )}
      {activeCardOwner && deckCardPrintingId && !deckCardError && (
        <DeckCardDetails
          key={`${activeCardOwner.kind}-${activeCardOwner.id}`}
          owner={activeCardOwner.kind}
          items={ownDeckNavigation?.items}
          item={shownDeckCard}
          printingId={deckCardPrintingId}
          editor={() => deckEditorActionsRef.current}
          saveState={deckSaveState}
          writeToken={writeToken}
          onShow={showDeckCard}
          onTokenReplaced={replaceDeckToken}
          onStep={
            shownDeckCard && ownDeckNavigation!.items.length > 1 ? (offset) => void navigateDeckCard(offset) : undefined
          }
          onClose={closeCardPreview}
        />
      )}
      {activeCardOwner && deckCardError && (
        <RoutePreviewStatus error message={deckCardError} onClose={closeCardPreview} />
      )}
      <footer>
        <small>
          The Infinite Archive is unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed
          by Wizards. Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.
        </small>
      </footer>
      <PageScrollbar />
      <ChatPanel
        route={route}
        deckSaveState={deckSaveState}
        firstRun={firstRunMode}
        writeToken={writeToken}
        deckEditorActionsRef={deckEditorActionsRef}
      />
    </div>
  );
}

applyMotionPreference(readMotionPreference());
applyFoilPreference(readFoilPreference());
applyThemePreference(readThemePreference());
applyAccentPreference(readAccentPreference());
// Card drags use pointer events and file drops start outside the page, so the browser's own drag only ever shows a stray link or picture.
document.addEventListener("dragstart", (event) => event.preventDefault());
applyStartScreen();
applyViewportScale();
followCardSize();
const root = document.getElementById("root");
if (!root) throw new Error("Missing application root");
createRoot(root).render(
  <StrictMode>
    <AppErrorBoundary>
      <App />
    </AppErrorBoundary>
  </StrictMode>,
);
