// biome-ignore-all lint/a11y/noNoninteractiveTabindex: the scrollable stats panel must be keyboard reachable
import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  computeDeckStats,
  curveCap,
  deckStatColors,
  deckStatTypes,
  type DeckStats,
  type StatFocus,
} from "./deck-stats.js";
import { type FloatingPanelPlacement, placeViewportPanel } from "../shared/floating-panel-placement.js";
import { Icon } from "../shared/icons.js";
import type { DeckEntry, DeckEntryCatalogFactsResponse } from "@mtg-tool/shared";
import "./deck-stats.css";

export const colorNames = { W: "White", U: "Blue", B: "Black", R: "Red", G: "Green", C: "Colorless" } as const;
const hideDelayMs = 150;

/** Build mode turns the bars and legend rows into toggle buttons; the plain popover passes none. */
export type StatFocusControl = { focus: StatFocus | undefined; onFocus: (focus: StatFocus | undefined) => void };
const isFocused = (control: StatFocusControl | undefined, kind: StatFocus["kind"], value: string | number) =>
  control?.focus?.kind === kind && control.focus.value === value;

type StatsSlice = {
  key: string;
  name: string;
  count: number;
  title: string;
  /** Swatch and slice colour class; colours use the mana palette, types their own. */
  className: string;
};

function Donut({
  slices,
  kind,
  control,
}: {
  slices: StatsSlice[];
  kind: "color" | "type";
  control?: StatFocusControl;
}) {
  const drawn = slices.filter((slice) => slice.count > 0);
  const total = drawn.reduce((sum, slice) => sum + slice.count, 0);
  let offset = 0;
  return (
    <>
      <svg className="deck-stats-donut" viewBox="0 0 40 40" aria-hidden="true" focusable="false">
        <circle className="deck-stats-donut-track" cx="20" cy="20" r="15.9155" />
        {drawn.map((slice) => {
          const share = total === 0 ? 0 : (slice.count / total) * 100;
          const circle = (
            <circle
              key={slice.key}
              className={`deck-stats-slice ${slice.className}`}
              cx="20"
              cy="20"
              r="15.9155"
              pathLength={100}
              strokeDasharray={`${share} ${100 - share}`}
              strokeDashoffset={-offset}
              transform="rotate(-90 20 20)"
            />
          );
          offset += share;
          return circle;
        })}
      </svg>
      <ul className="deck-stats-legend" aria-hidden={control ? undefined : true}>
        {slices.map((slice) => {
          const label = (
            <>
              <span className={`deck-stats-swatch ${slice.className}`} aria-hidden="true" />
              <span className="deck-stats-legend-name">{slice.name}</span>
              <span className="deck-stats-value">{slice.count}</span>
            </>
          );
          return (
            <li key={slice.key} title={slice.title}>
              {control ? (
                <button
                  type="button"
                  className="deck-stats-focus-button"
                  aria-label={`${slice.name}: ${slice.count}`}
                  aria-pressed={isFocused(control, kind, slice.key)}
                  disabled={slice.count === 0}
                  onClick={() =>
                    control.onFocus(
                      isFocused(control, kind, slice.key) ? undefined : ({ kind, value: slice.key } as StatFocus),
                    )
                  }
                >
                  {label}
                </button>
              ) : (
                label
              )}
            </li>
          );
        })}
      </ul>
      {/* The drawn donut is decorative; this list is its text equivalent. */}
      {!control && (
        <ul className="deck-visually-hidden">
          {slices.map((slice) => (
            <li key={slice.key}>{`${slice.name}: ${slice.count}`}</li>
          ))}
        </ul>
      )}
    </>
  );
}

export function DeckStatsCurve({
  stats,
  hideEmpty = false,
  control,
}: {
  stats: DeckStats;
  hideEmpty?: boolean;
  control?: StatFocusControl;
}) {
  const max = Math.max(...stats.curve);
  return (
    <div>
      <h2>Mana curve</h2>
      <ol className="deck-stats-curve">
        {stats.curve.map((count, value) => {
          if (hideEmpty && count === 0) return null;
          const bar = (
            <>
              <span className="deck-stats-curve-count">{count}</span>
              <span className="deck-stats-curve-bar" aria-hidden="true">
                <span style={{ height: `${max ? (count / max) * 100 : 0}%` }} />
              </span>
              <span className="deck-stats-curve-label">{value === curveCap ? `${curveCap}+` : value}</span>
            </>
          );
          return (
            <li
              key={value}
              title={`${count} nonland ${count === 1 ? "card" : "cards"} at mana value ${value === curveCap ? `${curveCap} or more` : value}`}
            >
              {control ? (
                <button
                  type="button"
                  className="deck-stats-focus-button deck-stats-curve-button"
                  aria-label={`Mana value ${value === curveCap ? `${curveCap} or more` : value}: ${count} ${count === 1 ? "card" : "cards"}`}
                  aria-pressed={isFocused(control, "curve", value)}
                  disabled={count === 0}
                  onClick={() =>
                    control.onFocus(isFocused(control, "curve", value) ? undefined : { kind: "curve", value })
                  }
                >
                  {bar}
                </button>
              ) : (
                bar
              )}
            </li>
          );
        })}
      </ol>
      {stats.averageManaValue !== null && stats.unknown === 0 && (
        <p className="deck-stats-average">Average mana cost (nonland cards) {stats.averageManaValue.toFixed(2)}</p>
      )}
    </div>
  );
}

export function DeckStatsColors({ stats, control }: { stats: DeckStats; control?: StatFocusControl }) {
  const colors: StatsSlice[] = [
    ...deckStatColors.map((color) => ({
      key: color,
      name: colorNames[color],
      count: stats.colors[color],
      title: `${stats.colors[color]} ${colorNames[color].toLowerCase()} cards`,
      className: `deck-stats-color--${color}`,
    })),
    {
      key: "C",
      name: colorNames.C,
      count: stats.colors.C,
      title: `${stats.colors.C} colorless cards`,
      className: "deck-stats-color--C",
    },
  ];
  return <StatsChart title="Colors" kind="color" slices={colors} control={control} />;
}

export function DeckStatsTypes({ stats, control }: { stats: DeckStats; control?: StatFocusControl }) {
  const types: StatsSlice[] = deckStatTypes.map((type, index) => ({
    key: type,
    name: type,
    count: stats.types[type],
    title: `${stats.types[type]} ${type} cards`,
    className: `deck-stats-type--${index}`,
  }));
  return <StatsChart title="Types" kind="type" slices={types} control={control} />;
}

function StatsChart({
  title,
  kind,
  slices,
  control,
}: {
  title: string;
  kind: "color" | "type";
  slices: StatsSlice[];
  control?: StatFocusControl;
}) {
  return (
    <div className="deck-stats-chart">
      <h2>{title}</h2>
      <Donut slices={slices.filter((slice) => slice.count > 0)} kind={kind} control={control} />
    </div>
  );
}

export type StatsBar = {
  key: string;
  name: string;
  value: number;
  /** Suffix shown after the value, such as "%". */
  unit?: string;
  /** Firm detail after the value, such as "sources · 2 of 2 on time". */
  note?: string;
  /** A palette class from deck-stats.css; the bar draws in the row's colour. */
  className?: string;
};

/**
 * One horizontal bar per row, each scaled to the largest row in this chart.
 * The bars are decorative; the label carries every name and value as text.
 */
export function StatsBars({ label, rows }: { label: string; rows: readonly StatsBar[] }) {
  if (rows.length === 0) return null;
  const cap = Math.max(...rows.map((row) => row.value));
  const spoken = rows.map((row) => `${row.name} ${row.value}${row.unit ?? ""}${row.note ? ` ${row.note}` : ""}`);
  return (
    <div className="deck-stats-bars" role="img" aria-label={`${label}: ${spoken.join("; ")}`}>
      <ul className="deck-stats-bar-list" aria-hidden="true">
        {rows.map((row) => (
          <li key={row.key} className={row.className ? `deck-stats-bar ${row.className}` : "deck-stats-bar"}>
            <span className="deck-stats-bar-name">{row.name}</span>{" "}
            <span className="deck-stats-bar-value">
              {row.value}
              {row.unit}
              {row.note ? ` ${row.note}` : ""}
            </span>
            <span className="deck-stats-bar-track">
              <span className="deck-stats-bar-fill" style={{ width: `${cap ? (row.value / cap) * 100 : 0}%` }} />
            </span>
          </li>
        ))}
      </ul>
    </div>
  );
}

type FactsStatus = "current" | "updating" | "stale";

function Stats({
  stats,
  stable = false,
  factsStatus = "current",
}: {
  stats: DeckStats;
  stable?: boolean;
  factsStatus?: FactsStatus;
}) {
  return (
    <>
      <DeckStatsCurve stats={stats} />
      <DeckStatsColors stats={stats} />
      <DeckStatsTypes stats={stats} />
      {(stable || factsStatus !== "current") && (
        <div className={`deck-stats-notes${stable ? " deck-stats-notes--reserved" : ""}`} role="status">
          <p>
            {factsStatus === "updating"
              ? "Updating catalog facts…"
              : factsStatus === "stale"
                ? "Could not load card facts."
                : ""}
          </p>
        </div>
      )}
    </>
  );
}

type StatsFacts = ReadonlyMap<string, DeckEntryCatalogFactsResponse["facts"][number]>;

const pinnedStatsId = "deck-stats-pinned";

/** Pin state for one deck; opening another deck, or coming back to one, starts unpinned. */
export function useStatsPin(deckId: string) {
  const [pinned, setPinned] = useState(false);
  useEffect(() => setPinned(false), [deckId]);
  return [pinned, setPinned] as const;
}

/** The click-pinned stats, shown inline above the card search instead of as a popover. */
export function DeckStatsPinned({
  entries,
  facts,
  factsStatus = "current",
}: {
  entries: readonly DeckEntry[];
  facts: StatsFacts;
  factsStatus?: FactsStatus;
}) {
  const stats = useMemo(() => computeDeckStats(entries, facts), [entries, facts]);
  if (stats.total === 0) return null;
  return (
    <section
      id={pinnedStatsId}
      className="deck-stats-pinned"
      aria-label="Deck stats"
      aria-busy={factsStatus === "updating"}
    >
      <div className="deck-stats">
        <Stats stats={stats} stable factsStatus={factsStatus} />
      </div>
    </section>
  );
}

export function DeckStatsPopover({
  entries,
  facts,
  pinned,
  onPinnedChange,
  factsStatus = "current",
  hidden = false,
}: {
  entries: readonly DeckEntry[];
  facts: StatsFacts;
  factsStatus?: FactsStatus;
  pinned: boolean;
  onPinnedChange: (pinned: boolean) => void;
  /** The trigger faded out behind another bar state; close any preview without moving focus. */
  hidden?: boolean;
}) {
  const stats = useMemo(() => computeDeckStats(entries, facts), [entries, facts]);
  const id = useId();
  const anchor = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | null>(null);
  const openedByHover = useRef(false);
  const suppressFocusOpen = useRef(false);
  const [open, setOpen] = useState(false);
  const [position, setPosition] = useState<FloatingPanelPlacement | null>(null);
  const visible = stats.total > 0;
  const expanded = open && position !== null && (position.maxHeight ?? 0) > 0;

  const clearHide = () => {
    if (hideTimer.current === null) return;
    window.clearTimeout(hideTimer.current);
    hideTimer.current = null;
  };
  const focusTrigger = () => {
    // The focus event would otherwise reopen the preview we just closed.
    suppressFocusOpen.current = true;
    trigger.current?.focus();
    suppressFocusOpen.current = false;
  };
  const close = (restoreFocus = false) => {
    const panelHadFocus = panel.current?.contains(document.activeElement) ?? false;
    clearHide();
    openedByHover.current = false;
    setOpen(false);
    setPosition(null);
    if (restoreFocus || panelHadFocus) focusTrigger();
  };
  const scheduleHide = () => {
    clearHide();
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      // A focus preview stays for keyboard users; a hover preview closes when
      // the pointer leaves even if the trigger happens to keep focus.
      if (!openedByHover.current && anchor.current?.contains(document.activeElement)) return;
      const panelHadFocus = panel.current?.contains(document.activeElement) ?? false;
      setOpen(false);
      setPosition(null);
      if (panelHadFocus) focusTrigger();
    }, hideDelayMs);
  };

  useEffect(
    () => () => {
      if (hideTimer.current !== null) window.clearTimeout(hideTimer.current);
    },
    [],
  );

  useEffect(() => {
    if (visible) return;
    close();
    onPinnedChange(false);
  }, [visible]);

  useEffect(() => {
    if (!hidden) return;
    clearHide();
    openedByHover.current = false;
    setOpen(false);
    setPosition(null);
  }, [hidden]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!anchor.current?.contains(event.target as Node)) close();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, [open]);

  useEffect(() => {
    if (!pinned) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      // Leave Escape to whatever dialog, menu or field the user is in.
      const active = document.activeElement;
      const ownsFocus =
        !active ||
        active === document.body ||
        anchor.current?.contains(active) ||
        document.getElementById(pinnedStatsId)?.contains(active);
      if (ownsFocus) onPinnedChange(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [pinned, onPinnedChange]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented) return;
      const ownsFocus = Boolean(anchor.current?.contains(document.activeElement));
      // Dismiss a hover preview without stealing focus from the widget the
      // user is in; only the popover's own focus context restores the trigger.
      if (ownsFocus) event.preventDefault();
      close(ownsFocus);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  useLayoutEffect(() => {
    if (!open) return;
    const reposition = () => {
      if (!trigger.current || !panel.current) return;
      const rect = trigger.current.getBoundingClientRect();
      const heading = trigger.current.closest(".decks-heading")?.getBoundingClientRect();
      // Anchor vertically to the whole heading so the panel never covers the
      // title or the action row; keep the trigger's right edge for alignment.
      const top = heading ? Math.min(rect.top, heading.top) : rect.top;
      const bottom = heading ? Math.max(rect.bottom, heading.bottom) : rect.bottom;
      const scale = panel.current.currentCSSZoom ?? 1;
      setPosition(
        placeViewportPanel(
          panel.current,
          { top, right: rect.right, bottom },
          { width: panel.current.offsetWidth * scale, height: panel.current.scrollHeight * scale },
          heading ? "above" : "below-bounded",
        ),
      );
    };
    reposition();
    const resizeObserver = new ResizeObserver(reposition);
    if (panel.current) resizeObserver.observe(panel.current);
    resizeObserver.observe(document.documentElement);
    const onScroll = (event: Event) => {
      if (event.target instanceof Node && anchor.current?.contains(event.target)) return;
      const rect = trigger.current?.getBoundingClientRect();
      if (
        !rect ||
        rect.bottom <= 0 ||
        rect.top >= window.innerHeight ||
        rect.right <= 0 ||
        rect.left >= window.innerWidth
      ) {
        close();
        return;
      }
      reposition();
    };
    window.addEventListener("resize", reposition);
    window.addEventListener("scroll", onScroll, true);
    const visualViewport = window.visualViewport;
    visualViewport?.addEventListener("resize", reposition);
    visualViewport?.addEventListener("scroll", onScroll);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", reposition);
      window.removeEventListener("scroll", onScroll, true);
      visualViewport?.removeEventListener("resize", reposition);
      visualViewport?.removeEventListener("scroll", onScroll);
    };
  }, [open]);

  if (!visible) return null;
  return (
    <div
      ref={anchor}
      className="deck-stats-anchor"
      onMouseEnter={() => {
        if (pinned) return;
        clearHide();
        if (!open) openedByHover.current = true;
        setOpen(true);
      }}
      onMouseLeave={scheduleHide}
      onFocus={() => {
        if (pinned || suppressFocusOpen.current) return;
        openedByHover.current = false;
        clearHide();
        setOpen(true);
      }}
      onBlur={(event) => {
        const related = event.relatedTarget as Node | null;
        if (related && anchor.current?.contains(related)) return;
        scheduleHide();
      }}
    >
      <button
        ref={trigger}
        type="button"
        className="deck-stats-trigger"
        aria-label="Deck stats"
        aria-busy={factsStatus === "updating"}
        aria-expanded={pinned || expanded}
        aria-controls={pinned ? pinnedStatsId : expanded ? id : undefined}
        onClick={() => {
          close();
          onPinnedChange(!pinned);
        }}
      >
        <Icon name="stats" className="ui-icon--button" />
      </button>
      {open && (
        <>
          <section
            tabIndex={expanded ? 0 : undefined}
            ref={panel}
            id={id}
            className="deck-stats-popover"
            aria-label="Deck stats"
            aria-hidden={!expanded}
            style={{
              left: position?.left ?? 0,
              top: position?.top ?? 0,
              maxHeight: position?.maxHeight,
              visibility: position ? "visible" : "hidden",
            }}
          >
            <div className="deck-stats">
              <Stats stats={stats} factsStatus={factsStatus} />
            </div>
          </section>
        </>
      )}
    </div>
  );
}
