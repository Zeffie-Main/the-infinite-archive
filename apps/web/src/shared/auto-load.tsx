import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";

function columnCount(node: HTMLElement): number {
  const tracks = getComputedStyle(node).gridTemplateColumns.trim();
  return !tracks || tracks === "none" ? 1 : tracks.split(/\s+/).length;
}

export function useWholeRows(grid: RefObject<HTMLElement | null>, count: number, hasMore: boolean): number {
  const [columns, setColumns] = useState(1);
  useLayoutEffect(() => {
    const node = grid.current;
    if (!node) return;
    const measure = () => {
      // A fully loaded list shows every card at any width, so a new column count needs no render.
      const next = hasMore ? columnCount(node) : 1;
      setColumns((current) => (current === next ? current : next));
    };
    measure();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    resize?.observe(node);
    window.addEventListener("resize", measure);
    return () => {
      resize?.disconnect();
      window.removeEventListener("resize", measure);
    };
  });
  if (!hasMore) return count;
  const whole = Math.floor(count / columns) * columns;
  return whole > 0 ? whole : count;
}

export function LoadMore({
  hasMore,
  loading,
  failed,
  onLoad,
  shown,
  total,
}: {
  hasMore: boolean;
  loading: boolean;
  failed: boolean;
  onLoad: () => void;
  shown: number;
  total: number;
}) {
  const sentinel = useRef<HTMLDivElement>(null);
  const onLoadRef = useRef(onLoad);
  onLoadRef.current = onLoad;
  useEffect(() => {
    if (!hasMore || loading || failed) return;
    const node = sentinel.current;
    if (!node || typeof IntersectionObserver === "undefined") return;
    let observer: IntersectionObserver | undefined;
    let active = true;
    const observe = () => {
      if (!active) return;
      observer?.disconnect();
      observer = new IntersectionObserver(
        (entries, source) => {
          if (!active || source !== observer) return;
          if (document.visibilityState === "hidden") return;
          if (entries.some((entry) => entry.isIntersecting)) onLoadRef.current();
        },
        { root: null, rootMargin: `0px 0px ${window.innerHeight * 2}px 0px` },
      );
      observer.observe(node);
    };
    observe();
    window.addEventListener("resize", observe);
    return () => {
      active = false;
      window.removeEventListener("resize", observe);
      observer?.disconnect();
    };
  }, [hasMore, loading, failed, shown]);
  if (!hasMore) return null;
  return (
    <>
      <div ref={sentinel} className="auto-load-sentinel" aria-hidden="true" />
      <button className="show-more" type="button" disabled={loading} onClick={onLoad}>
        {failed ? "Try again" : loading ? "Loading…" : "Load more results"}
        <span>
          {shown.toLocaleString()} of {total.toLocaleString()} shown
        </span>
      </button>
    </>
  );
}
