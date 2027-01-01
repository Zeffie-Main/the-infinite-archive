import {
  normalizeCatalogName,
  type PreconCopyResponse,
  type PreconDetail,
  type PreconFactsResponse,
  type PreconListItem,
} from "@mtg-tool/shared";
import { type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { ApiError, writeApiJson } from "../api/client.js";
import {
  fetchPreconDetail,
  fetchPreconFacts,
  fetchPreconList,
  preconCache,
  recheckPreconIdentity,
  takePrefetchedList,
} from "./precon-cache.js";
import { localImageSource } from "../image-source.js";
import { deckHash, preconExploreHash } from "../navigation.js";
import { cardCropClass } from "../shared/card-crop.js";
import { ContextMenu } from "../shared/context-menu.js";
import { DeckTextExportDialog } from "./text-export.js";
import { AddToDeckAction, type AddToDeckActionHandle, type AddToDeckCard } from "./add-to-deck.js";
import { formatLongDate, formatMoney } from "../shared/formatting.js";
import { Icon } from "../shared/icons.js";
import { DeckCardList } from "./deck-card-list.js";
import { deckBoardLabels } from "./deck-construction-search.js";
import type { DecksScreenProps } from "./deck-screen-types.js";
import { DeckStatsPinned, DeckStatsPopover } from "./deck-stats-strip.js";
import { CommanderColors } from "./deck-tile.js";
import { useDeckHoverPreview } from "./use-deck-hover-preview.js";
import "./precon-explore.css";

type SortDirection = "newest" | "oldest";
type Load<T> = { state: "loading" } | { state: "ready"; data: T } | { state: "error"; message: string };

function failureMessage(error: unknown): string {
  return error instanceof Error && error.message ? error.message : "The precons could not be read.";
}

function setLabel(precon: Pick<PreconListItem, "setCode" | "setName">) {
  return precon.setName ?? precon.setCode.toUpperCase();
}

export function filterPrecons(precons: PreconListItem[], query: string): PreconListItem[] {
  const name = normalizeCatalogName(query);
  if (!name) return precons;
  return precons.filter(
    (precon) =>
      normalizeCatalogName(precon.name).includes(name) ||
      (precon.commanderName != null && normalizeCatalogName(precon.commanderName).includes(name)),
  );
}

/** Planeswalker, Saga, Class and Case frames place their art lower, so those tiles crop to the art only. */
export function commanderArtClass(typeLine: string | null): string {
  const crop = cardCropClass(typeLine);
  return crop ? `deck-tile-art ${crop}` : "deck-tile-art";
}

function usePreconActions(precon: PreconListItem, writeToken: string, reloadDirectory?: () => void | Promise<void>) {
  const [menu, setMenu] = useState<{ x: number; y: number; opener: HTMLElement } | null>(null);
  const [exporting, setExporting] = useState(false);
  const [copying, setCopying] = useState(false);
  const [copyError, setCopyError] = useState("");
  const [refused, setRefused] = useState(false);
  const inFlight = useRef(false);
  const wishlistAction = useRef<AddToDeckActionHandle>(null);
  const commander = (precon as Partial<PreconDetail>).commanders?.[0];
  const commanderCard: AddToDeckCard = {
    cardName: precon.commanderName ?? precon.name,
    printingId:
      precon.commanderImage?.printingId ?? (commander?.identity === "known" ? commander.printingId : undefined),
    finish: commander?.identity === "known" ? (commander.finish ?? null) : null,
    ...(commander?.identity === "known" && commander.oracleId ? { oracleId: commander.oracleId } : {}),
  };
  const addToDecks = async () => {
    if (inFlight.current) return;
    if (refused) return;
    inFlight.current = true;
    setCopying(true);
    setCopyError("");
    try {
      const result = await writeApiJson<PreconCopyResponse>(`/api/precons/${encodeURIComponent(precon.id)}/copy`, {
        method: "POST",
        writeToken,
      });
      await reloadDirectory?.();
      window.location.hash = deckHash(result.deckId);
    } catch (error) {
      if (error instanceof ApiError && error.code === "precon-commander-unresolved") setRefused(true);
      setCopyError(
        error instanceof Error && error.message ? error.message : "The precon could not be added to your decks.",
      );
      setCopying(false);
    } finally {
      inFlight.current = false;
    }
  };
  const open = (opener: HTMLElement, x: number, y: number) => {
    opener.focus({ preventScroll: true });
    setMenu({ opener, x, y });
  };
  const handlers = {
    onContextMenu: (event: React.MouseEvent<HTMLElement>) => {
      if (
        event.currentTarget.tagName !== "BUTTON" &&
        (event.target as Element).closest("button, a, input, select, textarea, [role=menu]")
      )
        return;
      event.preventDefault();
      event.stopPropagation();
      open(event.currentTarget, event.clientX, event.clientY);
    },
    onKeyDown: (event: React.KeyboardEvent<HTMLElement>) => {
      if (event.currentTarget !== event.target) return;
      if (event.key !== "ContextMenu" && !(event.key === "F10" && event.shiftKey)) return;
      event.preventDefault();
      event.stopPropagation();
      const rect = event.currentTarget.getBoundingClientRect();
      open(event.currentTarget, rect.left + 12, rect.top + 12);
    },
  };
  const overlays = (
    <>
      <AddToDeckAction ref={wishlistAction} menuOnly writeToken={writeToken} card={commanderCard} />
      {menu && (
        <ContextMenu
          label={`${precon.name} actions`}
          x={menu.x}
          y={menu.y}
          opener={menu.opener}
          actions={[
            { label: "Add to My Decks", disabled: copying || refused, onSelect: () => void addToDecks() },
            { label: "Export", onSelect: () => setExporting(true) },
            {
              label: "Add commander to wishlist",
              disabled: !writeToken || !precon.commanderName,
              onSelect: () => wishlistAction.current?.openWishlistAt(menu.x, menu.y, menu.opener),
            },
          ]}
          onClose={(restore = true) => {
            if (restore) menu.opener.focus({ preventScroll: true });
            setMenu(null);
          }}
        />
      )}
      {exporting && (
        <DeckTextExportDialog preconId={precon.id} title={precon.name} onClose={() => setExporting(false)} />
      )}
    </>
  );
  return { handlers, overlays, copying, copyError, refused, addToDecks };
}

/** One Explore tile: commander art, deck name and colours. */
export function PreconTile({
  precon,
  onOpen,
  writeToken = "",
  reloadDirectory,
}: {
  precon: PreconListItem;
  onOpen: () => void;
  writeToken?: string;
  reloadDirectory?: () => void | Promise<void>;
}) {
  const actions = usePreconActions(precon, writeToken, reloadDirectory);
  const [failedArt, setFailedArt] = useState(false);
  const prefetch = useRef<ReturnType<typeof setTimeout> | null>(null);
  const interacting = useRef({ pointer: false, focus: false });
  useEffect(
    () => () => {
      if (prefetch.current !== null) clearTimeout(prefetch.current);
    },
    [],
  );
  const warm = (source: "pointer" | "focus", active: boolean) => {
    interacting.current[source] = active;
    if (active) {
      if (prefetch.current === null) {
        prefetch.current = setTimeout(() => {
          prefetch.current = null;
          void Promise.allSettled([
            preconCache.get("detail", precon.id) ?? fetchPreconDetail(precon.id),
            preconCache.get("facts", precon.id) ?? fetchPreconFacts(precon.id),
          ]);
        }, 150);
      }
    } else if (!interacting.current.pointer && !interacting.current.focus) {
      if (prefetch.current !== null) {
        clearTimeout(prefetch.current);
        prefetch.current = null;
      }
    }
  };
  const art =
    precon.commanderImage && !failedArt
      ? localImageSource(precon.commanderImage.printingId, precon.commanderImage.faceIndex, "normal")
      : "";
  return (
    <li className="deck-library-item">
      <button
        type="button"
        className="precon-tile"
        onClick={onOpen}
        {...actions.handlers}
        onPointerEnter={() => warm("pointer", true)}
        onPointerLeave={() => warm("pointer", false)}
        onFocus={() => warm("focus", true)}
        onBlur={() => warm("focus", false)}
      >
        {art ? (
          <img
            className={commanderArtClass(precon.commanderTypeLine)}
            src={art}
            alt=""
            loading="lazy"
            draggable={false}
            onError={() => setFailedArt(true)}
          />
        ) : (
          <span className="precon-tile-placeholder" role="img" aria-label="No sourced artwork">
            <span className="precon-tile-placeholder-name">{precon.commanderName ?? "Commander unknown"}</span>
          </span>
        )}
        <span className="deck-tile-copy">
          <strong>
            <span className="deck-tile-title">{precon.name}</span>
          </strong>
        </span>
        <CommanderColors
          deck={{
            commanderColors: precon.colorIdentity ?? [],
            commanderColorState: precon.colorIdentity ? "known" : "unknown",
          }}
        />
      </button>
      {actions.copyError && (
        <p role="alert" className="precon-copy-error">
          {actions.copyError}
        </p>
      )}
      {actions.overlays}
    </li>
  );
}

/**
 * The detail already carries names, quantities and boards, so its rows paint
 * before the facts read lands; art and the facts-dependent stats wait. Reusing the
 * deck list's row classes keeps the reserved height equal to the real rows.
 */
function PreconFactsPlaceholder({ precon }: { precon: PreconDetail }) {
  const boards = [
    { key: "commander", entries: precon.commanders },
    { key: "mainboard", entries: precon.mainBoard },
  ] as const;
  return (
    <div className="deck-card-list deck-content--list deck-card-list--placeholder" aria-hidden="true">
      <div className="deck-list-workspace">
        <div className="deck-list-preview-anchor" />
        <div className="deck-list-card-column">
          <div className="deck-list-toolbar deck-list-toolbar--end">
            <span className="deck-placeholder-toolbar" />
          </div>
          {boards.map((board) =>
            board.entries.length === 0 ? null : (
              <section
                className={`deck-board deck-board--${board.key}`}
                key={board.key}
                aria-label={deckBoardLabels[board.key]!}
              >
                <h3>
                  {deckBoardLabels[board.key]!}{" "}
                  <span>{board.entries.reduce((sum, entry) => sum + entry.count, 0)}</span>
                </h3>
                <ul>
                  {board.entries.map((entry, index) => (
                    <li
                      className={`deck-entry-row${board.key === "commander" ? " deck-entry-row--commander" : ""}`}
                      key={`${entry.setCode}:${entry.number}:${index}`}
                    >
                      <span className="deck-entry-thumbnail" />
                      <span className="deck-entry-summary">
                        <span className="deck-entry-title">
                          <span className="deck-entry-name">{entry.name}</span>
                        </span>
                      </span>
                      <span className="deck-entry-right">
                        <span className="deck-entry-quantity">{entry.count}</span>
                      </span>
                    </li>
                  ))}
                </ul>
              </section>
            ),
          )}
        </div>
      </div>
    </div>
  );
}

/** Presentation-only read-only precon view; its one action copies the precon into My Decks. */
export function PreconReadOnlyView({
  precon,
  facts,
  onBack,
  writeToken,
  reloadDirectory,
  onOpenCard,
}: {
  precon: PreconDetail;
  facts: Load<PreconFactsResponse>;
  onBack: () => void;
  writeToken: string;
  reloadDirectory?: () => void | Promise<void>;
  onOpenCard?: DecksScreenProps["onOpenCard"];
}) {
  const [pinned, setPinned] = useState(false);
  const [condensed, setCondensed] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const stickyRef = useRef<HTMLDivElement>(null);
  const fullRef = useRef<HTMLDivElement>(null);
  const compactRef = useRef<HTMLDivElement>(null);
  const controlsRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const sticky = stickyRef.current;
    const section = sectionRef.current;
    if (!sticky || !section || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      section.style.setProperty("--precon-sticky-height", `${sticky.offsetHeight}px`);
    });
    observer.observe(sticky);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const sticky = stickyRef.current;
    const full = fullRef.current;
    const compact = compactRef.current;
    const controls = controlsRef.current;
    if (!sticky || !full || !compact || !controls || typeof ResizeObserver === "undefined") return;
    const update = () => {
      if (!sticky.classList.contains("is-condensed")) {
        sticky.style.setProperty("--precon-full-h", `${full.offsetHeight + 38}px`);
      }
      sticky.style.setProperty("--precon-cond-h", `${compact.offsetHeight + 14}px`);
      if (!sticky.classList.contains("is-condensed")) {
        sticky.style.setProperty("--precon-controls-h", `${controls.offsetHeight + 22}px`);
      }
    };
    const observer = new ResizeObserver(update);
    observer.observe(full);
    observer.observe(compact);
    observer.observe(controls);
    update();
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    const sticky = stickyRef.current;
    if (!sticky) return;
    let frame = 0;
    const update = () => {
      frame = 0;
      const progress = Math.max(0, Math.min(window.scrollY / (160 * (sticky.currentCSSZoom ?? 1)), 1));
      sticky.style.setProperty("--condense", String(progress));
      setCondensed(progress >= 0.5);
    };
    const schedule = () => {
      if (!frame) frame = window.requestAnimationFrame(update);
    };
    window.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("resize", schedule);
    update();
    return () => {
      window.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      if (frame) window.cancelAnimationFrame(frame);
    };
  }, []);
  const factsByEntry = useMemo(
    () => new Map(facts.state === "ready" ? facts.data.facts.map((fact) => [fact.entryId, fact]) : []),
    [facts],
  );
  // The saved deck's instant preview, shared here: the idle batch fills this
  // cache and the browser image cache once the rows are interactive.
  const { preview, showHoverPreview, variants } = useDeckHoverPreview({
    entries: facts.state === "ready" ? facts.data.entries : undefined,
    factsByEntry,
    warmupKey: facts.state === "ready" ? precon.id : null,
    unavailableMessage: () => undefined,
    sharedCache: preconCache.previews,
  });
  const actions = usePreconActions(precon, writeToken, reloadDirectory);
  const { copying, copyError, refused, addToDecks } = actions;
  const info = (inline: boolean) => (
    <div
      ref={inline ? compactRef : fullRef}
      className={`precon-detail-info ${inline ? "precon-info-inline" : "precon-info-full"}`}
      aria-hidden={inline !== condensed}
      inert={inline !== condensed}
    >
      <h2 id={inline === condensed ? "precon-detail-title" : undefined}>{precon.name}</h2>
      <p className="precon-detail-meta">
        {setLabel(precon)} · <time dateTime={precon.releaseDate}>{formatLongDate(precon.releaseDate)}</time>
        {precon.marketPriceUsd === undefined ? null : ` · ${formatMoney(String(precon.marketPriceUsd), "USD")}`}
        {" · "}
        {precon.cardCount} cards
      </p>
      <CommanderColors
        deck={{
          commanderColors: precon.colorIdentity ?? [],
          commanderColorState: precon.colorIdentity ? "known" : "unknown",
        }}
      />
      <div className="precon-copy">
        <button
          type="button"
          className="primary-button"
          aria-busy={copying}
          disabled={copying || refused}
          onClick={() => void addToDecks()}
        >
          Add to my decks
        </button>
        {copyError && (
          <p role="alert" className="precon-copy-error">
            {copyError}
          </p>
        )}
      </div>
    </div>
  );
  return (
    <section ref={sectionRef} className="precon-detail decks-screen--precon" aria-labelledby="precon-detail-title">
      <div ref={stickyRef} className={`precon-detail-sticky${condensed ? " is-condensed" : ""}`}>
        <div ref={controlsRef} className="precon-detail-controls">
          <button
            type="button"
            className="back-to-directory deck-back-button"
            aria-label="Back to Explore"
            title="Back to Explore"
            onClick={onBack}
          >
            <Icon name="back" className="back-arrow-icon" />
          </button>
          {facts.state === "ready" && (
            <DeckStatsPopover
              entries={facts.data.entries}
              facts={factsByEntry}
              pinned={pinned}
              onPinnedChange={setPinned}
            />
          )}
        </div>
        <header className="precon-detail-header" tabIndex={0} {...actions.handlers}>
          <div className="precon-info-layers">
            {info(false)}
            {info(true)}
          </div>
          {facts.state === "ready" && pinned && !condensed && (
            <DeckStatsPinned entries={facts.data.entries} facts={factsByEntry} />
          )}
        </header>
        {facts.state === "ready" && pinned && condensed && (
          <DeckStatsPinned entries={facts.data.entries} facts={factsByEntry} />
        )}
      </div>
      {actions.overlays}
      {facts.state === "loading" && (
        <>
          <p className="deck-visually-hidden" role="status">
            Loading card facts…
          </p>
          <PreconFactsPlaceholder precon={precon} />
        </>
      )}
      {facts.state === "error" && <p role="alert">Card facts could not be loaded. {facts.message}</p>}
      {facts.state === "ready" && (
        <div className="deck-detail-layout">
          <div className="deck-editor">
            <div className="deck-content" tabIndex={-1} {...actions.handlers}>
              <DeckCardList
                readOnly
                entries={facts.data.entries}
                factsByEntry={factsByEntry}
                preview={preview}
                onHoverCard={showHoverPreview}
                onOpenCard={onOpenCard}
                previewVariants={variants}
                productTokens={precon.tokens.length ? precon.tokens : facts.data.tokens}
              />
            </div>
          </div>
        </div>
      )}
    </section>
  );
}

/** The Decks Explore section and its `#decks/explore/<preconId>` read-only route. */
export function PreconExplore({
  preconId,
  writeToken,
  reloadDirectory,
  onOpenCard,
}: {
  preconId?: string;
  writeToken: string;
  reloadDirectory?: () => void | Promise<void>;
  onOpenCard?: DecksScreenProps["onOpenCard"];
}) {
  const savedScroll = useRef<number | null>(null);
  const [direction, setDirection] = useState<SortDirection>("newest");
  const [query, setQuery] = useState("");
  const cachedList = preconCache.get("list");
  const [list, setList] = useState<Load<PreconListItem[]>>(
    cachedList ? { state: "ready", data: cachedList } : { state: "loading" },
  );
  const [listAttempt, setListAttempt] = useState(0);
  const [detailState, setDetail] = useState<{ id?: string; value: Load<PreconDetail> | { state: "missing" } }>(() => ({
    id: preconId,
    value:
      preconId && preconCache.get("detail", preconId)
        ? { state: "ready", data: preconCache.get("detail", preconId)! }
        : { state: "loading" },
  }));
  const [factsState, setFacts] = useState<{ id?: string; value: Load<PreconFactsResponse> }>(() => ({
    id: preconId,
    value:
      preconId && preconCache.get("facts", preconId)
        ? { state: "ready", data: preconCache.get("facts", preconId)! }
        : { state: "loading" },
  }));
  const [detailAttempt, setDetailAttempt] = useState(0);
  const [identityRevision, setIdentityRevision] = useState(0);
  useEffect(
    () =>
      preconCache.subscribe(() => {
        setList({ state: "loading" });
        setDetail({ value: { state: "loading" } });
        setFacts({ value: { state: "loading" } });
        setIdentityRevision((revision) => revision + 1);
      }),
    [],
  );

  useEffect(() => {
    const controller = new AbortController();
    const cached = preconCache.get("list");
    if (cached) setList({ state: "ready", data: cached });
    else setList({ state: "loading" });
    (takePrefetchedList() ?? fetchPreconList(controller.signal))
      .then((data) => {
        if (!controller.signal.aborted) setList({ state: "ready", data });
      })
      .catch((error) => {
        if (!controller.signal.aborted && !preconCache.get("list"))
          setList({ state: "error", message: failureMessage(error) });
      });
    return () => controller.abort();
  }, [listAttempt, identityRevision]);

  useEffect(() => {
    if (!preconId) return;
    const controller = new AbortController();
    const cachedDetail = preconCache.get("detail", preconId);
    const cachedFacts = preconCache.get("facts", preconId);
    const retry = detailAttempt > 0;
    setDetail({ id: preconId, value: cachedDetail ? { state: "ready", data: cachedDetail } : { state: "loading" } });
    setFacts({ id: preconId, value: cachedFacts ? { state: "ready", data: cachedFacts } : { state: "loading" } });
    if (retry || !cachedDetail) {
      fetchPreconDetail(preconId, retry)
        .then((data) => {
          if (!controller.signal.aborted) setDetail({ id: preconId, value: { state: "ready", data } });
        })
        .catch((error) => {
          if (controller.signal.aborted || preconCache.get("detail", preconId)) return;
          setDetail({
            id: preconId,
            value:
              error instanceof ApiError && error.status === 404
                ? { state: "missing" }
                : { state: "error", message: failureMessage(error) },
          });
        });
    }
    if (retry || !cachedFacts) {
      fetchPreconFacts(preconId, retry)
        .then((data) => {
          if (!controller.signal.aborted) setFacts({ id: preconId, value: { state: "ready", data } });
        })
        .catch((error) => {
          if (!controller.signal.aborted && !preconCache.get("facts", preconId))
            setFacts({ id: preconId, value: { state: "error", message: failureMessage(error) } });
        });
    }
    if (!retry && cachedDetail && cachedFacts) void recheckPreconIdentity();
    return () => controller.abort();
  }, [preconId, detailAttempt, identityRevision]);

  const cachedDetail = preconId && preconCache.get("detail", preconId);
  const cachedFacts = preconId && preconCache.get("facts", preconId);
  const detail =
    detailState.id === preconId
      ? detailState.value
      : cachedDetail
        ? { state: "ready" as const, data: cachedDetail }
        : { state: "loading" as const };
  const facts =
    factsState.id === preconId
      ? factsState.value
      : cachedFacts
        ? { state: "ready" as const, data: cachedFacts }
        : { state: "loading" as const };

  const groups = useMemo(() => {
    if (list.state !== "ready") return [];
    const sets = new Map<string, PreconListItem[]>();
    for (const precon of filterPrecons(list.data, query)) {
      const key = precon.setCode.toLowerCase();
      const entries = sets.get(key) ?? [];
      entries.push(precon);
      sets.set(key, entries);
    }
    return [...sets.values()].sort((left, right) => {
      const date = (entries: PreconListItem[]) =>
        entries.reduce((latest, entry) => (entry.releaseDate > latest ? entry.releaseDate : latest), "");
      const result = date(left).localeCompare(date(right));
      return direction === "newest" ? -result : result;
    });
  }, [direction, list, query]);

  useLayoutEffect(() => {
    if (!preconId && list.state === "ready" && savedScroll.current !== null) {
      window.scrollTo(0, savedScroll.current);
      savedScroll.current = null;
    }
  }, [preconId, list.state]);

  const backToExplore = () => {
    window.location.hash = preconExploreHash();
  };

  const listSection = (notice?: ReactNode) => (
    <section className="precon-explore" aria-labelledby="precon-explore-title">
      <h2 id="precon-explore-title" className="deck-visually-hidden">
        Explore
      </h2>
      <div className="precon-explore-controls">
        {list.state === "ready" && list.data.length > 0 && (
          <label className="deck-browse-search precon-search">
            <span className="deck-visually-hidden">Search precons by deck or commander name</span>
            <input
              type="search"
              placeholder="Search by deck or commander name"
              value={query}
              onChange={(event) => setQuery(event.currentTarget.value)}
            />
          </label>
        )}
        <label className="precon-sort">
          Sort
          <select value={direction} onChange={(event) => setDirection(event.currentTarget.value as SortDirection)}>
            <option value="newest">Newest first</option>
            <option value="oldest">Oldest first</option>
          </select>
        </label>
      </div>
      {notice}
      {list.state === "loading" && <p role="status">Loading precons…</p>}
      {list.state === "error" && (
        <div className="precon-explore-message" role="alert">
          <p>Precons could not be loaded. {list.message}</p>
          <button type="button" className="secondary-button" onClick={() => setListAttempt((attempt) => attempt + 1)}>
            Retry
          </button>
        </div>
      )}
      {list.state === "ready" && list.data.length === 0 && <p>No precons available yet</p>}
      {list.state === "ready" && list.data.length > 0 && (
        <>
          {groups.length === 0 && <p role="status">No precons match your search</p>}
          {groups.map(
            (group) =>
              group[0] && (
                <section key={group[0].setCode} className="precon-set">
                  <h3>{setLabel(group[0])}</h3>
                  <ul className="deck-grid">
                    {group.map((precon) => (
                      <PreconTile
                        key={precon.id}
                        precon={precon}
                        writeToken={writeToken}
                        reloadDirectory={reloadDirectory}
                        onOpen={() => {
                          savedScroll.current = window.scrollY;
                          window.location.hash = preconExploreHash(precon.id);
                          window.scrollTo(0, 0);
                        }}
                      />
                    ))}
                  </ul>
                </section>
              ),
          )}
        </>
      )}
    </section>
  );

  if (!preconId) return listSection();
  if (detail.state === "missing")
    return (
      <>
        {listSection(
          <p className="precon-explore-message" role="alert">
            That precon is not available
          </p>,
        )}
      </>
    );
  // A stale detail from the previously opened precon must not flash before its reload starts.
  if (detail.state === "loading" || (detail.state === "ready" && detail.data.id !== preconId))
    return <p role="status">Loading precon…</p>;
  if (detail.state === "error")
    return (
      <section className="precon-detail">
        <div className="precon-explore-message" role="alert">
          <p>The precon could not be loaded. {detail.message}</p>
          <button type="button" className="secondary-button" onClick={() => setDetailAttempt((attempt) => attempt + 1)}>
            Retry
          </button>
          <button type="button" className="secondary-button" onClick={backToExplore}>
            Back to Explore
          </button>
        </div>
      </section>
    );
  return (
    <PreconReadOnlyView
      precon={detail.data}
      facts={facts}
      onBack={backToExplore}
      writeToken={writeToken}
      reloadDirectory={reloadDirectory}
      onOpenCard={onOpenCard}
    />
  );
}
