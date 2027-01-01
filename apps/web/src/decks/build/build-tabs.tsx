import { type KeyboardEvent, useCallback, useEffect, useRef, useState } from "react";
import { DeckBarName, useDeckTitleVisible } from "../deck-compact-bar.js";
import "./build-stats-section.css";

export const CARDS_SECTION_ID = "build-cards-section";
export const STATS_SECTION_ID = "build-stats-section";

const TABS = [
  { id: "cards", label: "Cards", target: CARDS_SECTION_ID },
  { id: "stats", label: "Stats", target: STATS_SECTION_ID },
] as const;
export type BuildTab = (typeof TABS)[number]["id"];

/** Stats is the active tab once its top reaches the sticky tab row, or when the page cannot scroll further. */
export function activeSection(statsTop: number, tabsBottom: number, atBottom: boolean): BuildTab {
  return atBottom || statsTop <= tabsBottom + 8 ? "stats" : "cards";
}

/** Glides to a section (instant under reduced motion) and moves focus there. */
export function jumpToSection(id: string, focusId = id) {
  const still =
    document.documentElement.dataset.motion !== "always" &&
    window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
  document.getElementById(id)?.scrollIntoView({ block: "start", behavior: still ? "instant" : "smooth" });
  document.getElementById(focusId)?.focus({ preventScroll: true });
}

export function BuildTabs({
  deckName,
  setBarTarget,
}: {
  deckName?: string;
  setBarTarget?: (target: HTMLElement | null) => void;
}) {
  const [active, setActive] = useState<BuildTab>("cards");
  const [roving, setRoving] = useState<BuildTab>("cards");
  const titleVisible = useDeckTitleVisible(Boolean(deckName));
  const row = useRef<HTMLDivElement>(null);
  // A click's own scroll must not flip the tab back while the smooth scroll is still on its way.
  const jumping = useRef(false);
  const settle = useRef<number>(0);
  useEffect(() => setRoving(active), [active]);

  const update = useCallback(() => {
    if (jumping.current || !row.current) return;
    const stats = document.getElementById(STATS_SECTION_ID);
    if (!stats) return;
    const root = document.documentElement;
    const atBottom = root.scrollTop > 0 && window.innerHeight + root.scrollTop >= root.scrollHeight - 2;
    const scale = row.current.currentCSSZoom ?? 1;
    setActive(
      activeSection(
        stats.getBoundingClientRect().top / scale,
        row.current.getBoundingClientRect().bottom / scale,
        atBottom,
      ),
    );
  }, []);
  useEffect(() => {
    const done = () => {
      jumping.current = false;
      update();
    };
    window.addEventListener("scroll", update, { passive: true });
    window.addEventListener("resize", update);
    window.addEventListener("scrollend", done);
    update();
    return () => {
      window.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      window.removeEventListener("scrollend", done);
      window.clearTimeout(settle.current);
    };
  }, [update]);
  const choose = (tab: (typeof TABS)[number]) => {
    setActive(tab.id);
    jumping.current = true;
    // shortcut: browsers without `scrollend` wait this long before scroll position drives the tab again.
    window.clearTimeout(settle.current);
    settle.current = window.setTimeout(() => {
      jumping.current = false;
      update();
    }, 1000);
    jumpToSection(tab.target);
  };
  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const index = TABS.findIndex((tab) => tab.id === roving);
    const next =
      event.key === "ArrowRight"
        ? (index + 1) % TABS.length
        : event.key === "ArrowLeft"
          ? (index + TABS.length - 1) % TABS.length
          : event.key === "Home"
            ? 0
            : event.key === "End"
              ? TABS.length - 1
              : undefined;
    const tab = next === undefined ? undefined : TABS[next];
    if (!tab) return;
    event.preventDefault();
    setRoving(tab.id);
    event.currentTarget.querySelector<HTMLElement>(`[data-tab="${tab.id}"]`)?.focus();
  };

  return (
    <div ref={row} className="build-tabs">
      {/* biome-ignore lint/a11y/useSemanticElements: a tablist that jumps to page sections has no <tab> element. */}
      <div className="build-tabs-list" role="tablist" aria-label="Build sections" onKeyDown={onKeyDown}>
        {TABS.map((tab) => (
          <button
            key={tab.id}
            type="button"
            role="tab"
            data-tab={tab.id}
            className="build-tab"
            aria-selected={active === tab.id}
            aria-controls={tab.target}
            tabIndex={roving === tab.id ? 0 : -1}
            onClick={() => choose(tab)}
          >
            {tab.label}
          </button>
        ))}
      </div>
      {deckName && <DeckBarName deckName={deckName} visible={titleVisible} className="build-tabs-deck-name" />}
      <div
        ref={setBarTarget}
        className={`build-tabs-details${titleVisible ? "" : " is-visible"}`}
        aria-hidden={titleVisible}
        inert={titleVisible}
      />
    </div>
  );
}
