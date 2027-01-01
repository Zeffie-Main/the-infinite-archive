import { useEffect, useLayoutEffect, useRef, useState } from "react";

/** The large deck title on the page; while it is visible, the compact bar leaves the name to it. */
const DECK_TITLE_SELECTOR = ".deck-page-title";

/** True while the large deck title is visible under the top bar; shared by the saved deck's compact line and Build mode's tab row. */
export function useDeckTitleVisible(enabled = true) {
  const [titleVisible, setTitleVisible] = useState(true);
  useEffect(() => {
    if (!enabled) return;
    let observer: IntersectionObserver | undefined;
    const observe = () => {
      const title = document.querySelector(DECK_TITLE_SELECTOR);
      if (!title) return;
      observer?.disconnect();
      const topbar =
        Number.parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--topbar-height")) || 0;
      observer = new IntersectionObserver(([entry]) => setTitleVisible(entry?.isIntersecting ?? true), {
        rootMargin: `-${topbar}px 0px 0px 0px`,
      });
      observer.observe(title);
    };
    observe();
    window.addEventListener("resize", observe);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", observe);
    };
  }, [enabled]);
  return titleVisible;
}

/** The deck name shown in Build mode's tab row and the saved deck's compact line. */
export function DeckBarName({
  deckName,
  visible,
  className,
}: {
  deckName?: string;
  visible: boolean;
  className: string;
}) {
  if (!deckName) return null;
  return (
    <span className={`${className}${visible ? "" : " is-visible"}`} aria-hidden={visible} title={deckName}>
      {deckName}
    </span>
  );
}

/** The saved deck's name and stats line above the sticky add-card bar, shown once the page title scrolls away. */
export function DeckBarSummary({
  deckName,
  onDetails,
}: {
  deckName: string;
  onDetails: (target: HTMLElement | null) => void;
}) {
  const titleVisible = useDeckTitleVisible();
  const details = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    onDetails(titleVisible ? null : details.current);
    return () => onDetails(null);
  }, [onDetails, titleVisible]);
  return (
    <div
      className={`deck-bar-summary${titleVisible ? "" : " is-visible"}`}
      aria-hidden={titleVisible}
      inert={titleVisible}
    >
      <DeckBarName deckName={deckName} visible={titleVisible} className="deck-bar-summary-name" />
      <div ref={details} className="deck-bar-summary-details" />
    </div>
  );
}

/** Publishes the pinned add-card bar's height and gaps, so the list toolbar and preview stick right below it. */
export function publishDeckBar(element: HTMLElement): () => void {
  const root = document.documentElement;
  // The bar's opaque inset equals the real gap under the header line, so it never paints over the line.
  const screen = element.closest(".decks-screen");
  const sync = () => {
    // A tab that stays mounted while hidden must not set the visible tab's heights.
    if (!element.offsetHeight) return;
    // The header can re-render, so look it up each time; the bar's content row sits at its box top plus its inset padding.
    const summary = screen?.querySelector(".deck-validation-summary");
    const gap = summary
      ? (element.getBoundingClientRect().top - summary.getBoundingClientRect().bottom) / (element.currentCSSZoom ?? 1) +
        parseFloat(getComputedStyle(element).paddingTop)
      : 16;
    // Rounded down, so a fractional gap never lets the bar cover the line's last pixel.
    element.style.setProperty("--deck-bar-inset", `${Math.min(24, Math.max(0, Math.floor(gap)))}px`);
    root.style.setProperty("--deck-bar-height", `${element.offsetHeight}px`);
    root.style.setProperty("--deck-bar-tail", getComputedStyle(element).paddingBottom);
  };
  sync();
  const observer = new ResizeObserver(sync);
  // An open top panel removes the bar's top padding without changing its content box.
  observer.observe(element, { box: "border-box" });
  // The header and the physical slot sit between the screen top and the bar; their content changes move the gap without resizing the bar.
  const mutations = new MutationObserver(sync);
  if (screen) mutations.observe(screen, { childList: true });
  const slot = screen?.querySelector(".deck-physical-slot");
  if (slot) mutations.observe(slot, { attributes: true, childList: true, subtree: true });
  const summaryNow = screen?.querySelector(".deck-validation-summary");
  if (summaryNow) mutations.observe(summaryNow, { childList: true, subtree: true, characterData: true });
  return () => {
    mutations.disconnect();
    observer.disconnect();
    root.style.removeProperty("--deck-bar-height");
    root.style.removeProperty("--deck-bar-tail");
  };
}
