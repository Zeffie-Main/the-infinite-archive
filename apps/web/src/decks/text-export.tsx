import { useEffect, useRef, useState } from "react";
import { buildApiQuery, readApiCsv, readApiText } from "../api/client.js";
import { exportFileBase } from "@mtg-tool/shared";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import "./text-export.css";

// Only printing-specific failures recover by exporting names only (#1664).
const recoverableWithoutPrintings = (message: string) =>
  /exact deck printing is no longer available|Cannot determine a finish/i.test(message);

export function DeckTextExportDialog({
  deckId,
  versionId,
  preconId,
  title,
  unsavedChanges = false,
  onClose,
}: {
  deckId?: string;
  versionId?: string;
  preconId?: string;
  title: string;
  /** A Build draft holds edits the saved-version export leaves out. */
  unsavedChanges?: boolean;
  onClose: () => void;
}) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const [includePrintings, setIncludePrintings] = useState(!preconId);
  const [copied, setCopied] = useState(false);
  const [retry, setRetry] = useState(0);
  const [previewText, setPreviewText] = useState("");
  const requestKey = `${preconId ?? deckId}:${versionId}:${includePrintings}:${retry}`;
  const [result, setResult] = useState<{ key: string; content?: string; error?: string }>();
  const current = result?.key === requestKey ? result : undefined;
  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) return;
    const previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore = lockPageScroll();
    dialog.showModal();
    return () => {
      dialog.close();
      restore();
      if (previousFocus?.isConnected) previousFocus.focus({ preventScroll: true });
    };
  }, []);
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    const query = buildApiQuery({ includePrintings, expectedActiveVersionId: versionId });
    const url = preconId
      ? `/api/precons/${encodeURIComponent(preconId)}/export${buildApiQuery({ format: "txt", includePrintings })}`
      : `/api/decks/${encodeURIComponent(deckId!)}/export/manabox.txt${query}`;
    const load = readApiText(url, {
      signal: controller.signal,
    });
    void load
      .then((content) => {
        if (active) {
          setResult({ key: requestKey, content });
          setPreviewText(content);
        }
      })
      .catch((error: unknown) => {
        if (active && !controller.signal.aborted)
          setResult({ key: requestKey, error: error instanceof Error ? error.message : "Export failed" });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [deckId, versionId, preconId, includePrintings, requestKey]);
  const [csvBusy, setCsvBusy] = useState(false);
  const [csvError, setCsvError] = useState("");
  const fileBase = exportFileBase(title, "deck");
  const saveFile = (content: string, type: string, extension: "txt" | "csv") => {
    const url = URL.createObjectURL(new Blob([content], { type }));
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = `${fileBase}.${extension}`;
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 0);
  };
  const download = () => {
    if (current?.content === undefined || current.error) return;
    saveFile(current.content, "text/plain;charset=utf-8", "txt");
  };
  const copy = async () => {
    if (current?.content === undefined || current.error) return;
    try {
      await navigator.clipboard.writeText(current.content);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      setCsvError("Copy was blocked by the browser; use Download .txt instead.");
    }
  };
  const downloadCsv = async () => {
    if (csvBusy) return;
    setCsvBusy(true);
    setCsvError("");
    try {
      const query = buildApiQuery({ includePrintings, expectedActiveVersionId: versionId });
      const content = await (
        await readApiCsv(
          preconId
            ? `/api/precons/${encodeURIComponent(preconId)}/export${buildApiQuery({ format: "csv", includePrintings })}`
            : `/api/decks/${encodeURIComponent(deckId!)}/export/deck.csv${query}`,
        )
      ).text();
      saveFile(content, "text/csv;charset=utf-8", "csv");
    } catch (error) {
      setCsvError(error instanceof Error ? error.message : "CSV export failed");
    } finally {
      setCsvBusy(false);
    }
  };
  // Clicking outside closes this read-only dialog; a running CSV request keeps it open.
  const backdrop = useBackdropDismiss(onClose, !csvBusy);
  return (
    <dialog
      ref={dialogRef}
      className="deck-text-export-dialog"
      aria-labelledby="deck-text-export-heading"
      {...backdrop}
      onKeyDown={(event) => containFocus(event.currentTarget, event)}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id="deck-text-export-heading">Export</h2>
      {unsavedChanges && (
        <p className="deck-content-note">Exports the saved version. Unsaved changes are not included.</p>
      )}
      <label className="deck-text-export-option">
        <span>Include printings</span>
        <span className="deck-text-export-switch">
          <input
            type="checkbox"
            role="switch"
            checked={includePrintings}
            onChange={(event) => {
              setIncludePrintings(event.target.checked);
              setRetry((value) => value + 1);
            }}
          />
          <span className="deck-text-export-switch-track" aria-hidden="true" />
        </span>
      </label>
      <div className="deck-text-export-preview" aria-busy={!current}>
        <textarea readOnly aria-label="Decklist" value={previewText} />
        {!current && !previewText && (
          <span className="deck-text-export-loading" role="status">
            Loading export…
          </span>
        )}
      </div>
      {current?.error && (
        <div role="alert">
          <p>{current.error}</p>
          {includePrintings && recoverableWithoutPrintings(current.error) && (
            <button type="button" className="secondary-button" onClick={() => setIncludePrintings(false)}>
              Export without printings
            </button>
          )}
          <button type="button" className="secondary-button" onClick={() => setRetry((value) => value + 1)}>
            Retry
          </button>
        </div>
      )}
      {csvError && (
        <div role="alert">
          <p>{csvError}</p>
        </div>
      )}
      <div className="deck-text-export-actions">
        <button
          type="button"
          className="primary-button"
          disabled={current?.content === undefined || Boolean(current.error)}
          onClick={download}
        >
          Download .txt
        </button>
        <button
          type="button"
          className="primary-button"
          disabled={csvBusy || current?.content === undefined || Boolean(current.error)}
          onClick={() => void downloadCsv()}
        >
          {csvBusy ? "Preparing…" : "Download .csv"}
        </button>
        <button
          type="button"
          className="secondary-button"
          disabled={current?.content === undefined || Boolean(current.error)}
          onClick={() => void copy()}
        >
          {copied ? "Copied" : "Copy"}
        </button>
        <button type="button" className="secondary-button" onClick={onClose}>
          Close
        </button>
      </div>
    </dialog>
  );
}
