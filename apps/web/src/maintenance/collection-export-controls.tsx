import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { createPortal } from "react-dom";
import { exportFileBase } from "@mtg-tool/shared";
import { readApiCsv } from "../api/client.js";
import { placeViewportPanel } from "../shared/floating-panel-placement.js";

/**
 * Direct download for the collection screen that owns the verified detail read.
 * The caller passes only paths and identity that already match the requested
 * scope; this control never chooses or falls back to another collection. A
 * hidden/reloaded/superseded screen aborts its pending read and may not create a
 * late download from a previous collection.
 *
 * One Export button opens the CSV choice after the click. CSV is always the
 * neutral collection CSV (D111): catalog facts plus known lot attributes, with
 * unknown fields blank and no ManaBox ID. Binders export CSV only; text export
 * belongs to decks.
 */
export function CollectionExportControls({
  active,
  available,
  csvExportPath,
  exportTargetKey,
  fileName,
}: {
  /** False while this retained collection screen is hidden. */
  active: boolean;
  /** The current detail read is verified and not being refreshed. */
  available: boolean;
  /** Exact scoped ManaBox CSV endpoint, or null when the identity is unverified. */
  csvExportPath: string | null;
  /** Changes when the verified collection or active snapshot changes. */
  exportTargetKey: string | null;
  /** Binder name used for the downloaded file; Main when absent. */
  fileName?: string | undefined;
}) {
  const chooserId = `${useId()}-export-chooser`;
  const [chooserOpen, setChooserOpen] = useState(false);
  const [chooserPosition, setChooserPosition] = useState<CSSProperties>();
  const [busy, setBusy] = useState(false);
  // A failed export uses the shared bottom-right toast, not an inline error.
  const [error, setError] = useState("");
  const pending = useRef<AbortController | null>(null);
  const root = useRef<HTMLDivElement | null>(null);
  const trigger = useRef<HTMLButtonElement | null>(null);
  const chooser = useRef<HTMLDivElement | null>(null);
  const firstChoice = useRef<HTMLButtonElement | null>(null);
  const activeRef = useRef(active);
  const availableRef = useRef(available);
  const targetKeyRef = useRef(exportTargetKey);
  const csvPathRef = useRef(csvExportPath);
  activeRef.current = active;
  availableRef.current = available;
  targetKeyRef.current = exportTargetKey;
  csvPathRef.current = csvExportPath;

  const dismissChooser = useCallback((restoreFocus = true) => {
    setChooserOpen(false);
    if (!restoreFocus) return;
    window.requestAnimationFrame(() => {
      if (activeRef.current) trigger.current?.focus();
    });
  }, []);

  // Any lifecycle change (hidden, reloading, unavailable or a different
  // verified identity) invalidates a pending read, its old error, and any open
  // chooser. A format selection is only made after the user opens the chooser.
  useEffect(() => {
    pending.current?.abort();
    pending.current = null;
    setBusy(false);
    setError("");
    setChooserOpen(false);
  }, [active, available, csvExportPath, exportTargetKey]);

  useEffect(
    () => () => {
      pending.current?.abort();
      pending.current = null;
    },
    [],
  );

  useEffect(() => {
    if (!chooserOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissChooser();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      // The chooser is portaled to the body, so it is not inside the trigger
      // root. Choosing a format must not count as an outside click.
      if (root.current?.contains(event.target) || chooser.current?.contains(event.target)) return;
      // An outside click moves focus to whatever the user chose; do not steal it
      // back to the export trigger.
      dismissChooser(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    const frame = window.requestAnimationFrame(() => firstChoice.current?.focus());
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.cancelAnimationFrame(frame);
    };
  }, [chooserOpen, dismissChooser]);

  // Anchor the portaled chooser to the trigger without taking space in the
  // detail header. Reposition on resize and follow scrolling; close when the
  // anchor scrolls fully out of view.
  useLayoutEffect(() => {
    if (!chooserOpen) return;
    const positionChooser = () => {
      if (!trigger.current || !chooser.current) return;
      const triggerRect = trigger.current.getBoundingClientRect();
      const chooserRect = chooser.current.getBoundingClientRect();
      setChooserPosition(placeViewportPanel(chooser.current, triggerRect, chooserRect));
    };
    positionChooser();
    const resizeObserver = new ResizeObserver(positionChooser);
    if (chooser.current) resizeObserver.observe(chooser.current);
    resizeObserver.observe(document.documentElement);
    const visualViewport = window.visualViewport;
    const closeOrRepositionOnScroll = () => {
      const triggerRect = trigger.current?.getBoundingClientRect();
      if (
        triggerRect &&
        (triggerRect.bottom <= 0 ||
          triggerRect.top >= window.innerHeight ||
          triggerRect.right <= 0 ||
          triggerRect.left >= window.innerWidth)
      ) {
        // The anchor is no longer visible. Close without pulling focus back to
        // an off-screen trigger.
        dismissChooser(false);
        return;
      }
      positionChooser();
    };
    window.addEventListener("resize", positionChooser);
    window.addEventListener("scroll", closeOrRepositionOnScroll, true);
    visualViewport?.addEventListener("resize", positionChooser);
    visualViewport?.addEventListener("scroll", closeOrRepositionOnScroll);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", positionChooser);
      window.removeEventListener("scroll", closeOrRepositionOnScroll, true);
      visualViewport?.removeEventListener("resize", positionChooser);
      visualViewport?.removeEventListener("scroll", closeOrRepositionOnScroll);
    };
  }, [chooserOpen, dismissChooser]);

  const openChooser = () => {
    if (!activeRef.current || !availableRef.current || pending.current) return;
    setError("");
    setChooserOpen(true);
  };

  const download = async () => {
    const path = csvPathRef.current;
    const requestKey = targetKeyRef.current;
    if (!path || !activeRef.current || !availableRef.current || !requestKey || pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    setChooserOpen(false);
    setBusy(true);
    setError("");
    // The trigger stays focusable while busy so returning focus after the
    // selection is not lost to a disabled element.
    window.requestAnimationFrame(() => {
      if (activeRef.current) trigger.current?.focus();
    });
    try {
      const url = `${path}?format=generic-collection-csv`;
      const content = await (await readApiCsv(url, { signal: controller.signal })).text();
      if (
        controller.signal.aborted ||
        pending.current !== controller ||
        !activeRef.current ||
        !availableRef.current ||
        targetKeyRef.current !== requestKey
      )
        return;
      // Only a successful read reaches this point; error responses and non-CSV
      // replies are rejected by readApiCsv and never become a downloadable blob.
      const blobUrl = URL.createObjectURL(new Blob([content], { type: "text/csv;charset=utf-8" }));
      const anchor = document.createElement("a");
      anchor.href = blobUrl;
      anchor.download = `${fileName === undefined ? "Main" : exportFileBase(fileName, "Binder")}.csv`;
      anchor.click();
      setTimeout(() => URL.revokeObjectURL(blobUrl), 0);
    } catch (cause) {
      if (
        controller.signal.aborted ||
        pending.current !== controller ||
        !activeRef.current ||
        !availableRef.current ||
        targetKeyRef.current !== requestKey
      )
        return;
      setError(cause instanceof Error ? cause.message : "Export failed");
    } finally {
      if (pending.current === controller) {
        pending.current = null;
        setBusy(false);
      }
    }
  };

  return (
    <div className="collection-export-controls collection-export-action" ref={root}>
      <button
        type="button"
        ref={trigger}
        className="collection-export-action__button"
        disabled={!active || !available}
        aria-busy={busy}
        aria-expanded={chooserOpen}
        aria-haspopup="dialog"
        aria-controls={chooserOpen ? chooserId : undefined}
        aria-label={busy ? "Preparing export" : "Export collection"}
        title="Download this collection"
        onClick={() => {
          if (chooserOpen) dismissChooser();
          else openChooser();
        }}
      >
        {busy ? "Preparing…" : "Export"}
      </button>
      {chooserOpen &&
        createPortal(
          <div
            className="collection-export-chooser"
            id={chooserId}
            ref={chooser}
            style={chooserPosition}
            role="dialog"
            aria-label="Export collection"
          >
            <p className="collection-export-chooser__title">Export as</p>
            <div className="collection-export-chooser__choices">
              <button
                type="button"
                ref={firstChoice}
                className="collection-export-chooser__choice"
                onClick={() => void download()}
              >
                <span>CSV</span>
                <small>Collection data</small>
              </button>
            </div>
            <button type="button" className="collection-export-chooser__cancel" onClick={() => dismissChooser()}>
              Cancel
            </button>
          </div>,
          document.body,
        )}
      {busy && (
        <small className="collection-export-action__status" role="status">
          Preparing CSV…
        </small>
      )}
      {error &&
        // Portaled: the controls sit in a size container, which would otherwise
        // become the containing block for the fixed bottom-right toast.
        createPortal(
          <div className="deck-message" role="alert">
            <span>{error}</span>
            <button type="button" onClick={() => setError("")}>
              Dismiss
            </button>
          </div>,
          document.body,
        )}
    </div>
  );
}
