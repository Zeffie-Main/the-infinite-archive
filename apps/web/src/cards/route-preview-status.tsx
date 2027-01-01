import { useEffect, useRef } from "react";
import { containFocus, focusFirstIn } from "../shared/modal-focus.js";

export function RoutePreviewStatus({
  message,
  error = false,
  onClose,
}: {
  message: string;
  error?: boolean;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLElement>(null);
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    focusFirstIn(dialog.current);
    const escape = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        close.current();
      }
    };
    document.addEventListener("keydown", escape);
    return () => {
      document.removeEventListener("keydown", escape);
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return (
    <div className="route-preview-status">
      <button
        type="button"
        tabIndex={-1}
        className="route-preview-dismiss-backdrop"
        aria-label="Dismiss card details"
        onClick={onClose}
      />
      <section
        ref={dialog}
        role="dialog"
        aria-modal="true"
        aria-label="Card details"
        className="route-preview-status-panel"
      >
        <p role={error ? "alert" : "status"}>{message}</p>
        <button
          type="button"
          onClick={onClose}
          onKeyDown={(event) => {
            if (dialog.current) containFocus(dialog.current, event);
          }}
        >
          Close
        </button>
      </section>
    </div>
  );
}
