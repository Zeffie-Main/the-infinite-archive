import type { DeckPrintingOption } from "@mtg-tool/shared";
import { Fragment, type ReactNode, type RefObject, useEffect, useRef, useState } from "react";
import { printingBatchSize } from "../decks/deck-printing-options.js";
import { faceImageSize, localImageSource } from "../image-source.js";
import type { PrintingGroup } from "../printing-groups.js";
import { finishLabel } from "./formatting.js";

export function filterPrintings(options: DeckPrintingOption[], query: string): DeckPrintingOption[] {
  const filter = query.trim().toLocaleLowerCase("en-US");
  return options.filter((option) =>
    `${option.flavorName ?? ""} ${option.setCode} ${option.collectorNumber} ${option.language} ${option.finish} ${finishLabel(option.finish)}`
      .toLocaleLowerCase("en-US")
      .includes(filter),
  );
}

export type PrintingPicture = { image: NonNullable<DeckPrintingOption["images"]>[number]; img: ReactNode };

/** The scrolling printing tiles of the deck printing menu and the card view: a page at a time, the current one always listed. */
export function PrintingGrid({
  className,
  groups,
  query,
  currentPrintingId,
  revealCurrent = false,
  scrollRoot,
  paged = true,
  smallPictures = false,
  onNeedMore,
  empty,
  renderTile,
  children,
}: {
  className: string;
  groups: PrintingGroup<DeckPrintingOption>[];
  /** A new query starts again at the first page and the top. */
  query: string;
  currentPrintingId?: string;
  /** Opens scrolled to the current printing's row; a later change of printing leaves the scroll alone. */
  revealCurrent?: boolean;
  /** The surrounding element that scrolls when the tiles have no scroll of their own. */
  scrollRoot?: RefObject<HTMLElement | null>;
  paged?: boolean;
  /** For thumbnails in rows; a grid of cards needs the normal scan. */
  smallPictures?: boolean;
  /** Present while a wider read is still to come; called once every loaded tile is shown. */
  onNeedMore?: () => void;
  empty?: ReactNode;
  /** `picture` is null when the printing has no picture or, with `failed`, when it could not be loaded. */
  renderTile: (group: PrintingGroup<DeckPrintingOption>, picture: PrintingPicture | null, failed: boolean) => ReactNode;
  children?: ReactNode;
}) {
  const currentIndex = groups.findIndex((group) => group.printingId === currentPrintingId);
  const [limit, setLimit] = useState(Math.max(printingBatchSize, revealCurrent ? currentIndex + 1 : 0));
  const [unavailableImages, setUnavailableImages] = useState<Record<string, boolean>>({});
  const listRef = useRef<HTMLDivElement>(null);
  const sentinelRef = useRef<HTMLDivElement>(null);
  const needMore = useRef(onNeedMore);
  needMore.current = onNeedMore;
  const hasMoreLoaded = paged && limit < groups.length;
  const hasMore = hasMoreLoaded || Boolean(onNeedMore);
  const shown = paged ? groups.slice(0, limit) : [...groups];
  const currentGroup = groups[currentIndex];
  if (currentGroup && !shown.includes(currentGroup)) shown.push(currentGroup);

  /** In a narrow window the dialog around the scroll root scrolls instead. */
  const outerScroller = () => {
    const root = scrollRoot?.current;
    return root && getComputedStyle(root).overflowY !== "auto" ? root.closest("dialog") : root;
  };

  const lastQuery = useRef(query);
  useEffect(() => {
    const list = listRef.current;
    if (lastQuery.current === query) {
      const tiles = list?.querySelectorAll<HTMLElement>("button[aria-pressed]");
      const current = revealCurrent && tiles?.[currentIndex];
      // Not scrollIntoView, which would also move the dialog and the page.
      if (list && current) list.scrollTop = current.offsetTop - tiles[0]!.offsetTop;
      return;
    }
    lastQuery.current = query;
    setLimit(printingBatchSize);
    const scroller = outerScroller();
    if (scroller && list) {
      // Back to the first tiles when they are scrolled under the heading that stays in place.
      const covered = list.previousElementSibling!.getBoundingClientRect().bottom - list.getBoundingClientRect().top;
      if (covered > 0) scroller.scrollTop -= covered;
    } else if (list) list.scrollTop = 0;
  }, [query]);

  useEffect(() => {
    const root = outerScroller() ?? listRef.current;
    const sentinel = sentinelRef.current;
    if (!hasMore || !root || !sentinel) return;
    let observer: IntersectionObserver | undefined;
    let active = true;
    const observe = () => {
      if (!active) return;
      observer?.disconnect();
      observer = new IntersectionObserver(
        (entries, source) => {
          if (active && source === observer && entries.some((entry) => entry.isIntersecting)) {
            if (hasMoreLoaded) setLimit((current) => Math.max(current, limit + printingBatchSize));
            else needMore.current?.();
          }
        },
        { root, rootMargin: `0px 0px ${root.clientHeight}px 0px` },
      );
      observer.observe(sentinel);
    };
    observe();
    const resize = new ResizeObserver(observe);
    resize.observe(root);
    return () => {
      active = false;
      resize.disconnect();
      observer?.disconnect();
    };
  }, [hasMore, limit, query, hasMoreLoaded]);

  return (
    <div className={className} ref={listRef}>
      {empty}
      {shown.map((group) => {
        const first = group.variants[0]!;
        const image = unavailableImages[first.printingId]
          ? undefined
          : first.images?.find((item) => item.normalUri.state === "known" || item.smallUri?.state === "known");
        return (
          <Fragment key={first.printingId}>
            {renderTile(
              group,
              image
                ? {
                    image,
                    img: (
                      <img
                        src={localImageSource(
                          first.printingId,
                          image.faceIndex,
                          smallPictures || image.normalUri.state !== "known" ? faceImageSize(image) : "normal",
                        )}
                        alt={`${first.canonicalName} ${first.setCode.toUpperCase()} ${first.collectorNumber} printing`}
                        loading="lazy"
                        onError={() => setUnavailableImages((current) => ({ ...current, [first.printingId]: true }))}
                      />
                    ),
                  }
                : null,
              unavailableImages[first.printingId] === true,
            )}
          </Fragment>
        );
      })}
      {children}
      {hasMore && <div ref={sentinelRef} className="deck-printing-sheet-sentinel" aria-hidden="true" />}
    </div>
  );
}
