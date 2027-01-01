import {
  useCallback,
  useRef,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from "react";

type BackdropRect = { left: number; top: number; right: number; bottom: number };
type BackdropPoint = { x: number; y: number };

export type BackdropEventInput = {
  enabled: boolean;
  target: EventTarget | null;
  currentTarget: EventTarget | null;
  /** Native <dialog> backdrop clicks report the dialog itself as the target. */
  nativeDialog: boolean;
  /** Interactive bounds; coordinates inside them are never a backdrop click. */
  contentRect: BackdropRect | null;
  point: BackdropPoint | null;
};

function insideRect(point: BackdropPoint, rect: BackdropRect) {
  return point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
}

/**
 * True only when this event landed on the backdrop itself.
 *
 * A wrapper backdrop needs target === currentTarget. A native <dialog> reports
 * the dialog element for both its backdrop and its own padding, so its pointer
 * must also fall outside the dialog's content box. Missing coordinates fail
 * closed.
 */
export function isBackdropEvent(input: BackdropEventInput): boolean {
  if (!input.enabled) return false;
  if (!input.target || input.target !== input.currentTarget) return false;
  if (input.nativeDialog && (!input.point || !input.contentRect)) return false;
  if (input.contentRect && input.point && insideRect(input.point, input.contentRect)) return false;
  return true;
}

/** A backdrop dismissal needs both the pointerdown and the click on the backdrop. */
export function shouldDismissOnBackdrop(input: BackdropEventInput & { pointerDownOnBackdrop: boolean }): boolean {
  return input.pointerDownOnBackdrop && isBackdropEvent(input);
}

function contentRectFor(currentTarget: EventTarget, nativeDialog: boolean, contentRef?: RefObject<Element | null>) {
  if (contentRef !== undefined) return contentRef.current?.getBoundingClientRect() ?? null;
  return nativeDialog && currentTarget instanceof Element ? currentTarget.getBoundingClientRect() : null;
}

/**
 * Backdrop dismissal for one modal surface.
 *
 * Spread the two returned props onto the outermost backdrop element (a wrapper
 * div) or the native <dialog> itself. `onDismiss` must be the same function the
 * dialog's Close/Cancel/Escape path already uses. `enabled` is false while the
 * dialog holds in-flight or unsaved work, which leaves Close/Cancel explicit.
 *
 * `contentRef` marks the interactive content box. It is required for a native
 * dialog whose element covers the viewport (for example a full-screen preview);
 * without it such a dialog would treat every visible "backdrop" click as
 * padding and never dismiss.
 */
export function useBackdropDismiss(onDismiss: () => void, enabled: boolean, contentRef?: RefObject<Element | null>) {
  const pointerDownOnBackdrop = useRef(false);

  const onPointerDown = useCallback(
    (event: ReactPointerEvent<HTMLElement>) => {
      const nativeDialog = event.currentTarget instanceof HTMLDialogElement;
      pointerDownOnBackdrop.current = isBackdropEvent({
        enabled,
        target: event.target,
        currentTarget: event.currentTarget,
        nativeDialog,
        contentRect: contentRectFor(event.currentTarget, nativeDialog, contentRef),
        point: { x: event.clientX, y: event.clientY },
      });
    },
    [contentRef, enabled],
  );

  const onClick = useCallback(
    (event: ReactMouseEvent<HTMLElement>) => {
      const startedOnBackdrop = pointerDownOnBackdrop.current;
      pointerDownOnBackdrop.current = false;
      // A later click of a quick series was meant for a button that just went away, such as the last arrow.
      if (!startedOnBackdrop || event.detail > 1) return;
      const nativeDialog = event.currentTarget instanceof HTMLDialogElement;
      if (
        shouldDismissOnBackdrop({
          enabled,
          pointerDownOnBackdrop: startedOnBackdrop,
          target: event.target,
          currentTarget: event.currentTarget,
          nativeDialog,
          contentRect: contentRectFor(event.currentTarget, nativeDialog, contentRef),
          point: { x: event.clientX, y: event.clientY },
        })
      ) {
        onDismiss();
      }
    },
    [contentRef, enabled, onDismiss],
  );

  return { onPointerDown, onClick };
}
