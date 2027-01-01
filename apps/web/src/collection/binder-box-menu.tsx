import { useEffect, useId, useRef, useState } from "react";
import { readFoilPreference, toggleFoil } from "../foil-preference.js";
import { Icon } from "../shared/icons.js";
import { binderDeleteReadiness, useBinderLifecycle } from "./binder-lifecycle.js";
import type { MergeTarget } from "./collection-merge-dialog.js";
import type { RetirementTarget } from "./collection-retirement-controller.js";
import "./binder-box-menu.css";

export { binderMenuNote } from "./binder-lifecycle.js";

/**
 * Three-dots menu on a binder box. Edit hands back to the overview's shared
 * binder dialog; Delete hands the reviewed values to the existing retirement
 * confirmation. The server lifecycle decision is read when the menu opens, so a
 * protected or unreadable binder never reaches the confirmation as if it could
 * be deleted.
 */
export function BinderBoxMenu({
  collectionId,
  displayName,
  copyCount,
  writeToken,
  retirementPending,
  onEdit,
  onExport,
  onRequestMerge,
  onRequestCardMerge,
  onRequestPriceReset,
  onRequestRetire,
  showFoilToggle,
}: {
  collectionId: string;
  displayName: string;
  copyCount: number;
  writeToken: string;
  retirementPending: boolean;
  onEdit: () => void;
  /** Same Export as the binder's right-click menu. */
  onExport: () => void;
  onRequestMerge?: (target: MergeTarget) => void;
  /** Combines duplicate lots in this binder; separate from the whole-binder merge. */
  onRequestCardMerge?: (target: MergeTarget) => void;
  /** Resets the paid price of every copy in this binder after a preview. */
  onRequestPriceReset?: (target: MergeTarget) => void;
  onRequestRetire: (target: RetirementTarget) => void;
  /** Binder screen only: toggles foil and etched overlays without opening Settings. */
  showFoilToggle?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [foilOn, setFoilOn] = useState(() => readFoilPreference() !== "off");
  const lifecycle = useBinderLifecycle(collectionId, open);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const editItem = useRef<HTMLButtonElement>(null);
  const noteId = useId();

  useEffect(() => {
    if (!open) return;
    const close = () => setOpen(false);
    const onPointerDown = (event: PointerEvent) => {
      if (!root.current?.contains(event.target as Node)) close();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      close();
      trigger.current?.focus();
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    // Opening from the trigger lands on the first entry so the menu is usable
    // without a pointer; the trigger itself stays the Escape return target.
    const frame = window.requestAnimationFrame(() => editItem.current?.focus());
    // The overview stays mounted while hidden, so leaving it must close the menu
    // and drop its lifecycle answer.
    window.addEventListener("hashchange", close);
    return () => {
      window.cancelAnimationFrame(frame);
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("hashchange", close);
    };
  }, [open]);

  const { ready, note } = binderDeleteReadiness(lifecycle, writeToken, retirementPending);

  return (
    <div
      className="binder-box-menu"
      ref={root}
      onBlur={(event) => {
        if (!root.current?.contains(event.relatedTarget as Node | null) && event.relatedTarget) setOpen(false);
      }}
    >
      <button
        type="button"
        ref={trigger}
        className="binder-box-menu__trigger"
        aria-label={`${displayName} options`}
        aria-expanded={open}
        onClick={() => {
          if (open) {
            setOpen(false);
            return;
          }
          setFoilOn(readFoilPreference() !== "off");
          setOpen(true);
        }}
      >
        <Icon name="dots" className="ui-icon--button" />
      </button>
      {open && (
        <div className="binder-box-menu__panel" role="group" aria-label={`${displayName} options`}>
          <button
            ref={editItem}
            type="button"
            className="binder-box-menu__item binder-box-menu__item--edit"
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
              onEdit();
            }}
          >
            Edit
          </button>
          <button
            type="button"
            className="binder-box-menu__item binder-box-menu__item--edit"
            onClick={() => {
              setOpen(false);
              trigger.current?.focus();
              onExport();
            }}
          >
            Export
          </button>
          {onRequestMerge && (
            <button
              type="button"
              className="binder-box-menu__item binder-box-menu__item--edit"
              aria-disabled={!writeToken || retirementPending}
              onClick={() => {
                if (!writeToken || retirementPending) return;
                setOpen(false);
                trigger.current?.focus();
                onRequestMerge({ collectionId, displayName, trigger: trigger.current });
              }}
            >
              Merge with
            </button>
          )}
          {onRequestCardMerge && (
            <button
              type="button"
              className="binder-box-menu__item binder-box-menu__item--edit"
              aria-disabled={!writeToken || retirementPending}
              onClick={() => {
                if (!writeToken || retirementPending) return;
                setOpen(false);
                trigger.current?.focus();
                onRequestCardMerge({ collectionId, displayName, trigger: trigger.current });
              }}
            >
              Merge cards
            </button>
          )}
          {onRequestPriceReset && (
            <button
              type="button"
              className="binder-box-menu__item binder-box-menu__item--edit"
              aria-disabled={!writeToken || retirementPending}
              onClick={() => {
                if (!writeToken || retirementPending) return;
                setOpen(false);
                trigger.current?.focus();
                onRequestPriceReset({ collectionId, displayName, trigger: trigger.current });
              }}
            >
              Reset paid prices
            </button>
          )}
          {showFoilToggle && (
            <button
              type="button"
              className="binder-box-menu__item binder-box-menu__item--edit"
              onClick={() => {
                const next = toggleFoil();
                setFoilOn(next !== "off");
              }}
            >
              {foilOn ? "Hide foil effect" : "Show foil effect"}
            </button>
          )}
          <button
            type="button"
            className="binder-box-menu__item binder-box-menu__item--delete"
            aria-disabled={!ready}
            aria-describedby={note ? noteId : undefined}
            onClick={() => {
              if (!ready || typeof lifecycle !== "object") return;
              setOpen(false);
              // Name and snapshot come from the live lifecycle answer so the confirmation reviews what the server holds now.
              onRequestRetire({
                collectionId,
                displayName: lifecycle.displayName,
                activeSnapshotId: lifecycle.activeSnapshotId,
                copyCount,
                deletion: lifecycle.deletion,
                trigger: trigger.current,
              });
            }}
          >
            Delete
          </button>
          {note && (
            <p className="binder-box-menu__note" id={noteId}>
              {note}
            </p>
          )}
        </div>
      )}
    </div>
  );
}
