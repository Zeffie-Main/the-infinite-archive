import { useEffect, useRef } from "react";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import type { RetirementConfirmation } from "./collection-retirement-controller.js";
import "./collection-retirement.css";

export function CollectionRetirementDialog({
  confirmation,
  onCancel,
  onConfirm,
  onRefresh,
}: {
  confirmation: RetirementConfirmation;
  onCancel: () => void;
  onConfirm: () => void;
  onRefresh: () => void;
}) {
  const { target, busy, error, needsRefresh } = confirmation;
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const titleId = `collection-retirement-title-${target.collectionId}`;
  // Deleting is in flight: the dialog already refuses Escape at that point.
  const backdrop = useBackdropDismiss(onCancel, !busy);

  useEffect(() => {
    const element = dialog.current;
    if (!element) return;
    const restore = lockPageScroll();
    element.showModal();
    const frame = window.requestAnimationFrame(() => {
      if (element.isConnected && element.open) cancel.current?.focus();
    });
    return () => {
      window.cancelAnimationFrame(frame);
      element.close();
      restore();
      // Return focus only to the trigger that opened this exact confirmation,
      // and only while it is still visible.
      const trigger = target.trigger;
      window.requestAnimationFrame(() => {
        if (document.querySelector("dialog[open]")) return;
        if (!trigger?.isConnected || trigger.closest("[hidden], [inert]")) return;
        trigger.focus({ preventScroll: true });
      });
    };
  }, [target]);

  return (
    <dialog
      ref={dialog}
      className="collection-retirement-dialog"
      aria-labelledby={titleId}
      aria-busy={busy}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
    >
      <header className="collection-retirement-dialog-head">
        <h2 id={titleId}>Delete “{target.displayName}”?</h2>
      </header>
      <div className="collection-retirement-dialog-body">
        <p>All cards inside will be deleted.</p>
        {error && (
          <p className="collection-retirement-dialog-error" role="alert">
            {error}
          </p>
        )}
        {busy && (
          <p className="collection-retirement-dialog-status" role="status">
            Deleting this binder…
          </p>
        )}
      </div>
      <div className="collection-retirement-dialog-actions">
        <button type="button" ref={cancel} onClick={onCancel}>
          Cancel
        </button>
        {needsRefresh && (
          <button type="button" onClick={onRefresh} disabled={busy}>
            Refresh collections
          </button>
        )}
        <button
          type="button"
          className="collection-retirement-danger"
          onClick={onConfirm}
          disabled={busy || needsRefresh || Boolean(error)}
        >
          {busy ? "Deleting…" : "Delete"}
        </button>
      </div>
    </dialog>
  );
}

export function CollectionRetirementErrorNotice({ message, onDismiss }: { message: string; onDismiss: () => void }) {
  return (
    <div className="collection-retirement-notices" role="group" aria-label="Collection delete error">
      <div className="collection-retirement-notice collection-retirement-notice--error" role="alert">
        <p>{message}</p>
        <button type="button" onClick={onDismiss}>
          Dismiss
        </button>
      </div>
    </div>
  );
}
