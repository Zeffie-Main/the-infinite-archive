import type { KeyboardEvent as ReactKeyboardEvent } from "react";

function focusableIn(container: HTMLElement) {
  // Match the browser's sequential order: a radio group is one Tab stop at its
  // checked radio, and textareas share the Tab order with other fields.
  return [
    ...container.querySelectorAll<HTMLElement>(
      'button:not([disabled]), input:not([disabled]):not([type="radio"]), input[type="radio"]:not([disabled]):checked, select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
    ),
  ].filter((element) => !element.hasAttribute("hidden"));
}

export function focusFirstIn(container: HTMLElement | null) {
  if (!container) return;
  focusableIn(container)[0]?.focus();
}

/**
 * Stops the page behind a modal from scrolling and keeps its position. Only the
 * root scroller is locked: a body lock makes `body` its own scroll container, so
 * every sticky header and preview jumps to its flow position while the dialog is
 * open. A scroll guard restores the position after programmatic scrolls, which
 * `overflow: hidden` still allows.
 */
export function lockPageScroll() {
  const scroller = document.documentElement;
  const top = window.scrollY;
  const previousOverflow = scroller.style.overflow;
  const previousGutter = scroller.style.getPropertyValue("scrollbar-gutter");
  // A hidden or overlay scrollbar takes no width; only a classic scrollbar needs
  // its gutter kept when the lock removes it.
  if (window.innerWidth > scroller.clientWidth) scroller.style.setProperty("scrollbar-gutter", "stable");
  scroller.style.overflow = "hidden";
  const keepPosition = () => {
    if (window.scrollY !== top) window.scrollTo({ top, left: 0, behavior: "instant" });
  };
  window.addEventListener("scroll", keepPosition, { passive: true });
  return () => {
    window.removeEventListener("scroll", keepPosition);
    scroller.style.overflow = previousOverflow;
    if (previousGutter) scroller.style.setProperty("scrollbar-gutter", previousGutter);
    else scroller.style.removeProperty("scrollbar-gutter");
    keepPosition();
  };
}

export function containFocus(container: HTMLElement, event: ReactKeyboardEvent<HTMLElement>) {
  if (event.key !== "Tab") return;
  const elements = focusableIn(container);
  if (elements.length === 0) return;
  const first = elements[0]!;
  const last = elements[elements.length - 1]!;
  if (event.shiftKey && document.activeElement === first) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}
