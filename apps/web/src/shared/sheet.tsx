import { useEffect, useId, useRef, type ReactNode } from "react";

import { useBackdropDismiss } from "./backdrop-dismiss.js";
import { Icon } from "./icons.js";
import { containFocus, focusFirstIn, lockPageScroll } from "./modal-focus.js";
import "./sheet.css";

/** One rounded modal sheet used by every choice and confirmation overlay. */
export function SheetDialog({
  title,
  subtitle,
  onClose,
  busy = false,
  label,
  className = "",
  children,
}: {
  title: ReactNode;
  subtitle?: string;
  onClose: () => void;
  busy?: boolean;
  /** Overrides the accessible name when the visible title carries extra words. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  const backdrop = useBackdropDismiss(onClose, !busy);
  useEffect(() => {
    const node = dialog.current;
    if (!node) return;
    const focus = document.activeElement as HTMLElement | null;
    const restore = lockPageScroll();
    node.showModal();
    // Native dialogs focus the first control, including an unchecked radio;
    // start on the first actual Tab stop instead.
    focusFirstIn(node);
    return () => {
      node.close();
      restore();
      if (focus?.isConnected) focus.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className={`sheet ${className}`.trim()}
      aria-labelledby={label ? undefined : titleId}
      aria-label={label}
      aria-busy={busy || undefined}
      {...backdrop}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
        containFocus(event.currentTarget, event);
      }}
      onCancel={(event) => {
        // A nested file input's dismissed picker fires a bubbling cancel; only
        // the dialog's own Escape cancel closes the sheet.
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        if (!busy) onClose();
      }}
    >
      <h2 id={titleId} className="sheet-title">
        {title}
      </h2>
      {subtitle && <p className="sheet-subtitle">{subtitle}</p>}
      {children}
    </dialog>
  );
}

export function SheetOption({
  icon,
  title,
  description,
  tone = "default",
  disabled = false,
  onClick,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  tone?: "default" | "danger";
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className={`sheet-option sheet-option--${tone}`} disabled={disabled} onClick={onClick}>
      <span className="sheet-option-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="sheet-option-text">
        <strong>{title}</strong>
        <span>{description}</span>
      </span>
    </button>
  );
}

export const SheetIcons = {
  add: <Icon name="add-to-deck" />,
  build: <Icon name="card-stack" />,
  move: <Icon name="folder-move" />,
  remove: <Icon name="close" />,
  trash: <Icon name="trash" />,
};

export function SheetActions({ children }: { children: ReactNode }) {
  return <div className="sheet-actions">{children}</div>;
}
