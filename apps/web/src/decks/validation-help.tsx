import { type ReactNode, useId, useLayoutEffect, useRef, useState } from "react";
import type { CommanderDeckValidationIssue, DeckEntry } from "@mtg-tool/shared";
import type { SettingsSection } from "../navigation.js";
import { HoverTip } from "../shared/hover-tip.js";

type ValidationFixDestination = { kind: "settings" } | { kind: "card"; entryId: string };

/**
 * Where "Fix now" goes for an issue; undefined leaves the button out. Missing card facts are repaired by
 * the card-data refresh screen; an unresolved identity jumps to the first unmatched deck row.
 */
export function validationFixDestination(
  issue: CommanderDeckValidationIssue,
  entries: readonly Pick<DeckEntry, "entryId" | "identity">[],
): ValidationFixDestination | undefined {
  if (["card-facts-missing", "copy-facts-unknown", "commander-color-unknown", "card-color-unknown"].includes(issue))
    return { kind: "settings" };
  if (issue !== "identity-unknown") return undefined;
  const unmatched = entries.find((entry) => entry.identity.state === "unknown");
  return unmatched ? { kind: "card", entryId: unmatched.entryId } : undefined;
}

/** Opens Settings at a section the way the gear does, so Settings' Back returns to the current screen. */
export function openSettingsSection(section: SettingsSection): void {
  window.history.pushState({ settingsFrom: window.location.hash }, "", `#settings/${section}`);
  // pushState alone does not notify the shell, which renders settings from the hashchange it receives.
  window.dispatchEvent(new Event("hashchange"));
}

/** Opens the existing card-data screen the way the gear does, so Settings' Back returns to this deck. */
export function openCardDataSettings(): void {
  openSettingsSection("card-data");
}

/** Focusable, hoverable "Not legal yet" reason; a status has no action button of its own. */
export function ValidationStatusTip({ reasons, children }: { reasons: readonly string[]; children: ReactNode }) {
  return (
    <HoverTip
      trigger={children}
      className="deck-validation-status-help"
      triggerClassName="deck-validation-status-help-trigger"
      tag="span"
      hoverTarget="self"
    >
      {reasons.join(" · ")}
    </HoverTip>
  );
}

/**
 * The one popover mechanism in the validation line (#1368, after the bracket breakdown): opens on click/Enter/Space
 * only; Esc, an outside click or a second click closes it.
 */
export function DeckPopover({
  ariaLabel,
  trigger,
  triggerClassName,
  bracket,
  panelClassName,
  children,
}: {
  ariaLabel: string;
  trigger: ReactNode;
  triggerClassName: string;
  bracket?: number;
  panelClassName?: string;
  children: (close: () => void) => ReactNode;
}) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    if (!open || !triggerRef.current || !panel.current) return;
    const anchor = triggerRef.current.getBoundingClientRect();
    const box = panel.current.getBoundingClientRect();
    const scale = panel.current.currentCSSZoom ?? 1;
    panel.current.style.left = `${Math.max(16, Math.min(anchor.left / scale, (window.innerWidth - box.width) / scale - 16))}px`;
    panel.current.style.top = `${anchor.bottom / scale + 8}px`;
    const dismiss = () => setOpen(false);
    const outside = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || triggerRef.current?.contains(event.target)) return;
      if (!panel.current?.contains(event.target)) setOpen(false);
    };
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", dismiss, true);
    document.addEventListener("pointerdown", outside);
    return () => {
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", dismiss, true);
      document.removeEventListener("pointerdown", outside);
    };
  }, [open]);
  return (
    <span
      className="deck-bracket-help"
      onKeyDown={(event) => {
        if (event.key === "Escape" && open) {
          event.preventDefault();
          event.stopPropagation();
          setOpen(false);
          triggerRef.current?.focus();
        }
      }}
    >
      <button
        type="button"
        ref={triggerRef}
        className={triggerClassName}
        data-bracket={bracket}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {trigger}
      </button>
      {open && (
        <div
          ref={panel}
          id={id}
          role="group"
          aria-label={ariaLabel}
          className={`deck-bracket-popover${panelClassName ? ` ${panelClassName}` : ""}`}
        >
          {children(() => setOpen(false))}
        </div>
      )}
    </span>
  );
}

/** Bracket breakdown (#1183, copies EDHPlay). Rows are firm counts only (D127), so an empty list never renders. */
export function BracketPopover({
  label,
  bracket,
  rows,
  winTurn,
  onViewAnalysis,
}: {
  label: string;
  bracket?: number;
  rows: readonly [string, number][];
  winTurn?: number;
  onViewAnalysis?: () => void;
}) {
  return (
    <DeckPopover
      ariaLabel={`${label} breakdown`}
      trigger={label}
      triggerClassName="deck-validation-bracket validation-text-action"
      {...(bracket === undefined ? {} : { bracket })}
    >
      {(close) => (
        <>
          <span className="deck-bracket-popover-heading" data-bracket={bracket}>
            {label}
          </span>
          {winTurn !== undefined && <p className="deck-bracket-turn">Wins around turn {winTurn}</p>}
          <div className="deck-bracket-breakdown">
            {rows.map(([name, count]) => (
              <span key={name} data-zero={count === 0}>
                <span>{name}</span> <strong>{count}</strong>
              </span>
            ))}
          </div>
          {onViewAnalysis && (
            <button
              type="button"
              className="validation-text-action"
              onClick={() => {
                close();
                onViewAnalysis();
              }}
            >
              View full analysis
            </button>
          )}
        </>
      )}
    </DeckPopover>
  );
}
