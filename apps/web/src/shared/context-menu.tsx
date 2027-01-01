import { type RefObject, useEffect, useLayoutEffect, useRef, useState } from "react";
import { placeContextMenu, placeViewportPanel } from "./floating-panel-placement.js";
import "./context-menu.css";

/** Interactive and outside-the-tab targets keep their native menu. */
const nativeMenuTargets =
  "header, footer, dialog, [role='dialog'], [role='menu'], a, button, input, select, textarea, label";

/**
 * Opens the tab's empty-space menu from anywhere in the active application
 * work area (the app's <main>), between the title banner and the footer.
 * Screens keep their own tile handlers; those call preventDefault, so the
 * bubble to here is skipped. Passing null disables the menu.
 */
export function useWorkableAreaContextMenu(
  onOpen: ((x: number, y: number) => void) | null,
  root: RefObject<HTMLElement | null>,
) {
  useEffect(() => {
    if (!onOpen) return;
    const onContextMenu = (event: MouseEvent) => {
      if (event.defaultPrevented || !(event.target instanceof Element)) return;
      const screen = root.current;
      // A retained screen in a hidden tab must not answer for the visible one.
      if (!screen || screen.closest("[hidden]")) return;
      // Contain the answer to this screen's work area, never the shell chrome,
      // another retained screen or an overlay outside <main>.
      if (!screen.closest("main")?.contains(event.target)) return;
      if (
        [...document.querySelectorAll("dialog[open], [role='dialog'][aria-modal='true']")].some(
          (modal) => !modal.closest("[hidden], [inert]"),
        )
      )
        return;
      if (event.target.closest(nativeMenuTargets)) return;
      event.preventDefault();
      onOpen(event.clientX, event.clientY);
    };
    document.addEventListener("contextmenu", onContextMenu);
    return () => document.removeEventListener("contextmenu", onContextMenu);
  }, [onOpen, root]);
}

export type ContextMenuAction = {
  label: string;
  onSelect: () => void;
  /** Red text, always the last item when the flow has a destructive action. */
  danger?: boolean;
  disabled?: boolean;
  title?: string;
  /** Keyboard shortcut shown at the right of the row; the accessible name stays the label. */
  hint?: string;
};

/**
 * The in-deck row menu's look and keyboard model, opened at any point on the
 * page. The caller owns the return target and restores focus when asked.
 */
export function ContextMenu({
  label,
  x,
  y,
  anchor,
  focusLast = false,
  id,
  opener,
  actions,
  onClose,
}: {
  label: string;
  x: number;
  y: number;
  /** Open under this trigger's right edge instead of at a point, flipping above near the bottom. */
  anchor?: Pick<DOMRect, "top" | "right" | "bottom">;
  /** ArrowUp on the trigger lands on the last item. */
  focusLast?: boolean;
  id?: string;
  /** The trigger owns its own toggle; an outside-press dismissal must not close before its click. */
  opener?: HTMLElement | null;
  actions: ContextMenuAction[];
  onClose: (restoreFocus?: boolean) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  const [position, setPosition] = useState({ left: x, top: y });

  // Measure once so the menu stays inside the viewport on phone heights.
  useLayoutEffect(() => {
    const element = menu.current;
    if (!element) return;
    setPosition(
      anchor ? placeViewportPanel(element, anchor, element.getBoundingClientRect()) : placeContextMenu(element, x, y),
    );
  }, [anchor, x, y]);

  useEffect(() => {
    const items = menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]');
    (focusLast ? items?.[items.length - 1] : items?.[0])?.focus({ preventScroll: true });
    const onPointerDown = (event: PointerEvent) => {
      if (menu.current?.contains(event.target as Node)) return;
      if (opener?.contains(event.target as Node)) return;
      close.current(false);
    };
    const dismiss = () => close.current(false);
    const openedAt = { x: window.scrollX, y: window.scrollY };
    const onScroll = (event: Event) => {
      // Scrolling the trigger into view can deliver a scroll event after the menu opens.
      const documentScroll = event.target === document || event.target === document.documentElement;
      if (documentScroll && window.scrollX === openedAt.x && window.scrollY === openedAt.y) return;
      dismiss();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("resize", dismiss);
    window.addEventListener("scroll", onScroll, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("resize", dismiss);
      window.removeEventListener("scroll", onScroll, true);
    };
  }, [focusLast, opener]);

  const items = () => [...(menu.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? [])];
  const moveFocus = (offset: number) => {
    const buttons = items();
    if (!buttons.length) return;
    const current = buttons.indexOf(document.activeElement as HTMLButtonElement);
    buttons[(current + offset + buttons.length) % buttons.length]?.focus({ preventScroll: true });
  };
  const activate = (action: ContextMenuAction) => {
    if (action.disabled) return;
    // Focus the return target before an action opens a dialog, so the dialog
    // captures the tile as its opener and restores focus there when it closes.
    close.current(true);
    action.onSelect();
  };

  return (
    <div
      ref={menu}
      id={id}
      className="deck-context-menu"
      role="menu"
      aria-label={label}
      style={{ left: position.left, top: position.top }}
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onClose(true);
      }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          onClose(true);
        } else if (event.key === "ArrowDown") {
          event.preventDefault();
          moveFocus(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          moveFocus(-1);
        } else if (event.key === "Home") {
          event.preventDefault();
          items()[0]?.focus({ preventScroll: true });
        } else if (event.key === "End") {
          event.preventDefault();
          items().at(-1)?.focus({ preventScroll: true });
        } else if (event.key === "Enter" || event.key === " ") {
          // Activate explicitly so keyboard activation follows the same disabled
          // check as a pointer click.
          const index = items().indexOf(document.activeElement as HTMLButtonElement);
          if (index >= 0) {
            event.preventDefault();
            activate(actions[index]!);
          }
        } else if (event.key === "Tab") {
          // Return to the opener first; the browser then tabs from there.
          close.current(true);
        }
      }}
    >
      {actions.map((action) => (
        <button
          key={action.label}
          type="button"
          role="menuitem"
          tabIndex={-1}
          className={action.danger ? "deck-context-menu__danger" : undefined}
          aria-disabled={action.disabled ? "true" : undefined}
          aria-keyshortcuts={action.hint}
          title={action.title}
          onClick={() => activate(action)}
        >
          {action.label}
          {action.hint && (
            <span className="context-menu-hint" aria-hidden="true">
              {action.hint}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
