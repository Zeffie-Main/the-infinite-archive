import {
  type CollectionCandidate,
  cardSearchResponseSchema,
  collectionCandidatesResponseSchema,
  type DeckEntry,
  deckConstructionSearchResponseSchema,
  type Finish,
} from "@mtg-tool/shared";
import { type ReactNode, type Ref, useEffect, useId, useMemo, useRef, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";
import { localImageSource } from "../image-source.js";
import { FinishOverlay } from "../shared/finish-overlay.js";
import "../shared/quick-options.css";
import { Icon } from "../shared/icons.js";
import { addToDeckBoards, validAddQuantity } from "./add-to-deck.js";
import {
  type BuildSearchHistoryEntry,
  type BuildSearchRanking,
  buildSearchAge,
  clearBuildSearchHistory,
  readBuildSearchHistory,
  recordBuildSearch,
} from "./build-search-history.js";
import type { ConstructionCard } from "./construction-entry.js";
import { DeckManaCost } from "./deck-mana-cost.js";
import { useDialogFocusTrap } from "./dialog-focus.js";
import "./build/build-search.css";

export type ConstructionMatch = ReturnType<typeof cardSearchResponseSchema.parse>["matches"][number];
type ConstructionFacts = Partial<
  Omit<ReturnType<typeof deckConstructionSearchResponseSchema.parse>["matches"][number], keyof ConstructionMatch>
>;
type RankedMatch = ConstructionMatch & ConstructionFacts;
/** Build mode's ranking controls; the default sort, pool and budget keep the plain catalog search. */
type ConstructionRanking = BuildSearchRanking;

/** The one-line filter summary shared by the ranking disclosure and saved searches. */
function rankingLabel(ranking: BuildSearchRanking, binders: { collectionId: string; displayName: string }[]): string {
  return [
    ranking.sort === "owned-budget" ? "Owned first" : "",
    ranking.pool === "none"
      ? "No ownership"
      : ranking.pool
        ? (binders.find((binder) => binder.collectionId === ranking.pool)?.displayName ?? "Owned binder")
        : "",
    ranking.budget !== "" ? `≤ $${ranking.budget}` : "",
  ]
    .filter(Boolean)
    .join(" · ");
}
const budgetPattern = /^\d{1,7}(\.\d{1,2})?$/;

export const deckBoardLabels: Record<string, string> = {
  commander: "Commander",
  mainboard: "Mainboard",
  sideboard: "Sideboard",
  companion: "Companion",
  considering: "Maybeboard",
  maybeboard: "Maybeboard",
};

/** Focus target for the add-card search; the empty commander slot points here. */
export const deckCardSearchId = "deck-card-search";
/** A separate id keeps the modal commander search from duplicating the page search id. */
export const deckCommanderSearchId = "deck-commander-search";

/** Debounced catalog search shared by the page search and the Commander overlay. */
function useCardSearch(
  deckId: string | undefined,
  rawQuery: string,
  collectionOnly: boolean,
  onError: (message: string) => void,
  ranking?: ConstructionRanking,
) {
  const [matches, setMatches] = useState<RankedMatch[]>([]);
  const [searching, setSearching] = useState(false);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    const query = rawQuery.trim();
    if (!deckId || query.length < 2) {
      setMatches([]);
      setSearching(false);
      setFailed(false);
      return;
    }
    const controller = new AbortController();
    setMatches([]);
    setFailed(false);
    setSearching(true);
    const timer = window.setTimeout(() => {
      const url = ranking
        ? `/api/decks/${deckId}/construction-search?q=${encodeURIComponent(query)}&sort=${ranking.sort}&pool=${encodeURIComponent(ranking.pool || "all")}${ranking.budget ? `&budget=${ranking.budget}` : ""}${collectionOnly ? "&collectionOnly=1" : ""}`
        : `/api/cards/search?q=${encodeURIComponent(query)}&limit=10${collectionOnly ? "&collectionOnly=1" : ""}`;
      void Promise.all([
        readApiJson(url, { signal: controller.signal }),
        ranking
          ? readApiJson(
              `/api/cards/search?q=${encodeURIComponent(query)}&limit=100${collectionOnly ? "&collectionOnly=1" : ""}`,
              { signal: controller.signal },
            )
          : Promise.resolve(null),
      ])
        .then(([body, plainBody]) => {
          if (controller.signal.aborted) return;
          const matches = parseWire(
            ranking ? deckConstructionSearchResponseSchema : cardSearchResponseSchema,
            body,
          ).matches;
          const plain = plainBody ? parseWire(cardSearchResponseSchema, plainBody).matches : [];
          setMatches(
            matches.map((match) => {
              const flavor = plain.find(
                (candidate) =>
                  candidate.oracleId === match.oracleId &&
                  candidate.matchedName === match.matchedName &&
                  candidate.flavorPrinting,
              );
              if (!flavor) return match;
              const { addPrinting: _addPrinting, preview: _preview, defaultFinish: _defaultFinish, ...rest } = match;
              return { ...rest, ...flavor };
            }),
          );
        })
        .catch((error) => {
          if ((error as Error).name !== "AbortError") {
            setFailed(true);
            onError((error as Error).message);
          }
        })
        .finally(() => {
          if (!controller.signal.aborted) setSearching(false);
        });
    }, 180);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
    };
  }, [collectionOnly, rawQuery, deckId, ranking?.sort, ranking?.pool, ranking?.budget, attempt]);
  return {
    matches,
    searching,
    failed,
    clear: () => {
      setMatches([]);
      setFailed(false);
    },
    retry: () => setAttempt((value) => value + 1),
  };
}

/** The editor's add-a-card search: debounced catalog search and result list. */
export function DeckConstructionSearch({
  back,
  deckId,
  busy,
  collectionOnly,
  onCollectionOnlyChange,
  onAdd,
  onError,
  collectionToggle,
  statsToggle,
  buildMode = false,
  barRef,
  above,
  listName = "deck",
}: {
  /** The screen's back control, pinned with the search instead of above it. */
  back?: ReactNode;
  deckId: string | undefined;
  busy: boolean;
  collectionOnly: boolean;
  onCollectionOnlyChange: (value: boolean) => void;
  /** Returns true when the card was accepted and the search should clear. */
  onAdd: (match: ConstructionMatch & Pick<ConstructionCard, "quantity">, board: DeckEntry["board"]) => boolean;
  onError: (message: string) => void;
  collectionToggle: ReactNode;
  /** Optional action after the collection toggle, last in the search row. */
  statsToggle?: ReactNode;
  buildMode?: boolean;
  /** Lets the screen measure the pinned bar for the preview offset. */
  barRef?: Ref<HTMLElement>;
  /** The saved deck's compact name and stats line, above the search row. */
  above?: ReactNode;
  /** What the cards go into; a list that is not a deck keeps the focus in the search after an add. */
  listName?: string;
}) {
  const [constructionQuery, setConstructionQuery] = useState("");
  const [suggestionsOpen, setSuggestionsOpen] = useState(false);
  const [board, setBoard] = useState<DeckEntry["board"]>("mainboard");
  const [quantity, setQuantity] = useState("1");
  const [sort, setSort] = useState<ConstructionRanking["sort"]>("name");
  const [pool, setPool] = useState("");
  const [budget, setBudget] = useState("");
  const [history, setHistory] = useState<BuildSearchHistoryEntry[]>(() => (buildMode ? readBuildSearchHistory() : []));
  const [historyOpen, setHistoryOpen] = useState(true);
  /** The options panel stays open until its toggle or Escape closes it (#1452). */
  const [optionsOpen, setOptionsOpen] = useState(false);
  const optionsToggle = useRef<HTMLButtonElement>(null);
  const historyListId = useId();
  const quantityInputId = useId();
  const optionsPanelId = useId();
  const [binders, setBinders] = useState<{ collectionId: string; displayName: string }[]>([]);
  const budgetValid = budget === "" || budgetPattern.test(budget);
  const ranked = buildMode && (sort !== "name" || pool !== "" || (budget !== "" && budgetValid));
  const ranking = useMemo<ConstructionRanking | undefined>(
    () => (ranked ? { sort, pool, budget: budgetValid ? budget : "" } : undefined),
    [ranked, sort, pool, budget, budgetValid],
  );
  useEffect(() => {
    if (!buildMode) return;
    const controller = new AbortController();
    void readApiJson<{ destinations?: { collectionId: string; displayName: string }[] }>(
      "/api/collection/named/destinations",
      { signal: controller.signal },
    )
      .then((body) => {
        if (!controller.signal.aborted) setBinders(body.destinations ?? []);
      })
      .catch(() => {
        // Without binders the pool list keeps its fixed choices.
      });
    return () => controller.abort();
  }, [buildMode]);
  const searchInput = useRef<HTMLInputElement>(null);
  const {
    matches: constructionMatches,
    searching: constructionSearching,
    failed: constructionFailed,
    clear,
    retry: retryConstructionSearch,
  } = useCardSearch(deckId, constructionQuery, collectionOnly, onError, ranking);
  const amount = Number(quantity);
  const quantityValid = validAddQuantity(amount);
  /** The chevrons share the input's 1–10,000 range; an empty or invalid value steps from the nearer end. */
  const stepQuantity = (delta: 1 | -1) => {
    const current = validAddQuantity(Number(quantity)) ? Number(quantity) : delta === 1 ? 0 : 2;
    setQuantity(String(Math.min(10_000, Math.max(1, current + delta))));
  };
  /** Enter or activating a result owns a history entry; typing alone never does. */
  const rememberSearch = () => {
    const query = constructionQuery.trim();
    if (!buildMode || query.length < 2) return;
    setHistory(recordBuildSearch({ query, sort, pool, budget: budgetValid ? budget : "" }));
  };
  const restoreSearch = (entry: BuildSearchHistoryEntry) => {
    setConstructionQuery(entry.query);
    setSort(entry.sort);
    setPool(entry.pool);
    setBudget(entry.budget);
    setSuggestionsOpen(true);
    searchInput.current?.focus();
  };
  const addConstructionCard = (match: ConstructionMatch) => {
    if (!onAdd(buildMode ? { ...match, quantity: amount } : match, board)) return;
    setConstructionQuery("");
    clear();
    if (buildMode || listName !== "deck") searchInput.current?.focus();
  };
  return (
    <section
      ref={barRef}
      className={`deck-construction-controls${buildMode ? " build-search-controls" : ""}`}
      aria-label={`Add cards to ${listName}`}
    >
      {above}
      {back}
      <div
        className="deck-construction-search-field"
        onBlur={(event) => {
          const next = event.relatedTarget;
          if (!(next instanceof Node) || !event.currentTarget.contains(next)) setSuggestionsOpen(false);
        }}
      >
        <label>
          <span className="deck-visually-hidden">Search cards to add</span>
          <input
            ref={searchInput}
            id={listName === "deck" ? deckCardSearchId : `${listName}-card-search`}
            className="deck-construction-search-input"
            type="search"
            value={constructionQuery}
            onChange={(event) => {
              setConstructionQuery(event.currentTarget.value);
              setSuggestionsOpen(true);
            }}
            onKeyDown={(event) => {
              if (!buildMode || event.key !== "Enter" || event.repeat || event.nativeEvent.isComposing) return;
              rememberSearch();
              if (!suggestionsOpen || constructionSearching) return;
              const first = constructionMatches[0];
              if (first && !busy && quantityValid) {
                event.preventDefault();
                addConstructionCard(first);
              }
            }}
            onFocus={() => setSuggestionsOpen(true)}
            placeholder={buildMode ? "Add cards" : "Add a card…"}
            disabled={busy && !buildMode}
          />
        </label>
        <div className="deck-construction-search-actions">
          {constructionQuery !== "" && (
            <button
              type="button"
              className="deck-construction-search-clear"
              aria-label="Clear card search"
              onClick={() => {
                setConstructionQuery("");
                clear();
                setSuggestionsOpen(false);
                searchInput.current?.focus();
              }}
            >
              <Icon name="close" className="ui-icon--button" />
            </button>
          )}
          <button
            type="button"
            className={`deck-construction-collection-toggle${collectionOnly ? " deck-construction-collection-toggle--active" : ""}`}
            aria-label="Search only cards in my collection"
            title="Search only cards in my collection"
            aria-pressed={collectionOnly}
            onClick={() => onCollectionOnlyChange(!collectionOnly)}
          >
            <span className="deck-construction-collection-check" aria-hidden="true">
              {collectionOnly && <Icon name="check" />}
            </span>
            Collection only
          </button>
        </div>
        {buildMode && (
          <button
            ref={optionsToggle}
            type="button"
            className="quick-options-toggle build-search-options-toggle"
            aria-label="Search options"
            title="Search options"
            aria-expanded={optionsOpen}
            aria-controls={optionsPanelId}
            onClick={() => setOptionsOpen((open) => !open)}
          >
            <Icon name="sliders" className="sliders-icon" />
          </button>
        )}
        <div
          className={`build-search-dropdown${buildMode ? " build-search-dropdown--build" : ""}${optionsOpen ? " build-search-dropdown--options" : ""}`}
        >
          {buildMode && suggestionsOpen && constructionQuery.trim() === "" && (
            <div className="build-search-history">
              <div className="build-search-history-head">
                <button
                  type="button"
                  className="build-search-history-toggle"
                  aria-expanded={historyOpen}
                  aria-controls={historyListId}
                  onClick={() => setHistoryOpen((open) => !open)}
                >
                  Recent searches <Icon name="chevron-down" className="ui-icon--label" />
                </button>
                {history.length > 0 && (
                  <button
                    type="button"
                    className="build-search-history-clear"
                    onClick={() => {
                      setHistory(clearBuildSearchHistory());
                      searchInput.current?.focus();
                    }}
                  >
                    Clear
                  </button>
                )}
              </div>
              <div id={historyListId} className="build-search-history-list" hidden={!historyOpen}>
                {history.length ? (
                  <ul aria-label="Recent searches">
                    {history.map((entry) => (
                      <li key={`${entry.query}|${entry.sort}|${entry.pool}|${entry.budget}`}>
                        <button type="button" onClick={() => restoreSearch(entry)}>
                          <span className="build-search-history-query">{entry.query}</span>
                          <small>
                            {rankingLabel(entry, binders) || "Name order"} · {buildSearchAge(entry.at)}
                          </small>
                        </button>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No recent searches.</p>
                )}
              </div>
            </div>
          )}
          {suggestionsOpen && constructionQuery.trim().length >= 2 && (
            <div
              className="deck-construction-results"
              role="group"
              aria-label="Card search results"
              onFocus={() => setSuggestionsOpen(true)}
            >
              {constructionSearching ? (
                <span role="status">Searching the active local catalog…</span>
              ) : constructionFailed ? (
                <div className="precon-explore-message" role="alert">
                  <p>The card search failed.</p>
                  <button type="button" className="secondary-button" onClick={retryConstructionSearch}>
                    Retry
                  </button>
                </div>
              ) : constructionMatches.length ? (
                constructionMatches.map((match) => {
                  const actionable = !busy && quantityValid;
                  return (
                    <button
                      type="button"
                      key={match.oracleId}
                      onClick={() => {
                        rememberSearch();
                        addConstructionCard(match);
                      }}
                      disabled={!actionable}
                      onKeyDown={
                        buildMode
                          ? (event) => {
                              if (event.key === "Enter" && event.repeat) event.preventDefault();
                              if (event.key === "ArrowDown" || event.key === "ArrowUp") {
                                event.preventDefault();
                                const results = Array.from(
                                  event.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>(
                                    "button:enabled",
                                  ) ?? [],
                                );
                                const index = results.indexOf(event.currentTarget);
                                results[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
                              }
                            }
                          : undefined
                      }
                    >
                      <span className="deck-construction-result-thumb" aria-hidden="true">
                        {match.addPrinting ? (
                          <img
                            src={localImageSource(
                              match.addPrinting.printingId,
                              match.addPrinting.faceIndex,
                              match.addPrinting.smallImage ? "small" : match.addPrinting.imageSize,
                            )}
                            alt=""
                            loading="lazy"
                            draggable={false}
                          />
                        ) : null}
                      </span>
                      <span className="deck-construction-result-name">
                        {match.flavorPrinting ? match.matchedName : match.canonicalName}
                        {match.flavorPrinting ? (
                          <small className="deck-construction-result-alias">
                            {match.canonicalName} · {match.flavorPrinting.setCode.toUpperCase()} #
                            {match.flavorPrinting.collectorNumber}
                          </small>
                        ) : match.matchKind === "printed" && match.matchedName !== match.canonicalName ? (
                          <small className="deck-construction-result-alias">Printed as {match.matchedName}</small>
                        ) : null}
                      </span>
                    </button>
                  );
                })
              ) : (
                <span>
                  {collectionOnly
                    ? "No matching cards in your active collection."
                    : "No matching cards in the active local catalog."}
                </span>
              )}
            </div>
          )}
          {buildMode && (
            <div
              id={optionsPanelId}
              className="quick-options-panel build-search-options-panel"
              hidden={!optionsOpen}
              onKeyDown={(event) => {
                if (event.key !== "Escape") return;
                event.stopPropagation();
                setOptionsOpen(false);
                optionsToggle.current?.focus();
              }}
            >
              <div className="build-search-destination">
                <label>
                  Destination
                  <select value={board} onChange={(event) => setBoard(event.currentTarget.value as DeckEntry["board"])}>
                    {addToDeckBoards.map(([value]) => (
                      <option key={value} value={value}>
                        {deckBoardLabels[value]}
                      </option>
                    ))}
                  </select>
                </label>
                <div className="build-search-quantity">
                  <label htmlFor={quantityInputId}>Quantity</label>
                  <span className="build-search-quantity-field">
                    <input
                      id={quantityInputId}
                      type="number"
                      min="1"
                      max="10000"
                      value={quantity}
                      aria-invalid={!quantityValid}
                      onChange={(event) => setQuantity(event.currentTarget.value)}
                    />
                    <span className="build-search-quantity-step">
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label="Increase quantity"
                        title="Increase quantity"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => stepQuantity(1)}
                      >
                        <Icon name="chevron-up" />
                      </button>
                      <button
                        type="button"
                        tabIndex={-1}
                        aria-label="Decrease quantity"
                        title="Decrease quantity"
                        onMouseDown={(event) => event.preventDefault()}
                        onClick={() => stepQuantity(-1)}
                      >
                        <Icon name="chevron-down" />
                      </button>
                    </span>
                  </span>
                </div>
                {!quantityValid && <small role="status">Enter a whole quantity between 1 and 10,000.</small>}
              </div>
              <div className="build-search-ranking">
                <label>
                  Sort
                  <select value={sort} onChange={(event) => setSort(event.currentTarget.value as typeof sort)}>
                    <option value="name">Name</option>
                    <option value="owned-budget">Owned first, then budget</option>
                  </select>
                </label>
                <label>
                  Ownership pool
                  <select value={pool} onChange={(event) => setPool(event.currentTarget.value)}>
                    <option value="">Every binder</option>
                    {binders.map((binder) => (
                      <option key={binder.collectionId} value={binder.collectionId}>
                        {binder.displayName}
                      </option>
                    ))}
                    <option value="none">No ownership</option>
                  </select>
                </label>
                <label>
                  Budget (USD)
                  <input
                    type="text"
                    inputMode="decimal"
                    value={budget}
                    aria-invalid={!budgetValid}
                    onChange={(event) => setBudget(event.currentTarget.value.trim())}
                  />
                </label>
                {!budgetValid && <small role="status">Enter a budget like 5 or 5.50.</small>}
              </div>
            </div>
          )}
        </div>
      </div>
      {collectionToggle}
      {statsToggle}
    </section>
  );
}

type CommanderCandidate = ConstructionCard & {
  /** The owned finish, so a collection card keeps its foil sheen. */
  finish?: Finish;
  image?: { printingId: string; faceIndex: number; imageSize: "small" | "normal" };
  /** Owned copies across every binder (collection rows only). */
  quantity?: number;
  /** A lot without a resolved card identity: shown, never addable. */
  unknown?: boolean;
};

/** One candidate in the deck list's row look: cropped art, name, mana cost, no set symbol. */
function CommanderCandidateRow({
  card,
  cost,
  disabled,
  onPick,
}: {
  card: CommanderCandidate;
  cost: string | undefined;
  disabled: boolean;
  onPick: () => void;
}) {
  const [failed, setFailed] = useState(false);
  const image = card.image;
  return (
    <li className="deck-entry-row deck-commander-candidate">
      <div className="deck-entry-thumbnail">
        {image && !failed ? (
          <img
            src={localImageSource(image.printingId, image.faceIndex, image.imageSize)}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => setFailed(true)}
          />
        ) : (
          <span role="img" aria-label="No sourced artwork" />
        )}
        <FinishOverlay finish={card.finish} />
      </div>
      <div className="deck-entry-summary">
        <div className="deck-entry-title">
          <button
            type="button"
            className="deck-entry-name deck-entry-name--button"
            disabled={disabled}
            onClick={onPick}
          >
            {card.canonicalName}
          </button>
        </div>
        {card.unknown && card.canonicalName !== "Unknown card" ? <small>Unknown card</small> : null}
        {card.unknown ? null : <DeckManaCost fact={cost ? { state: "known", value: cost } : undefined} />}
      </div>
      {card.quantity ? (
        <span className="deck-entry-quantity" aria-label={`Owned ${card.quantity}`}>
          {card.quantity}
        </span>
      ) : null}
    </li>
  );
}

const maxCostIds = 300;
const maxCollectionLots = 3000;

/** The Commander add flow as a modal overlay: one search, a Collection toggle and a deck-row list. */
export function DeckCommanderSearchOverlay({
  deckId,
  busy,
  onClose,
  onAdd,
  onError,
  returnFocus,
  label = "Add a Commander",
  searchLabel = "Search for a commander",
  placeholder = "Search commanders",
  closeLabel = "Close commander search",
  candidatesLabel = "Commander candidates",
  inputId = deckCommanderSearchId,
}: {
  deckId: string | undefined;
  busy: boolean;
  onClose: () => void;
  onAdd: (card: ConstructionCard, board: DeckEntry["board"]) => boolean;
  onError: (message: string) => void;
  returnFocus?: () => HTMLElement | null;
  label?: string;
  searchLabel?: string;
  placeholder?: string;
  closeLabel?: string;
  candidatesLabel?: string;
  inputId?: string;
}) {
  const dialogRef = useRef<HTMLElement>(null);
  useDialogFocusTrap(dialogRef, true, onClose, {
    initialFocus: () => document.getElementById(inputId),
    returnFocus,
    lockBodyScroll: true,
  });
  const [query, setQuery] = useState("");
  const [collectionOnly, setCollectionOnly] = useState(false);
  const typed = query.trim();
  const searching = typed.length >= 2;
  const search = useCardSearch(deckId, query, collectionOnly, onError);
  const [owned, setOwned] = useState<{ candidates: CollectionCandidate[]; truncated: boolean } | null>(null);
  const listOwned = collectionOnly && typed === "";
  useEffect(() => {
    if (!listOwned || owned) return;
    const controller = new AbortController();
    void readApiJson<unknown>("/api/collection/named/candidates", { signal: controller.signal })
      .then((body) => setOwned(parseWire(collectionCandidatesResponseSchema, body)))
      .catch((error) => {
        if ((error as Error).name !== "AbortError") onError((error as Error).message);
      });
    return () => controller.abort();
  }, [listOwned, owned]);
  const rows: CommanderCandidate[] = searching
    ? search.matches.map((match) => ({
        ...match,
        image: match.preview && {
          printingId: match.preview.printingId,
          faceIndex: match.preview.faceIndex,
          imageSize: match.preview.smallImage ? "small" : "normal",
        },
      }))
    : listOwned
      ? (owned?.candidates ?? []).map((card) => ({
          // An unresolved lot has no Oracle identity, so its stable key stands in for it.
          oracleId: card.oracleId ?? card.key,
          canonicalName: card.cardName,
          ...(card.printingId ? { printingId: card.printingId } : {}),
          ...(card.finish ? { defaultFinish: card.finish, finish: card.finish } : {}),
          // A candidate without a sourced scan keeps the placeholder instead of inventing a request.
          ...(card.printingId && card.imageSize
            ? {
                image: {
                  printingId: card.printingId,
                  faceIndex: card.imageFace ?? 0,
                  imageSize: card.imageSize,
                },
              }
            : {}),
          quantity: card.quantity,
          ...(card.oracleId ? {} : { unknown: true }),
        }))
      : [];
  const [costs, setCosts] = useState<Record<string, string>>({});
  const missingCosts = [...new Set(rows.filter((row) => !row.unknown).map((row) => row.oracleId))].filter(
    (id) => !(id in costs),
  );
  const missingKey = missingCosts.join(",");
  useEffect(() => {
    if (!missingKey) return;
    const controller = new AbortController();
    const asked = missingKey.split(",");
    const chunks = Array.from({ length: Math.ceil(asked.length / maxCostIds) }, (_, index) =>
      asked.slice(index * maxCostIds, (index + 1) * maxCostIds),
    );
    void Promise.all(
      chunks.map((chunk) =>
        readApiJson<{ costs: Record<string, string> }>(`/api/cards/mana-costs?oracleIds=${chunk.join(",")}`, {
          signal: controller.signal,
        }).then((body) => body.costs),
      ),
    )
      // Remember every asked id so an unsourced cost is not requested again.
      .then((results) =>
        setCosts((current) => ({
          ...current,
          ...Object.fromEntries(asked.map((id) => [id, ""])),
          ...Object.assign({}, ...results),
        })),
      )
      .catch(() => {});
    return () => controller.abort();
  }, [missingKey]);
  return (
    <div
      className="deck-modal-backdrop"
      onMouseDown={(event) => {
        if (event.target === event.currentTarget) onClose();
      }}
    >
      <section
        ref={dialogRef}
        className="deck-modal deck-commander-search"
        role="dialog"
        aria-modal="true"
        aria-label={label}
      >
        <button type="button" className="deck-modal-close" aria-label={closeLabel} onClick={onClose}>
          <Icon name="close" className="ui-icon--button" />
        </button>
        <div className="deck-commander-search-bar">
          <label>
            <span className="deck-visually-hidden">{searchLabel}</span>
            <input
              id={inputId}
              type="search"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
              placeholder={placeholder}
              disabled={busy}
            />
          </label>
          <button
            type="button"
            className={`deck-commander-collection-toggle${collectionOnly ? " is-on" : ""}`}
            aria-pressed={collectionOnly}
            onClick={() => setCollectionOnly((value) => !value)}
          >
            Collection
          </button>
        </div>
        <div
          className="deck-commander-search-list deck-content deck-content--list"
          role="group"
          aria-label={candidatesLabel}
        >
          {rows.length ? (
            <section className="deck-board">
              <ul>
                {rows.map((card) => (
                  <CommanderCandidateRow
                    key={`${card.oracleId}|${card.printingId ?? ""}|${card.finish ?? ""}`}
                    card={card}
                    cost={costs[card.oracleId]}
                    disabled={
                      busy ||
                      Boolean(card.unknown) ||
                      !(card.preview?.printingId ?? card.printingId) ||
                      !card.defaultFinish
                    }
                    onPick={() => onAdd(card, "commander")}
                  />
                ))}
              </ul>
              {listOwned && owned?.truncated ? (
                <p role="status">Showing the first {maxCollectionLots} collection lots; search to find others.</p>
              ) : null}
            </section>
          ) : searching ? (
            search.searching ? (
              <p role="status">Searching the active local catalog…</p>
            ) : search.failed ? (
              <div className="precon-explore-message" role="alert">
                <p>The card search failed.</p>
                <button type="button" className="secondary-button" onClick={search.retry}>
                  Retry
                </button>
              </div>
            ) : (
              <p role="status">
                {collectionOnly
                  ? "No matching cards in your active collection."
                  : "No matching cards in the active local catalog."}
              </p>
            )
          ) : (
            <p className="deck-commander-empty">
              {listOwned
                ? owned
                  ? "No cards in your collection yet."
                  : "Loading your collection…"
                : typed === ""
                  ? "Type a card name"
                  : "Type at least 2 characters"}
            </p>
          )}
        </div>
      </section>
    </div>
  );
}
