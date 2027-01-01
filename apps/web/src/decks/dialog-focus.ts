import { type RefObject, useEffect, useRef } from "react";
import { lockPageScroll } from "../shared/modal-focus.js";

function focusableElements(container: HTMLElement | null): HTMLElement[] {
  if (!container) return [];
  return Array.from(
    container.querySelectorAll<HTMLElement>(
      "button:not(:disabled), input:not(:disabled):not([type='radio']), input[type='radio']:not(:disabled):checked, select:not(:disabled), textarea:not(:disabled), a[href], [tabindex]:not([tabindex='-1'])",
    ),
  ).filter((element) => element.getClientRects().length > 0);
}

/**
 * While `open`, focuses the dialog's initial control, keeps Tab inside it and
 * closes it on Escape; on close, focus returns to the opener (or `returnFocus`).
 */
export function useDialogFocusTrap(
  dialogRef: RefObject<HTMLElement | null>,
  open: boolean,
  onEscape: () => void,
  options: {
    initialFocus?: () => HTMLElement | null;
    returnFocus?: () => HTMLElement | null;
    lockBodyScroll?: boolean;
    /** True while a child dialog owns Escape and Tab. */
    suspended?: RefObject<boolean>;
  } = {},
) {
  // Latest callbacks without re-running the effect, which would steal focus mid-dialog.
  const latest = useRef({ onEscape, options });
  latest.current = { onEscape, options };
  const lockBodyScroll = options.lockBodyScroll ?? false;
  useEffect(() => {
    const dialog = open ? dialogRef.current : null;
    if (!dialog) return;
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore = lockBodyScroll ? lockPageScroll() : null;
    const initial =
      latest.current.options.initialFocus?.() ?? dialog.querySelector<HTMLElement>("[data-dialog-initial-focus]");
    const frame = window.requestAnimationFrame(() => (initial ?? focusableElements(dialog)[0])?.focus());
    const onKeyDown = (event: KeyboardEvent) => {
      if (latest.current.options.suspended?.current) return;
      if (event.key === "Escape") {
        event.preventDefault();
        latest.current.onEscape();
        return;
      }
      if (event.key !== "Tab") return;
      const elements = focusableElements(dialog);
      if (!elements.length) {
        event.preventDefault();
        return;
      }
      const first = elements[0]!;
      const last = elements.at(-1)!;
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("keydown", onKeyDown);
      restore?.();
      const target = latest.current.options.returnFocus?.() ?? opener;
      if (target?.isConnected) target.focus({ preventScroll: lockBodyScroll });
    };
  }, [dialogRef, open, lockBodyScroll]);
}
