import { type Finish, namedCollectionUndoResponseSchema, planSearch, removeSearchSpan } from "@mtg-tool/shared";
import { useEffect, useMemo, useRef, useState } from "react";
import { ApiError, parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { AddToBinderDialog } from "../collection/add-to-binder-dialog.js";
import { notifyCollectionPublicationChanged } from "../collection/collection-publication-signal.js";
import { AddToDeckAction } from "../decks/add-to-deck.js";
import { DeckSetIcon } from "../decks/deck-set-icon.js";
import { localImageSource } from "../image-source.js";
import { CardSizeSlider } from "../shared/card-size-slider.js";
import { Icon } from "../shared/icons.js";
import { QuickOptions } from "../shared/quick-options.js";
import { SearchChipWarning, SearchChips } from "../shared/search-chips.js";
import { SearchFilterPills } from "../shared/search-filter-panel.js";
import { BOOSTER_OPTIONS, type BoosterValue } from "../shared/search-filter-helpers.js";
import { SortDirectionButton } from "../shared/sort-direction-button.js";
import { useBrowseHeights } from "../shared/use-browse-heights.js";
import { useSetHistory } from "../shared/set-history.js";
import { CardDirectoryTile, cardDirectoryItemForPrinting } from "./card-directory.js";
import { CardView, readExactPrinting } from "./card-view.js";
import { type SavedSearch, sameCardsSearch, savedCardsSearch } from "./cards-search-state.js";
import { CatalogFilterPanel, catalogFilterChipLabel } from "./filters.js";
import { cardHash, cardPrintingHash } from "../navigation.js";
import { appendPrintingVariants, groupPrintingLanguages, requestedOrPreferredFinish } from "../printing-groups.js";
import { formatDate } from "../shared/formatting.js";
import { containFocus, focusFirstIn } from "../shared/modal-focus.js";
import { useSurfaceScroll } from "../scroll-restore.js";
import { LoadMore, useWholeRows } from "../shared/auto-load.js";
import type { AppRoute } from "../navigation.js";
import type {
  CardDirectoryItem,
  CardDirectoryPage,
  CardDirectoryView,
  CatalogFilter,
  LoadState,
  SearchMatch,
  SetBrowserResult,
  SetDirectoryPage,
  SetDirectorySort,
  SetMatch,
} from "../shared/types.js";

const CARD_BATCH_SIZE = 60;

function Metric({ value, label }: { value: number | string; label: string }) {
  return (
    <div className="metric">
      <strong>{typeof value === "number" ? value.toLocaleString() : value}</strong>
      <span>{label}</span>
    </div>
  );
}

type BinderAddTarget = {
  scope: "card" | "list";
  key: string;
  cardName: string;
  printingId: string;
  finish: Finish;
  finishes?: Finish[];
  setCode: string;
  collectorNumber: string;
  language?: string;
};

type BinderAddNotice = {
  scope: "card" | "list";
  key: string;
  text: string;
  undo?: { collectionId: string; snapshotId: string };
};

export function CardsScreen({
  writeToken,
  route,
  active,
  cardNameCount,
  onPushCardsRoute,
  onReplaceCard,
  onCloseCard,
}: {
  writeToken: string;
  route: AppRoute;
  active: boolean;
  cardNameCount: number | null;
  onPushCardsRoute: (hash: string) => void;
  /** Shows another card or printing in the open view, without a new history step. */
  onReplaceCard: (hash: string) => void;
  onCloseCard: () => void;
}) {
  const [saved] = useState(savedCardsSearch);
  const [query, setQuery] = useState(saved?.query ?? "");
  const [matches, setMatches] = useState<
    (SearchMatch & {
      flavorPrinting?: { setCode: string; collectorNumber: string; faceIndex?: number; smallImage?: boolean };
    })[]
  >([]);
  // A name-suggestion list dismissed by Tab, Escape or a click-away stays hidden
  // until the user types again or returns to the field.
  const [suggestionsClosed, setSuggestionsClosed] = useState(false);
  const [cardDirectory, setCardDirectory] = useState<CardDirectoryItem[]>([]);
  const [cardDirectoryTotal, setCardDirectoryTotal] = useState(0);
  const [cardDirectoryState, setCardDirectoryState] = useState<LoadState>("idle");
  const [cardDirectoryView, setCardDirectoryView] = useState<CardDirectoryView>("grid");
  const [cardDirectorySort, setCardDirectorySort] = useState<"name" | "rarity" | "price">(
    saved?.cardDirectorySort ?? "name",
  );
  const [cardDirectoryDirection, setCardDirectoryDirection] = useState<"asc" | "desc">(
    saved?.cardDirectoryDirection ?? "asc",
  );
  const [catalogFilters, setCatalogFilters] = useState<CatalogFilter[]>(saved?.catalogFilters ?? []);
  const [groupPrintings, setGroupPrintings] = useState(saved?.groupPrintings ?? true);
  const [digitalPlatforms, setDigitalPlatforms] = useState<CardDirectoryPage["digitalPlatforms"]>();
  const [catalogFilterOverlayOpen, setCatalogFilterOverlayOpen] = useState(false);
  const [setPrintingView, setSetPrintingView] = useState<CardDirectoryView>("grid");
  const [setPrintingSort, setSetPrintingSort] = useState<"number" | "name" | "price">(
    saved?.setPrintingSort ?? "number",
  );
  const [setPrintingDirection, setSetPrintingDirection] = useState<"asc" | "desc">(
    saved?.setPrintingDirection ?? (saved?.setPrintingSort === "price" ? "desc" : "asc"),
  );
  const [setBoosters, setSetBoosters] = useState<BoosterValue[]>([]);
  const [loadingMoreCards, setLoadingMoreCards] = useState(false);
  const [loadMoreCardsFailed, setLoadMoreCardsFailed] = useState(false);
  const [searchMode, setSearchMode] = useState<"card" | "set">(saved?.searchMode ?? "card");
  const [setTerm, setSetTerm] = useState("");
  const [setDirectory, setSetDirectory] = useState<SetMatch[]>([]);
  const [setDirectoryTotal, setSetDirectoryTotal] = useState(0);
  const [setDirectoryState, setSetDirectoryState] = useState<LoadState>("idle");
  const [setDirectorySort, setSetDirectorySort] = useState<SetDirectorySort>("release");
  const [setDirectoryDirection, setSetDirectoryDirection] = useState<"asc" | "desc">("desc");
  // The text the shown grid answers, so Enter never opens a set from older results.
  const [setDirectoryTerm, setSetDirectoryTerm] = useState("");
  const requestedSetTerm = useRef("");
  /** Search text whose Enter came before its sets did. */
  const openSetTerm = useRef<string | null>(null);
  const [setReleasedFrom, setSetReleasedFrom] = useState("");
  const [setReleasedTo, setSetReleasedTo] = useState("");
  const [setMinimumPrintingCount, setSetMinimumPrintingCount] = useState("");
  const [setMaximumPrintingCount, setSetMaximumPrintingCount] = useState("");
  const [loadingMoreSets, setLoadingMoreSets] = useState(false);
  const [loadMoreSetsFailed, setLoadMoreSetsFailed] = useState(false);
  const [searching, setSearching] = useState(false);
  const [selectedSet, setSelectedSet] = useState<SetMatch | null>(null);
  const [setResult, setSetResult] = useState<SetBrowserResult | null>(null);
  const [loadingMoreSet, setLoadingMoreSet] = useState(false);
  const [loadMoreSetFailed, setLoadMoreSetFailed] = useState(false);
  const [loadState, setLoadState] = useState<LoadState>("idle");
  const [message, setMessage] = useState("");
  const printingRequest = useRef<AbortController | null>(null);
  const setDirectoryRequest = useRef<AbortController | null>(null);
  const cardDirectoryRequest = useRef<AbortController | null>(null);
  const screenRef = useRef<HTMLDivElement | null>(null);
  const cardSearchInput = useRef<HTMLInputElement | null>(null);
  const cardSearchResults = useRef<HTMLUListElement | null>(null);
  const directoryGridRef = useRef<HTMLDivElement | null>(null);
  const setDirectoryGridRef = useRef<HTMLDivElement | null>(null);
  const printingGridRef = useRef<HTMLDivElement | null>(null);
  const catalogFilterOverlay = useRef<HTMLDivElement | null>(null);
  const catalogFilterTrigger = useRef<HTMLButtonElement | null>(null);
  const cardDirectoryParams = useRef("");
  const [submittedQuery, setSubmittedQuery] = useState(saved?.submittedQuery ?? "");
  const [searchDirectory, setSearchDirectory] = useState<CardDirectoryItem[]>([]);
  const [searchDirectoryTotal, setSearchDirectoryTotal] = useState(0);
  const [searchDirectoryState, setSearchDirectoryState] = useState<LoadState>("idle");
  const searchDirectoryParams = useRef("");
  const searchDirectoryRequest = useRef<AbortController | null>(null);
  const [loadingMoreSearchCards, setLoadingMoreSearchCards] = useState(false);
  const [loadMoreSearchCardsFailed, setLoadMoreSearchCardsFailed] = useState(false);
  // Retry after a failed directory or search reruns the same request.
  const [loadAttempt, setLoadAttempt] = useState(0);
  // A submitted name search stays a directory until the user edits the query.
  const searchActive = submittedQuery !== "" && query.trim() === submittedQuery;
  // Scryfall-style syntax in the box: keyword terms become filters beside the filter panel's.
  const searchPlan = useMemo(() => planSearch(query), [query]);
  const submittedPlan = useMemo(() => planSearch(submittedQuery), [submittedQuery]);
  const suggestionsVisible = searchMode === "card" && matches.length > 0 && !searchActive && !suggestionsClosed;
  // Arrow keys move into the list and between suggestions; Enter on a focused
  // suggestion picks it like a click.
  const moveSuggestionFocus = (from: Element | null, step: 1 | -1) => {
    const buttons = [...(cardSearchResults.current?.querySelectorAll<HTMLButtonElement>("button") ?? [])];
    if (buttons.length === 0) return;
    const index = from ? buttons.indexOf(from as HTMLButtonElement) : step === 1 ? -1 : 0;
    buttons[(index + step + buttons.length) % buttons.length]?.focus();
  };
  const closeCatalogFilters = () => {
    setCatalogFilterOverlayOpen(false);
    window.requestAnimationFrame(() => catalogFilterTrigger.current?.focus());
  };
  useEffect(() => {
    if (!catalogFilterOverlayOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") closeCatalogFilters();
    };
    window.addEventListener("keydown", onKeyDown);
    const frame = window.requestAnimationFrame(() => focusFirstIn(catalogFilterOverlay.current));
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.cancelAnimationFrame(frame);
    };
  }, [catalogFilterOverlayOpen]);
  const previousRoute = useRef<AppRoute>(route);
  useEffect(() => {
    if (searchMode !== "card") return;
    const term = query.trim();
    if (searchActive || (term && searchPlan.structured)) {
      // The submitted name search renders its own directory; suggestions stay dismissed.
      cardDirectoryRequest.current?.abort();
      setLoadingMoreCards(false);
      setLoadMoreCardsFailed(false);
      setMatches([]);
      setSearching(false);
      return;
    }
    if (!term) {
      setMatches([]);
      setMessage("");
      const params = new URLSearchParams({ offset: "0", limit: String(CARD_BATCH_SIZE) });
      params.set("groupPrintings", groupPrintings ? "1" : "0");
      params.set("sort", cardDirectorySort);
      params.set("direction", cardDirectoryDirection);
      if (catalogFilters.length > 0) params.set("filters", JSON.stringify(catalogFilters));
      // Keep the already-loaded directory across in-app navigation instead of
      // refetching page one whenever the route returns to the plain Cards view.
      if (cardDirectory.length > 0 && cardDirectoryParams.current === params.toString()) {
        setCardDirectoryState("ready");
        return;
      }
      // The rows belong to these params only once their page arrives; an aborted fetch must not claim them.
      cardDirectoryParams.current = "";
      const controller = new AbortController();
      cardDirectoryRequest.current?.abort();
      cardDirectoryRequest.current = controller;
      setLoadingMoreCards(false);
      setLoadMoreCardsFailed(false);
      setCardDirectory([]);
      setCardDirectoryState("loading");
      readApiJson<CardDirectoryPage>(`/api/cards/directory?${params}`, { signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted) return;
          cardDirectoryParams.current = params.toString();
          setCardDirectory(page.cards);
          setCardDirectoryTotal(page.totalCards);
          setDigitalPlatforms(page.digitalPlatforms);
          setCardDirectoryState("ready");
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            setCardDirectoryState("error");
            setMessage((error as Error).message);
          }
        });
      return () => controller.abort();
    }
    setCardDirectoryState("idle");
    cardDirectoryRequest.current?.abort();
    setLoadingMoreCards(false);
    if (term.length < 2) {
      setMatches([]);
      setSearching(false);
      return;
    }
    const controller = new AbortController();
    setSearching(true);
    setMessage("");
    const timer = window.setTimeout(() => {
      setSearching(true);
      readApiJson<{
        matches: (SearchMatch & {
          flavorPrinting?: { setCode: string; collectorNumber: string; faceIndex?: number; smallImage?: boolean };
        })[];
      }>(`/api/cards/search?q=${encodeURIComponent(term)}&limit=10`, {
        signal: controller.signal,
      })
        .then((body) => {
          if (!controller.signal.aborted) setMatches(body.matches);
        })
        .catch((error) => {
          if (!controller.signal.aborted) setMessage((error as Error).message);
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [
    query,
    searchMode,
    catalogFilters,
    groupPrintings,
    cardDirectorySort,
    cardDirectoryDirection,
    searchActive,
    loadAttempt,
  ]);

  useEffect(() => {
    if (searchMode !== "card" || !searchActive) {
      searchDirectoryRequest.current?.abort();
      searchDirectoryRequest.current = null;
      setLoadingMoreSearchCards(false);
      setLoadMoreSearchCardsFailed(false);
      setSearching(false);
      return;
    }
    const params = new URLSearchParams({ offset: "0", limit: String(CARD_BATCH_SIZE) });
    const submitted = planSearch(submittedQuery);
    const requestFilters = [...catalogFilters, ...submitted.filters];
    if (submitted.nameQuery) params.set("q", submitted.nameQuery);
    params.set("groupPrintings", groupPrintings ? "1" : "0");
    params.set("sort", cardDirectorySort);
    params.set("direction", cardDirectoryDirection);
    if (requestFilters.length > 0) params.set("filters", JSON.stringify(requestFilters));
    // Returning from a card detail restores the already-loaded search directory
    // instead of refetching page one.
    if (searchDirectory.length > 0 && searchDirectoryParams.current === params.toString()) {
      setSearchDirectoryState("ready");
      setSearching(false);
      return;
    }
    searchDirectoryParams.current = params.toString();
    const controller = new AbortController();
    searchDirectoryRequest.current?.abort();
    searchDirectoryRequest.current = controller;
    setLoadingMoreSearchCards(false);
    setLoadMoreSearchCardsFailed(false);
    setLoadMoreCardsFailed(false);
    // A new submitted term or changed sort/filters replaces the previous results.
    setSearchDirectory([]);
    setSearchDirectoryTotal(0);
    setSearchDirectoryState("loading");
    setSearching(true);
    setMessage("");
    readApiJson<CardDirectoryPage>(`/api/cards/directory?${params}`, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted) return;
        setSearchDirectory(page.cards);
        setSearchDirectoryTotal(page.totalCards);
        setDigitalPlatforms(page.digitalPlatforms);
        setSearchDirectoryState("ready");
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          setSearchDirectoryState("error");
          setMessage((error as Error).message);
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setSearching(false);
      });
    return () => controller.abort();
  }, [
    searchActive,
    submittedQuery,
    searchMode,
    groupPrintings,
    cardDirectorySort,
    cardDirectoryDirection,
    catalogFilters,
    loadAttempt,
  ]);

  const setFilterText = setTerm.trim();

  useEffect(() => {
    if (searchMode !== "set") return;
    const controller = new AbortController();
    setDirectoryRequest.current?.abort();
    setDirectoryRequest.current = controller;
    setLoadingMoreSets(false);
    setLoadMoreSetsFailed(false);
    setSetDirectoryState("loading");
    setMessage("");
    const params = new URLSearchParams({
      offset: "0",
      limit: "60",
      sort: setDirectorySort,
      direction: setDirectoryDirection,
    });
    if (setFilterText) params.set("q", setFilterText);
    if (setReleasedFrom) params.set("releasedFrom", setReleasedFrom);
    if (setReleasedTo) params.set("releasedTo", setReleasedTo);
    if (setMinimumPrintingCount) params.set("minimumPrintingCount", setMinimumPrintingCount);
    if (setMaximumPrintingCount) params.set("maximumPrintingCount", setMaximumPrintingCount);
    const load = () => {
      readApiJson<SetDirectoryPage>(`/api/sets?${params}`, { signal: controller.signal })
        .then((page) => {
          if (controller.signal.aborted) return;
          setSetDirectory(page.sets);
          setSetDirectoryTerm(setFilterText);
          setSetDirectoryTotal(page.totalSets);
          setSetDirectoryState("ready");
          setLoadMoreSetsFailed(false);
          if (openSetTerm.current === setFilterText) openFirstSet(page.sets);
        })
        .catch((error) => {
          if (!controller.signal.aborted) {
            setSetDirectory([]);
            setSetDirectoryTotal(0);
            setLoadMoreSetsFailed(false);
            setSetDirectoryState("error");
            setMessage((error as Error).message);
          }
        });
    };
    // Only typing waits; every other control asks at once.
    const timer = setFilterText === requestedSetTerm.current ? (load(), undefined) : window.setTimeout(load, 180);
    requestedSetTerm.current = setFilterText;
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      openSetTerm.current = null;
    };
  }, [
    searchMode,
    setFilterText,
    setDirectorySort,
    setDirectoryDirection,
    setReleasedFrom,
    setReleasedTo,
    setMinimumPrintingCount,
    setMaximumPrintingCount,
    loadAttempt,
  ]);

  useEffect(() => {
    if (loadState === "ready") {
      const back = document.querySelector<HTMLButtonElement>(".cards-screen .back-to-directory");
      (back ?? document.getElementById("browse-title"))?.focus();
    }
  }, [loadState]);

  useEffect(
    () => () => {
      printingRequest.current?.abort();
      setDirectoryRequest.current?.abort();
      cardDirectoryRequest.current?.abort();
      searchDirectoryRequest.current?.abort();
    },
    [],
  );
  useEffect(() => {
    if (saved?.searchMode === "set" && saved.selectedSet)
      loadSetPage(saved.selectedSet, 0, {
        sort: saved.setPrintingSort ?? "number",
        direction: saved.setPrintingDirection ?? (saved.setPrintingSort === "price" ? "desc" : "asc"),
        boosters: [],
      });
  }, []);
  const chooseCard = (match: SearchMatch) => {
    setSearching(false);
    onPushCardsRoute(cardHash(match.oracleId, match.printingId));
  };

  const loadSetPage = (
    match: SetMatch,
    offset: number,
    options: { sort?: "number" | "name" | "price"; direction?: "asc" | "desc"; boosters?: BoosterValue[] } = {},
  ) => {
    const requestSort = options.sort ?? setPrintingSort;
    const requestDirection = options.direction ?? setPrintingDirection;
    const requestBoosters = options.boosters ?? setBoosters;
    printingRequest.current?.abort();
    const controller = new AbortController();
    printingRequest.current = controller;
    openSetTerm.current = null;
    setLoadingMoreSet(offset > 0);
    setLoadMoreSetFailed(false);
    setMessage("");
    const reloadingShownSet = offset === 0 && selectedSet?.setCode === match.setCode && setResult !== null;
    if (offset === 0) {
      setSelectedSet(match);
      if (!reloadingShownSet) {
        setSetResult(null);
        setLoadState("loading");
      }
    }
    const params = new URLSearchParams({
      setCode: match.setCode,
      offset: String(offset),
      limit: String(CARD_BATCH_SIZE),
      currency: "USD",
      sort: requestSort,
      direction: requestDirection,
    });
    if (requestBoosters.length > 0) params.set("booster", requestBoosters.join(","));
    readApiJson<SetBrowserResult | { error?: string }>(`/api/sets/printings?${params}`, { signal: controller.signal })
      .then((body) => {
        if (!("state" in body) || body.state !== "resolved") {
          throw new Error("error" in body && body.error ? body.error : "Set printings are unavailable.");
        }
        return body;
      })
      .then((result) => {
        if (controller.signal.aborted || printingRequest.current !== controller) return;
        setSetResult((current) =>
          offset === 0 || !current
            ? result
            : {
                ...result,
                page: { ...result.page, offset: 0 },
                variants: appendPrintingVariants(current.variants, result.variants),
              },
        );
        setLoadMoreSetFailed(false);
        setLoadState("ready");
      })
      .catch((error) => {
        if (controller.signal.aborted || printingRequest.current !== controller) return;
        if (offset === 0) setLoadState(reloadingShownSet ? "ready" : "error");
        else setLoadMoreSetFailed(true);
        setMessage((error as Error).message);
      })
      .finally(() => {
        if (printingRequest.current === controller) setLoadingMoreSet(false);
      });
  };

  const showSet = (match: SetMatch) => {
    setSetBoosters([]);
    loadSetPage(match, 0, { boosters: [] });
  };
  const { openSetStep, leaveSetStep } = useSetHistory<SetMatch>(
    "cards",
    active,
    { mode: searchMode, set: selectedSet },
    ({ mode, set }) => {
      setSearchMode(mode);
      if (set) showSet(set);
      else closeSet();
    },
  );
  const openSet = (match: SetMatch) => {
    openSetStep();
    showSet(match);
  };

  useEffect(() => {
    const arrived = previousRoute.current.view !== "cards";
    previousRoute.current = route;
    // Opening and closing a card leaves the list under it as it is.
    if (!arrived || route.view !== "cards") return;
    setMatches([]);
    setLoadState("idle");
    setMessage("");
    const incoming = savedCardsSearch();
    if (!incoming) return;
    const current: SavedSearch = {
      searchMode,
      query,
      submittedQuery,
      catalogFilters,
      groupPrintings,
      cardDirectorySort,
      cardDirectoryDirection,
      setPrintingSort,
      setPrintingDirection,
      selectedSet,
    };
    if (sameCardsSearch(incoming, current)) return;
    setSearchMode(incoming.searchMode);
    setQuery(incoming.query);
    setSubmittedQuery(incoming.submittedQuery);
    setCatalogFilters(incoming.catalogFilters);
    setGroupPrintings(incoming.groupPrintings);
    setCardDirectorySort(incoming.cardDirectorySort);
    setCardDirectoryDirection(incoming.cardDirectoryDirection);
    const setSort = incoming.setPrintingSort ?? "number";
    const setDirection = incoming.setPrintingDirection ?? (setSort === "price" ? "desc" : "asc");
    setSetPrintingSort(setSort);
    setSetPrintingDirection(setDirection);
    setSetTerm("");
    setSuggestionsClosed(false);
    setSelectedSet(incoming.selectedSet);
    if (incoming.searchMode === "set") {
      setSetResult(null);
      setSetBoosters([]);
      if (incoming.selectedSet) {
        loadSetPage(incoming.selectedSet, 0, { sort: setSort, direction: setDirection, boosters: [] });
      }
    }
  }, [route]);
  // After the effect above, which reads the search Home just put in the history entry.
  useEffect(() => {
    if (!active) return;
    const cardsSearch: SavedSearch = {
      searchMode,
      query,
      submittedQuery,
      catalogFilters,
      groupPrintings,
      cardDirectorySort,
      cardDirectoryDirection,
      setPrintingSort,
      setPrintingDirection,
      selectedSet,
    };
    window.history.replaceState({ ...window.history.state, cardsSearch }, "");
  }, [
    active,
    route,
    searchMode,
    query,
    submittedQuery,
    catalogFilters,
    groupPrintings,
    cardDirectorySort,
    cardDirectoryDirection,
    setPrintingSort,
    setPrintingDirection,
    selectedSet,
  ]);

  const changeSetSort = (nextSort: "number" | "name" | "price") => {
    const nextDirection = nextSort === "price" ? "desc" : "asc";
    setSetPrintingSort(nextSort);
    setSetPrintingDirection(nextDirection);
    if (selectedSet) loadSetPage(selectedSet, 0, { sort: nextSort, direction: nextDirection });
  };

  const toggleSetDirection = () => {
    const nextDirection = setPrintingDirection === "asc" ? "desc" : "asc";
    setSetPrintingDirection(nextDirection);
    if (selectedSet) loadSetPage(selectedSet, 0, { direction: nextDirection });
  };

  const toggleSetBooster = (value: BoosterValue) => {
    const nextBoosters = BOOSTER_OPTIONS.map((option) => option.value).filter((item) =>
      item === value ? !setBoosters.includes(item) : setBoosters.includes(item),
    );
    setSetBoosters(nextBoosters);
    if (selectedSet) loadSetPage(selectedSet, 0, { boosters: nextBoosters });
  };

  const openFirstSet = (sets: SetMatch[]) => {
    const match = sets.find((set) => set.setCode.toLowerCase() === setFilterText.toLowerCase()) ?? sets[0];
    if (match) openSet(match);
  };

  const loadMoreSets = () => {
    setDirectoryRequest.current?.abort();
    const controller = new AbortController();
    setDirectoryRequest.current = controller;
    setLoadingMoreSets(true);
    setLoadMoreSetsFailed(false);
    setMessage("");
    const params = new URLSearchParams({
      offset: String(setDirectory.length),
      limit: "60",
      sort: setDirectorySort,
      direction: setDirectoryDirection,
    });
    if (setFilterText) params.set("q", setFilterText);
    if (setReleasedFrom) params.set("releasedFrom", setReleasedFrom);
    if (setReleasedTo) params.set("releasedTo", setReleasedTo);
    if (setMinimumPrintingCount) params.set("minimumPrintingCount", setMinimumPrintingCount);
    if (setMaximumPrintingCount) params.set("maximumPrintingCount", setMaximumPrintingCount);
    readApiJson<SetDirectoryPage>(`/api/sets?${params}`, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted || setDirectoryRequest.current !== controller) return;
        setSetDirectory((current) => {
          const known = new Set(current.map((set) => set.setCode));
          return [...current, ...page.sets.filter((set) => !known.has(set.setCode))];
        });
        setSetDirectoryTotal(page.totalSets);
        setSetDirectoryState("ready");
        setLoadMoreSetsFailed(false);
      })
      .catch((error) => {
        if (controller.signal.aborted || setDirectoryRequest.current !== controller) return;
        setLoadMoreSetsFailed(true);
        setMessage((error as Error).message);
      })
      .finally(() => {
        if (setDirectoryRequest.current === controller) setLoadingMoreSets(false);
      });
  };

  const loadMoreCards = () => {
    cardDirectoryRequest.current?.abort();
    const controller = new AbortController();
    cardDirectoryRequest.current = controller;
    setLoadingMoreCards(true);
    setLoadMoreCardsFailed(false);
    setMessage("");
    const params = new URLSearchParams({ offset: String(cardDirectory.length), limit: String(CARD_BATCH_SIZE) });
    params.set("groupPrintings", groupPrintings ? "1" : "0");
    params.set("sort", cardDirectorySort);
    params.set("direction", cardDirectoryDirection);
    if (catalogFilters.length > 0) params.set("filters", JSON.stringify(catalogFilters));
    readApiJson<CardDirectoryPage>(`/api/cards/directory?${params}`, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted || cardDirectoryRequest.current !== controller) return;
        setCardDirectory((current) => [
          ...current,
          ...page.cards.filter(
            (card) =>
              !current.some(
                (existing) => (existing.printingId ?? existing.oracleId) === (card.printingId ?? card.oracleId),
              ),
          ),
        ]);
        setCardDirectoryTotal(page.totalCards);
        setLoadMoreCardsFailed(false);
      })
      .catch((error) => {
        if (controller.signal.aborted || cardDirectoryRequest.current !== controller) return;
        setLoadMoreCardsFailed(true);
        setMessage((error as Error).message);
      })
      .finally(() => {
        if (cardDirectoryRequest.current === controller) setLoadingMoreCards(false);
      });
  };

  const loadMoreSearchCards = () => {
    searchDirectoryRequest.current?.abort();
    const controller = new AbortController();
    searchDirectoryRequest.current = controller;
    setLoadingMoreSearchCards(true);
    setLoadMoreSearchCardsFailed(false);
    setMessage("");
    const params = new URLSearchParams({ offset: String(searchDirectory.length), limit: String(CARD_BATCH_SIZE) });
    const submitted = planSearch(submittedQuery);
    const requestFilters = [...catalogFilters, ...submitted.filters];
    if (submitted.nameQuery) params.set("q", submitted.nameQuery);
    params.set("groupPrintings", groupPrintings ? "1" : "0");
    params.set("sort", cardDirectorySort);
    params.set("direction", cardDirectoryDirection);
    if (requestFilters.length > 0) params.set("filters", JSON.stringify(requestFilters));
    readApiJson<CardDirectoryPage>(`/api/cards/directory?${params}`, { signal: controller.signal })
      .then((page) => {
        if (controller.signal.aborted || searchDirectoryRequest.current !== controller) return;
        setSearchDirectory((current) => [
          ...current,
          ...page.cards.filter(
            (card) =>
              !current.some(
                (existing) => (existing.printingId ?? existing.oracleId) === (card.printingId ?? card.oracleId),
              ),
          ),
        ]);
        setSearchDirectoryTotal(page.totalCards);
        setLoadMoreSearchCardsFailed(false);
      })
      .catch((error) => {
        if (controller.signal.aborted || searchDirectoryRequest.current !== controller) return;
        setLoadMoreSearchCardsFailed(true);
        setMessage((error as Error).message);
      })
      .finally(() => {
        if (searchDirectoryRequest.current === controller) setLoadingMoreSearchCards(false);
      });
  };

  const changeSearchMode = (mode: "card" | "set") => {
    printingRequest.current?.abort();
    cardDirectoryRequest.current?.abort();
    searchDirectoryRequest.current?.abort();
    setLoadingMoreSet(false);
    setLoadingMoreCards(false);
    setLoadingMoreSearchCards(false);
    setLoadMoreCardsFailed(false);
    setLoadMoreSearchCardsFailed(false);
    setLoadMoreSetFailed(false);
    setLoadingMoreSets(false);
    setLoadMoreSetsFailed(false);
    setSearchMode(mode);
    setMatches([]);
    setCardDirectoryState("idle");
    setSearching(false);
    setMessage("");
    setLoadState(mode === "set" && setResult ? "ready" : "idle");
  };

  const closeSet = () => {
    printingRequest.current?.abort();
    setSelectedSet(null);
    setSetResult(null);
    setLoadState("idle");
  };

  const clearSubmittedSearch = () => {
    setQuery("");
    setSubmittedQuery("");
    setMatches([]);
  };

  // The Retry control disappears while its request runs, so the search field takes the focus.
  const retryLoad = () => {
    cardSearchInput.current?.focus();
    setLoadAttempt((attempt) => attempt + 1);
  };

  const submitCardSearch = () => {
    const term = query.trim();
    if (searchMode !== "card") return;
    // The same text after a failure changes nothing else, so Enter has to ask again itself.
    if (directoryState === "error") setLoadAttempt((attempt) => attempt + 1);
    if (!term) return;
    setMatches([]);
    setMessage("");
    // The search-directory effect loads the paginated canonical-name directory.
    setSubmittedQuery(term);
  };

  const printings = useMemo(() => groupPrintingLanguages(setResult?.variants ?? []), [setResult]);

  const boosterNames = BOOSTER_OPTIONS.filter((option) => setBoosters.includes(option.value)).map((option) =>
    option.label.toLocaleLowerCase("en-US"),
  );
  const boosterPhrase = boosterNames.length > 0 ? ` from ${boosterNames.join(" and ")}` : "";
  const summary = (() => {
    if (!setResult) return "";
    const ownership = setResult.ownership ?? { state: "no-collection" as const };
    const leftOut = setResult.leftOut ?? { total: 0, unknown: 0 };
    const total = ownership.state === "known" ? ownership.total : setResult.page.totalPrintings;
    const cardNoun = total === 1 ? "card" : "cards";
    let sentence =
      ownership.state === "no-collection"
        ? `${total.toLocaleString()} ${cardNoun}${boosterPhrase}`
        : `You own ${ownership.owned.toLocaleString()} of ${ownership.total.toLocaleString()} ${ownership.total === 1 ? "card" : "cards"}${boosterPhrase}${
            ownership.total === 0
              ? ""
              : ` (${ownership.owned === ownership.total ? 100 : Math.floor((ownership.owned * 100) / ownership.total)}%)`
          }`;
    if (setBoosters.length > 0 && leftOut.total > 0) {
      sentence += `. ${leftOut.total.toLocaleString()} other ${
        leftOut.total === 1 ? "printing is" : "printings are"
      } left out${leftOut.unknown > 0 ? ` (${leftOut.unknown.toLocaleString()} with an unknown booster)` : ""}.`;
    }
    return sentence;
  })();

  const directoryItems = searchActive ? searchDirectory : cardDirectory;
  const directoryTotal = searchActive ? searchDirectoryTotal : cardDirectoryTotal;
  const directoryState = searchActive ? searchDirectoryState : cardDirectoryState;
  const directoryHasMore = directoryState !== "error" && directoryItems.length < directoryTotal;
  const directoryRendered = useWholeRows(directoryGridRef, directoryItems.length, directoryHasMore);
  const directoryLoadingMore = searchActive ? loadingMoreSearchCards : loadingMoreCards;
  const directoryLoadMoreFailed = searchActive ? loadMoreSearchCardsFailed : loadMoreCardsFailed;
  const setDirectoryHasMore =
    active &&
    searchMode === "set" &&
    !setResult &&
    setDirectoryState === "ready" &&
    setDirectory.length < setDirectoryTotal;
  const setDirectoryRendered = useWholeRows(setDirectoryGridRef, setDirectory.length, setDirectoryHasMore);
  const printingHasMore = setResult !== null && printings.length < setResult.page.totalPrintings;
  const printingRendered = useWholeRows(printingGridRef, printings.length, printingHasMore);
  const setFiltersActive = Boolean(
    setFilterText || setReleasedFrom || setReleasedTo || setMinimumPrintingCount || setMaximumPrintingCount,
  );
  // Session scroll preservation per Cards surface (CAT-02-FU7). The key names
  // the surface; the reset signal changes whenever that surface's content is
  // replaced by new filters/sort/search terms.
  const cardsSurface =
    searchMode === "card"
      ? searchActive
        ? `cards:search:${submittedQuery}`
        : "cards:directory"
      : selectedSet
        ? `cards:set:${selectedSet.setCode}`
        : "cards:set-directory";
  const cardsContentReset =
    searchMode === "card"
      ? `${catalogFilters.length}:${JSON.stringify(catalogFilters)}:${cardDirectorySort}:${cardDirectoryDirection}:${groupPrintings}:${submittedQuery}`
      : `${setFilterText}:${setReleasedFrom}:${setReleasedTo}:${setMinimumPrintingCount}:${setMaximumPrintingCount}:${setDirectorySort}:${setDirectoryDirection}`;
  useSurfaceScroll(cardsSurface, cardsContentReset);
  const directoryVisible = searchMode === "card" && (!query.trim() || searchActive);
  const showSearchBack = (searchMode === "set" && setResult) || (searchMode === "card" && searchActive);
  const searchBackLabel = searchMode === "set" && setResult ? "Back to sets" : "Back to all cards";
  const searchBack = () => {
    if (searchMode === "set" && setResult) {
      if (!leaveSetStep()) closeSet();
    } else if (searchMode === "card" && searchActive) clearSubmittedSearch();
  };
  const cardChipsVisible = searchMode === "card" && searchPlan.chips.length > 0;
  const oneCharacterHint = searchMode === "card" && query.trim().length === 1 && !searchActive;
  const structuredHint = searchMode === "card" && Boolean(query.trim()) && searchPlan.structured && !searchActive;
  const noCardNamesHint =
    searchMode === "card" &&
    query.trim().length >= 2 &&
    !searchPlan.structured &&
    !searching &&
    matches.length === 0 &&
    !message &&
    !searchActive;
  // The open card is a view over the list; its place in the list drives the arrows and where the focus returns.
  const cardRoute = route.view === "cards" && (route.oracleId || route.printingId) ? route : null;
  const cardOpen = active && cardRoute !== null;
  useBrowseHeights(screenRef);
  const [openIndex, setOpenIndex] = useState<number | null>(null);
  const [binderTarget, setBinderTarget] = useState<BinderAddTarget | null>(null);
  const [binderNotice, setBinderNotice] = useState<BinderAddNotice | null>(null);
  const [binderUndoBusy, setBinderUndoBusy] = useState(false);
  const tileBinderRequest = useRef<AbortController | null>(null);
  const shownCardKey = cardRoute
    ? `${cardRoute.oracleId ?? ""}/${cardRoute.printingId ?? cardRoute.selectedPrintingId ?? ""}`
    : "";
  useEffect(() => {
    setBinderTarget(null);
    setBinderNotice(null);
  }, [shownCardKey]);
  useEffect(() => {
    if (!active || shownCardKey) {
      tileBinderRequest.current?.abort();
      tileBinderRequest.current = null;
    }
  }, [active, shownCardKey]);
  useEffect(
    () => () => {
      tileBinderRequest.current?.abort();
      tileBinderRequest.current = null;
    },
    [],
  );
  const stepItems: Array<{ oracleId?: string; printingId?: string }> =
    searchMode === "set"
      ? printings.map(({ printingId }) => ({ printingId }))
      : directoryVisible && directoryState === "ready"
        ? directoryItems
        : [];
  const shownPrintingId = cardRoute?.selectedPrintingId ?? cardRoute?.printingId;
  const linkedIndex = stepItems.findIndex(
    (item) => item.printingId !== undefined && item.printingId === shownPrintingId,
  );
  const position = !cardRoute
    ? -1
    : (openIndex ??
      (linkedIndex >= 0 || !cardRoute.oracleId
        ? linkedIndex
        : stepItems.findIndex((item) => item.oracleId === cardRoute.oracleId)));
  const stepTo = (index: number) => {
    const item = stepItems[index]!;
    setOpenIndex(index);
    onReplaceCard(item.oracleId ? cardHash(item.oracleId, item.printingId) : cardPrintingHash(item.printingId!));
  };
  useEffect(() => {
    if (position < 0 || position < stepItems.length - 5) return;
    if (searchMode === "set") {
      if (printingHasMore && !loadingMoreSet && !loadMoreSetFailed && selectedSet)
        loadSetPage(selectedSet, printings.length);
    } else if (directoryHasMore && !directoryLoadingMore && !directoryLoadMoreFailed)
      (searchActive ? loadMoreSearchCards : loadMoreCards)();
  }, [position, stepItems.length]);
  const lastPosition = useRef(-1);
  if (cardOpen) lastPosition.current = position;
  useEffect(() => {
    if (!cardOpen) return;
    return () => {
      setOpenIndex(null);
      const index = lastPosition.current;
      // The dialog gives the focus back to what opened it; after stepping it belongs on the card last shown.
      const tiles = [
        ...((directoryGridRef.current ?? printingGridRef.current)?.querySelectorAll<HTMLElement>(
          ".card-directory-select",
        ) ?? []),
      ];
      const tile = index < 0 ? undefined : (tiles[index] ?? tiles.at(-1));
      if (tile) {
        if (document.activeElement !== tile) tile.focus();
      } else if (document.activeElement === document.body) cardSearchInput.current?.focus();
    };
  }, [cardOpen]);
  const popoverChipsVisible = cardChipsVisible && !searchActive;
  const searchPopoverVisible = popoverChipsVisible || oneCharacterHint || structuredHint || noCardNamesHint;

  const undoBinderAdd = async () => {
    const notice = binderNotice;
    if (!notice?.undo || binderUndoBusy) return;
    const action = notice.undo;
    setBinderUndoBusy(true);
    try {
      parseWire(
        namedCollectionUndoResponseSchema,
        await writeApiJson(`/api/collection/named/collections/${encodeURIComponent(action.collectionId)}/undo`, {
          method: "POST",
          writeToken,
          body: { expectedActiveSnapshotId: action.snapshotId },
        }),
      );
      setBinderNotice((current) =>
        current?.undo === action ? { scope: current.scope, key: current.key, text: "Undone." } : current,
      );
      notifyCollectionPublicationChanged();
    } catch (error) {
      const changed = error instanceof ApiError && (error.status === 409 || error.status === 404);
      setBinderNotice((current) =>
        current?.undo === action
          ? {
              scope: current.scope,
              key: current.key,
              text: changed
                ? "This binder changed since, so nothing was undone."
                : `Nothing was undone. ${(error as Error).message}`,
            }
          : current,
      );
    } finally {
      setBinderUndoBusy(false);
    }
  };

  const addToBinderFromTile = async (card: CardDirectoryItem) => {
    const printingId = card.printingId;
    if (!printingId || tileBinderRequest.current) return;
    setBinderNotice(null);
    const controller = new AbortController();
    tileBinderRequest.current = controller;
    try {
      const { printing } = await readExactPrinting(printingId, controller.signal);
      if (controller.signal.aborted) return;
      const variants = printing?.variants ?? [];
      const first = variants[0];
      const finishes = [...new Set(variants.flatMap((variant) => (variant.finish ? [variant.finish] : [])))];
      const finish = requestedOrPreferredFinish(finishes.map((value) => ({ finish: value })));
      if (!first || !finish) {
        setBinderNotice({
          scope: "list",
          key: `tile|${printingId}`,
          text: "This printing's finish is not known, so it can't be added.",
        });
        return;
      }
      setBinderTarget({
        scope: "list",
        key: `tile|${printingId}`,
        cardName: card.canonicalName,
        printingId,
        finish,
        finishes,
        setCode: first.setCode,
        collectorNumber: first.collectorNumber,
        language: first.language || undefined,
      });
    } catch {
      if (!controller.signal.aborted)
        setBinderNotice({
          scope: "list",
          key: `tile|${printingId}`,
          text: "The printing could not be loaded. Try again.",
        });
    } finally {
      if (tileBinderRequest.current === controller) tileBinderRequest.current = null;
    }
  };

  return (
    <>
      <div ref={screenRef} className="cards-screen browse-page" hidden={!active}>
        {!(searchMode === "set" && setResult) && (
          <h1 className="visually-hidden">{searchMode === "card" ? "Cards" : "Sets"}</h1>
        )}
        <div className="browse-hero">
          <div className="browse-hero-copy">
            <section
              className="search-panel"
              aria-label="Catalog search"
              onBlur={(event) => {
                const next = event.relatedTarget;
                // Focus entering the suggestion list keeps it open for the pick;
                // any other destination (Tab, click-away) dismisses it.
                if (next === cardSearchInput.current || (next instanceof Element && next.closest(".search-results")))
                  return;
                setSuggestionsClosed(true);
              }}
            >
              <div className="search-panel-row cards-search-row cards-explorer-controls">
                {showSearchBack && (
                  <button
                    type="button"
                    className="back-to-directory"
                    aria-label={searchBackLabel}
                    title={searchBackLabel}
                    onClick={searchBack}
                  >
                    <Icon name="back" className="back-arrow-icon" />
                  </button>
                )}
                <div className="page-tabs" aria-label="Search mode">
                  <button type="button" aria-pressed={searchMode === "card"} onClick={() => changeSearchMode("card")}>
                    Card
                  </button>
                  <button type="button" aria-pressed={searchMode === "set"} onClick={() => changeSearchMode("set")}>
                    Set
                  </button>
                </div>
                <label htmlFor="catalog-search" className="visually-hidden">
                  {searchMode === "card" ? "Card name" : "Set name or code"}
                </label>
                <div className="search-field">
                  <Icon name="search" className="search-mark" />
                  <input
                    id="catalog-search"
                    ref={cardSearchInput}
                    type="search"
                    autoComplete="off"
                    placeholder={
                      searchMode === "card"
                        ? cardNameCount === null
                          ? "Search by name, or t:elf mv<=3 -r:common"
                          : `Search ${cardNameCount.toLocaleString()} cards by name, or t:elf mv<=3 -r:common`
                        : "Try Foundations, FIN, or Commander…"
                    }
                    value={searchMode === "card" ? query : setTerm}
                    onFocus={() => setSuggestionsClosed(false)}
                    onKeyDown={(event) => {
                      if (
                        searchMode === "card" &&
                        suggestionsVisible &&
                        (event.key === "ArrowDown" || event.key === "ArrowUp")
                      ) {
                        event.preventDefault();
                        moveSuggestionFocus(null, event.key === "ArrowDown" ? 1 : -1);
                      }
                      if (searchMode === "card" && event.key === "Escape") setSuggestionsClosed(true);
                      if (searchMode === "set" && event.key === "Enter") {
                        event.preventDefault();
                        if (selectedSet) return;
                        if (setDirectoryState === "ready" && setDirectoryTerm === setFilterText)
                          openFirstSet(setDirectory);
                        else if (setFilterText) openSetTerm.current = setFilterText;
                      }
                      if (searchMode === "card" && event.key === "Enter") {
                        event.preventDefault();
                        submitCardSearch();
                      }
                    }}
                    onChange={(event) => {
                      if (searchMode === "card") {
                        setQuery(event.target.value);
                        setSuggestionsClosed(false);
                        // Editing the query leaves the submitted directory for suggestion mode.
                        setSubmittedQuery("");
                      } else {
                        // A set still opening must not replace the newer text.
                        printingRequest.current?.abort();
                        setSetTerm(event.target.value);
                        setSelectedSet(null);
                        setSetResult(null);
                        setLoadState("idle");
                      }
                    }}
                    aria-controls={searchMode === "card" && suggestionsVisible ? "search-results" : undefined}
                  />
                  {searching && <small role="status">Searching…</small>}
                  {searchMode === "card" && query.trim() && (
                    <button
                      type="button"
                      className="search-submit"
                      onClick={clearSubmittedSearch}
                      aria-label="Clear card search"
                    >
                      <Icon name="close" className="ui-icon--button" />
                    </button>
                  )}
                  {searchMode === "set" && setTerm.trim() && (
                    <button
                      type="button"
                      className="search-submit"
                      onClick={() => {
                        printingRequest.current?.abort();
                        setSetTerm("");
                        setSelectedSet(null);
                        setSetResult(null);
                        setLoadState("idle");
                      }}
                      aria-label="Clear set search"
                    >
                      <Icon name="close" className="ui-icon--button" />
                    </button>
                  )}
                  {searchMode === "card" && (
                    <QuickOptions groupPrintings={groupPrintings} onChange={setGroupPrintings} />
                  )}
                </div>
                {directoryVisible && (
                  <button
                    ref={catalogFilterTrigger}
                    type="button"
                    className="search-filters-button"
                    onClick={() => setCatalogFilterOverlayOpen(true)}
                    aria-expanded={catalogFilterOverlayOpen}
                  >
                    Filters
                    {catalogFilters.length > 0 && (
                      <span className="search-filters-count" aria-hidden="true">
                        {catalogFilters.length}
                      </span>
                    )}
                  </button>
                )}
              </div>
              {searchPopoverVisible && (
                <div className="search-panel-popover">
                  {popoverChipsVisible && (
                    <SearchChips
                      chips={searchPlan.chips}
                      idPrefix="cards"
                      onRemove={(span) => {
                        setQuery(removeSearchSpan(query, span));
                        setSubmittedQuery("");
                      }}
                    />
                  )}
                  {oneCharacterHint && <p className="search-hint">Type one more character to search.</p>}
                  {structuredHint && <p className="search-hint">Press Enter to search with these terms.</p>}
                  {noCardNamesHint && <p className="search-hint">No matching card names in this catalog.</p>}
                </div>
              )}
              {suggestionsVisible && (
                <ul
                  ref={cardSearchResults}
                  className="search-results"
                  id="search-results"
                  onKeyDown={(event) => {
                    if (event.key === "Escape") {
                      event.preventDefault();
                      // Focus first: the field's focus handler would reopen a list closed before it.
                      cardSearchInput.current?.focus();
                      setSuggestionsClosed(true);
                    } else if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                      event.preventDefault();
                      moveSuggestionFocus(event.target as Element, event.key === "ArrowDown" ? 1 : -1);
                    }
                  }}
                >
                  {matches.map((match) => {
                    const secondary = match.flavorPrinting
                      ? `${match.canonicalName} · ${match.flavorPrinting.setCode.toUpperCase()} #${match.flavorPrinting.collectorNumber}`
                      : match.matchKind === "printed"
                        ? `Printed as ${match.matchedName}`
                        : match.matchKind === "face"
                          ? `Card face: ${match.matchedName}`
                          : undefined;
                    const secondLine = [secondary, match.cardKind].filter(Boolean).join(" · ");
                    return (
                      <li key={`${match.oracleId}-${match.printingId ?? match.matchKind}`}>
                        <button type="button" onClick={() => chooseCard(match)}>
                          {match.flavorPrinting && match.printingId && match.flavorPrinting.faceIndex !== undefined && (
                            <img
                              src={localImageSource(
                                match.printingId,
                                match.flavorPrinting.faceIndex,
                                match.flavorPrinting.smallImage ? "small" : "normal",
                              )}
                              alt=""
                              width="40"
                            />
                          )}
                          <span>{match.flavorPrinting ? match.matchedName : match.canonicalName}</span>
                          {secondLine && <small>{secondLine}</small>}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </section>
          </div>
        </div>
        {directoryVisible && (
          <section className="card-directory browse-directory" aria-labelledby="card-directory-title">
            <h2 id="card-directory-title" className="visually-hidden">
              {searchActive ? "Search results" : "Browse every card"}
            </h2>
            <div className="directory-toolbar card-directory-toolbar" role="group" aria-label="Card directory controls">
              <div className="directory-summary">
                <span className="directory-count">
                  {directoryTotal.toLocaleString()} {directoryTotal === 1 ? "card" : "cards"}
                </span>
                <div className="directory-chip-scroll">
                  {searchActive && (
                    <SearchChips
                      chips={submittedPlan.chips}
                      idPrefix="cards"
                      showWarning={false}
                      onRemove={(span) => {
                        const next = removeSearchSpan(submittedQuery, span);
                        setQuery(next);
                        setSubmittedQuery(next);
                        setMatches([]);
                      }}
                    />
                  )}
                  {catalogFilters.length > 0 && (
                    <ul className="search-chip-list catalog-filter-chips" aria-label="Active filters">
                      {catalogFilters.map((filter, index) => {
                        const label = catalogFilterChipLabel(filter);
                        return (
                          <li className="search-chip" key={`${filter.kind}-${index}`}>
                            <span className="search-chip-source">{label}</span>
                            <button
                              type="button"
                              aria-label={`Remove ${label}`}
                              onClick={() =>
                                setCatalogFilters((current) =>
                                  current.filter((_, currentIndex) => currentIndex !== index),
                                )
                              }
                            >
                              <Icon name="close" className="ui-icon--button" />
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              </div>
              <div className="directory-actions" role="group" aria-label="Card directory sorting and view">
                <label className="directory-sort">
                  Sort:
                  <select
                    aria-label="Sort by"
                    value={cardDirectorySort}
                    onChange={(event) => {
                      const sort = event.target.value as "name" | "rarity" | "price";
                      setCardDirectorySort(sort);
                    }}
                  >
                    <option value="name">Name</option>
                    <option value="rarity">Rarity</option>
                    <option value="price">Price</option>
                  </select>
                </label>
                <SortDirectionButton
                  direction={cardDirectoryDirection}
                  onToggle={() => setCardDirectoryDirection((direction) => (direction === "asc" ? "desc" : "asc"))}
                />
                <div className="view-switch" role="group" aria-label="Card directory view options">
                  {(
                    [
                      ["list", "List"],
                      ["grid", "Grid"],
                    ] as Array<[CardDirectoryView, string]>
                  ).map(([value, label]) => (
                    <button
                      type="button"
                      key={value}
                      aria-pressed={cardDirectoryView === value}
                      onClick={() => setCardDirectoryView(value)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
                {cardDirectoryView === "grid" && <CardSizeSlider />}
              </div>
              {searchActive && <SearchChipWarning chips={submittedPlan.chips} />}
            </div>
            {directoryState === "loading" && (
              <div className="set-directory-status" role="status">
                {searchActive ? "Searching card names…" : "Loading cards…"}
              </div>
            )}
            {directoryState === "error" && (
              <div className="set-directory-status" role="alert">
                {searchActive ? "The card-name search is unavailable." : "The card directory is unavailable."}{" "}
                <button type="button" className="secondary-button" onClick={retryLoad}>
                  Retry
                </button>
              </div>
            )}
            {directoryState === "ready" && directoryItems.length > 0 && (
              <div
                ref={directoryGridRef}
                className={`card-directory-grid card-directory-grid--${cardDirectoryView} browse-grid browse-grid--${cardDirectoryView}`}
              >
                {directoryItems.slice(0, directoryRendered).map((card, index) => (
                  <CardDirectoryTile
                    key={card.printingId ?? card.oracleId}
                    card={card}
                    view={cardDirectoryView}
                    sort={cardDirectorySort}
                    anyPrinting={groupPrintings}
                    onChoose={() => {
                      setOpenIndex(index);
                      chooseCard(card);
                    }}
                    writeToken={writeToken}
                    onAddToBinder={() => void addToBinderFromTile(card)}
                  />
                ))}
              </div>
            )}
            {directoryState === "ready" && directoryItems.length === 0 && (
              <div className="set-directory-status" role="status">
                {searchActive
                  ? submittedPlan.structured || catalogFilters.length > 0
                    ? "No cards match this search."
                    : `No card names contain “${submittedQuery.trim()}”.`
                  : catalogFilters.length > 0
                    ? "No cards match these filters."
                    : "No cards are available in the active catalog."}
              </div>
            )}
            <LoadMore
              hasMore={directoryHasMore}
              loading={directoryState !== "ready" || directoryLoadingMore}
              failed={directoryLoadMoreFailed}
              onLoad={searchActive ? loadMoreSearchCards : loadMoreCards}
              shown={directoryRendered}
              total={directoryTotal}
            />
          </section>
        )}

        {searchMode === "set" && !setResult && (
          <section className="set-directory" aria-labelledby="set-directory-title">
            <div className="set-directory-heading">
              <div>
                <h2 id="set-directory-title">Sets</h2>
              </div>
              {setDirectoryTotal > 0 && (
                <span role="status">
                  {setDirectoryState === "loading"
                    ? "Searching…"
                    : `${setDirectoryRendered.toLocaleString()} of ${setDirectoryTotal.toLocaleString()} shown`}
                </span>
              )}
            </div>
            <div className="set-directory-controls" aria-label="Set directory filters and sorting">
              <label>
                Released from
                <input
                  type="date"
                  value={setReleasedFrom}
                  onChange={(event) => {
                    setSetReleasedFrom(event.target.value);
                  }}
                />
              </label>
              <label>
                Released through
                <input
                  type="date"
                  value={setReleasedTo}
                  onChange={(event) => {
                    setSetReleasedTo(event.target.value);
                  }}
                />
              </label>
              <label>
                Minimum printings
                <input
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  value={setMinimumPrintingCount}
                  onChange={(event) => {
                    setSetMinimumPrintingCount(event.target.value);
                  }}
                />
              </label>
              <label>
                Maximum printings
                <input
                  type="number"
                  min="0"
                  step="1"
                  inputMode="numeric"
                  value={setMaximumPrintingCount}
                  onChange={(event) => {
                    setSetMaximumPrintingCount(event.target.value);
                  }}
                />
              </label>
              <label>
                Sort by
                <select
                  value={setDirectorySort}
                  onChange={(event) => {
                    setSetDirectorySort(event.target.value as SetDirectorySort);
                  }}
                >
                  <option value="release">Release date</option>
                  <option value="name">Full name</option>
                  <option value="code">Abbreviation</option>
                  <option value="count">Printing count</option>
                </select>
              </label>
              <label>
                Direction
                <select
                  value={setDirectoryDirection}
                  onChange={(event) => {
                    setSetDirectoryDirection(event.target.value as "asc" | "desc");
                  }}
                >
                  <option value="asc">Ascending</option>
                  <option value="desc">Descending</option>
                </select>
              </label>
              {(setReleasedFrom ||
                setReleasedTo ||
                setMinimumPrintingCount ||
                setMaximumPrintingCount ||
                setDirectorySort !== "release" ||
                setDirectoryDirection !== "desc") && (
                <button
                  type="button"
                  className="text-button"
                  onClick={() => {
                    setSetReleasedFrom("");
                    setSetReleasedTo("");
                    setSetMinimumPrintingCount("");
                    setSetMaximumPrintingCount("");
                    setSetDirectorySort("release");
                    setSetDirectoryDirection("desc");
                  }}
                >
                  Reset
                </button>
              )}
            </div>
            {setDirectoryState === "loading" && setDirectory.length === 0 && (
              <div className="set-directory-status" role="status">
                Loading available sets…
              </div>
            )}
            {setDirectoryState === "ready" && setDirectory.length === 0 && (
              <div className="set-directory-status" role="status">
                {setFiltersActive ? "No sets match these filters." : "No sets are available in the active catalog."}
              </div>
            )}
            {setDirectoryState === "error" && (
              <div className="set-directory-status" role="alert">
                The set directory is unavailable.{" "}
                <button type="button" className="secondary-button" onClick={retryLoad}>
                  Retry
                </button>
              </div>
            )}
            {setDirectory.length > 0 && (
              <div className="set-directory-grid" ref={setDirectoryGridRef}>
                {setDirectory.slice(0, setDirectoryRendered).map((set) => (
                  <button type="button" className="set-option" key={set.setCode} onClick={() => openSet(set)}>
                    <span className="set-tile-head">
                      <span aria-hidden="true">
                        <DeckSetIcon setCode={set.setCode} rarity={undefined} />
                      </span>
                      <span className="set-option-code">{set.setCode.toUpperCase()}</span>
                    </span>
                    <strong>{set.setName}</strong>
                    <span>
                      {set.releasedAt.state === "known"
                        ? `Released ${formatDate(set.releasedAt.value)}`
                        : "Release date unknown"}
                    </span>
                    <small>
                      {set.printingCount.toLocaleString()} {set.printingCount === 1 ? "printing" : "printings"}
                    </small>
                  </button>
                ))}
              </div>
            )}
            <LoadMore
              hasMore={setDirectoryHasMore}
              loading={setDirectoryState !== "ready" || loadingMoreSets}
              failed={loadMoreSetsFailed}
              onLoad={loadMoreSets}
              shown={setDirectoryRendered}
              total={setDirectoryTotal}
            />
          </section>
        )}

        {message && (
          <div className="notice notice--error" role="alert">
            {message}
          </div>
        )}
        {loadState === "loading" && (
          <div className="loading" role="status">
            Opening the set…
          </div>
        )}

        {searchMode === "set" && setResult && (
          <section className="browser" aria-labelledby="browse-title">
            <div className="card-heading">
              <div>
                <h1 id="browse-title" tabIndex={-1}>
                  {`${setResult.set.setName} (${setResult.set.setCode.toUpperCase()})`}
                </h1>
              </div>
            </div>

            <div className="coverage-grid" aria-label="Set coverage">
              <Metric value={setResult.page.totalPrintings} label="Printings" />
              <Metric value={setResult.page.totalVariants} label="Finish choices" />
              <Metric value={setResult.page.totalLanguages} label="Languages" />
              <Metric value={printings.length} label="Loaded" />
            </div>
            <div className="results-heading">
              <div>
                <h3>Set printings</h3>
                <p>{summary}</p>
              </div>
            </div>

            <div className="directory-toolbar set-printing-toolbar" aria-label="Set printing view">
              <label className="directory-sort">
                Sort:
                <select
                  aria-label="Sort by"
                  value={setPrintingSort}
                  onChange={(event) => changeSetSort(event.target.value as "number" | "name" | "price")}
                >
                  <option value="number">Number</option>
                  <option value="name">Name</option>
                  <option value="price">Price</option>
                </select>
              </label>
              <SortDirectionButton direction={setPrintingDirection} onToggle={toggleSetDirection} />
              <span>View</span>
              <div className="view-switch" role="group" aria-label="Set printing view options">
                {(
                  [
                    ["list", "List"],
                    ["grid", "Grid"],
                  ] as Array<[CardDirectoryView, string]>
                ).map(([value, label]) => (
                  <button
                    type="button"
                    key={value}
                    aria-pressed={setPrintingView === value}
                    onClick={() => setSetPrintingView(value)}
                  >
                    {label}
                  </button>
                ))}
              </div>
              {setPrintingView === "grid" && <CardSizeSlider />}
              <div className="set-booster-row">
                <span>Booster</span>
                <SearchFilterPills label="Booster">
                  {BOOSTER_OPTIONS.map((option) => (
                    <button
                      type="button"
                      key={option.value}
                      aria-pressed={setBoosters.includes(option.value)}
                      onClick={() => toggleSetBooster(option.value)}
                    >
                      {option.label}
                    </button>
                  ))}
                </SearchFilterPills>
              </div>
            </div>

            <div
              ref={printingGridRef}
              className={`card-directory-grid card-directory-grid--${setPrintingView} browse-grid browse-grid--${setPrintingView}`}
            >
              {printings.slice(0, printingRendered).map((printing, index) => {
                const tile = cardDirectoryItemForPrinting(printing);
                return tile ? (
                  <CardDirectoryTile
                    key={printing.printingId}
                    card={tile.card}
                    detail={tile.detail}
                    view={setPrintingView}
                    sort="name"
                    onChoose={() => {
                      setOpenIndex(index);
                      onPushCardsRoute(cardPrintingHash(printing.printingId));
                    }}
                    writeToken=""
                  />
                ) : null;
              })}
            </div>
            {selectedSet && (
              <LoadMore
                hasMore={printingHasMore}
                loading={loadingMoreSet}
                failed={loadMoreSetFailed}
                onLoad={() => loadSetPage(selectedSet, printings.length)}
                shown={printingRendered}
                total={setResult.page.totalPrintings}
              />
            )}
          </section>
        )}
      </div>
      {active && cardRoute && (
        <CardView
          oracleId={cardRoute.oracleId}
          printingId={shownPrintingId}
          onPrevious={position > 0 ? () => stepTo(position - 1) : undefined}
          onNext={position >= 0 && position + 1 < stepItems.length ? () => stepTo(position + 1) : undefined}
          onShowPrinting={(oracleId, printingId) => onReplaceCard(cardHash(oracleId, printingId))}
          onClose={onCloseCard}
          actions={({ refusal, ...card }) => {
            const key = `${card.oracleId}|${card.printingId ?? ""}|${card.finish ?? ""}`;
            return (
              <>
                <AddToDeckAction
                  key={card.oracleId}
                  card={card}
                  writeToken={writeToken}
                  refusal={refusal}
                  onAddToBinder={() => {
                    if (!card.printingId || !card.finish) return;
                    setBinderNotice(null);
                    setBinderTarget({
                      scope: "card",
                      key,
                      cardName: card.cardName,
                      printingId: card.printingId,
                      finish: card.finish,
                      setCode: card.setCode ?? "",
                      collectorNumber: card.collectorNumber ?? "",
                      language: card.language || undefined,
                    });
                  }}
                />
                {binderNotice?.scope === "card" && binderNotice.key === key && (
                  <div className="add-to-deck-form-actions add-to-wishlist-result">
                    <p className="add-to-deck-message" role="status">
                      {binderNotice.text}
                    </p>
                    {binderNotice.undo && (
                      <button
                        type="button"
                        className="secondary-button"
                        disabled={binderUndoBusy}
                        onClick={() => void undoBinderAdd()}
                      >
                        Undo
                      </button>
                    )}
                  </div>
                )}
              </>
            );
          }}
        />
      )}
      {binderTarget && (
        <AddToBinderDialog
          card={binderTarget}
          writeToken={writeToken}
          onClose={() => setBinderTarget(null)}
          onDone={(result) => {
            const target = binderTarget;
            setBinderTarget(null);
            setBinderNotice({
              scope: target.scope,
              key: target.key,
              text: `Added ${result.quantity} ${result.quantity === 1 ? "copy" : "copies"} to “${result.binderName}”.`,
              undo: { collectionId: result.collectionId, snapshotId: result.snapshotId },
            });
            notifyCollectionPublicationChanged();
          }}
        />
      )}
      {active && binderNotice?.scope === "list" && (
        <div className="deck-undo-toast deck-action-notice" role="status" aria-live="polite">
          <span>{binderNotice.text}</span>
          {binderNotice.undo && (
            <button type="button" disabled={binderUndoBusy} onClick={() => void undoBinderAdd()}>
              <span>Undo</span>
            </button>
          )}
          <button type="button" aria-label="Dismiss" onClick={() => setBinderNotice(null)}>
            <Icon name="close" className="ui-icon--button" />
          </button>
        </div>
      )}
      {active && catalogFilterOverlayOpen && (
        <div
          className="filter-overlay cards-filter-overlay"
          role="dialog"
          aria-modal="true"
          aria-labelledby="catalog-filters-title"
        >
          <button
            type="button"
            className="filter-overlay-backdrop"
            aria-label="Dismiss filters"
            onClick={closeCatalogFilters}
          />
          <div
            className="filter-overlay-panel"
            ref={catalogFilterOverlay}
            onKeyDown={(event) => containFocus(event.currentTarget, event)}
          >
            <button
              type="button"
              className="preview-close filter-overlay-close"
              onClick={closeCatalogFilters}
              aria-label="Close filters"
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
            <CatalogFilterPanel
              filters={catalogFilters}
              onChange={(filters) => {
                setCatalogFilters(filters);
              }}
              groupPrintings={groupPrintings}
              onGroupPrintingsChange={(value) => {
                setGroupPrintings(value);
              }}
              digitalPlatforms={digitalPlatforms}
              resultCount={directoryTotal}
              loading={directoryState === "loading" || searching}
              onClose={closeCatalogFilters}
            />
          </div>
        </div>
      )}
    </>
  );
}
