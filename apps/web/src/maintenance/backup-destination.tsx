import {
  type BackupCapacity,
  type BackupDestinationReviewResponse,
  backupDestinationLocationResponseSchema,
  backupDestinationReviewResponseSchema,
  type ManagedBackupLocation,
} from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { containFocus, lockPageScroll } from "../shared/modal-focus.js";
import { backupLocationNotice } from "./backup-replacement-view.js";
import "../decks/text-export.css";
import "./backup-destination.css";

declare global {
  interface Window {
    archiveShell?: { pickFolder?: () => Promise<string | undefined> };
  }
}

function storageSize(value: string) {
  const bytes = BigInt(value);
  const [unit, label] =
    bytes >= 1024n ** 4n ? [1024n ** 4n, "TiB"] : bytes >= 1024n ** 3n ? [1024n ** 3n, "GiB"] : [1024n ** 2n, "MiB"];
  const tenths = (bytes * 10n + unit / 2n) / unit;
  return `${tenths / 10n}.${tenths % 10n} ${label}`;
}

type BackupDestinationCapability = {
  persistenceSupported: boolean;
  configuredDirectory?: string;
};

export function BackupCapacitySummary({ capacity }: { capacity: BackupCapacity }) {
  return (
    <p className="backup-capacity-summary">
      Preliminary estimate: needs about <strong>{storageSize(capacity.requiredAdditionalBytes)}</strong> free ·{" "}
      <strong>{storageSize(capacity.availableBytes)}</strong> available. This includes verification and recovery
      headroom; it is not reserved space or a substitute for the backup's full validation.
    </p>
  );
}

export function BackupDestinationDialog({
  open,
  writeToken,
  busy,
  onStart,
  onClose,
}: {
  /** The dialog stays mounted while closed so a pending folder path survives. */
  open: boolean;
  writeToken: string;
  busy: boolean;
  onStart: (reviewId: string, persistDestination: boolean) => Promise<boolean>;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const request = useRef<AbortController | null>(null);
  const generation = useRef(0);
  const mounted = useRef(true);
  const [directory, setDirectory] = useState("");
  const [review, setReview] = useState<BackupDestinationReviewResponse | null>(null);
  const [location, setLocation] = useState<ManagedBackupLocation | null>(null);
  const [loading, setLoading] = useState(false);
  const [applying, setApplying] = useState(false);
  const [unconfirmedStart, setUnconfirmedStart] = useState(false);
  const [capability, setCapability] = useState<BackupDestinationCapability | null>(null);
  const [error, setError] = useState("");
  // Starting a backup is refused by Escape today; a folder review in flight or
  // a typed folder path is work the backdrop must not discard either.
  const backdrop = useBackdropDismiss(onClose, !applying && !loading && directory.trim() === "");
  useEffect(() => {
    if (!open) return;
    mounted.current = true;
    setLoading(false);
    setApplying(false);
    const element = dialog.current;
    if (!element) return;
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const restore = lockPageScroll();
    if (!element.open) element.showModal();
    input.current?.focus();
    return () => {
      mounted.current = false;
      generation.current += 1;
      request.current?.abort();
      if (element.open) element.close();
      restore();
      if (previous?.isConnected && !previous.matches(':disabled, [aria-disabled="true"]'))
        previous.focus({ preventScroll: true });
      else {
        // A successful start disables the folder trigger while backup runs.
        // Return to the retained tool's stable navigation in that case.
        element.parentElement
          ?.closest('[role="dialog"]')
          ?.querySelector<HTMLElement>("button:not([disabled])")
          ?.focus();
      }
    };
  }, [open]);
  useEffect(() => {
    if (!open) return;
    let active = true;
    setCapability(null);
    void readApiJson<unknown>("/api/system/backup/destination/capability")
      .then((body) => {
        if (!active) return;
        const value = body as { persistenceSupported?: unknown; configuredDirectory?: unknown };
        setCapability({
          persistenceSupported: value?.persistenceSupported === true,
          ...(typeof value?.configuredDirectory === "string" && value.configuredDirectory
            ? { configuredDirectory: value.configuredDirectory }
            : {}),
        });
      })
      .catch(() => {
        if (active) setCapability({ persistenceSupported: false });
      });
    return () => {
      active = false;
    };
  }, [open]);
  function chooseDirectory(value: string) {
    generation.current += 1;
    request.current?.abort();
    setDirectory(value);
    setReview(null);
    setLocation(null);
    setLoading(false);
    setError("");
  }
  async function browseForFolder() {
    const pickFolder = window.archiveShell?.pickFolder;
    if (!pickFolder) return;
    const picked = await pickFolder().catch(() => undefined);
    if (picked) chooseDirectory(picked);
    input.current?.focus();
  }
  async function reviewFolder() {
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    const current = ++generation.current;
    setLoading(true);
    setReview(null);
    setLocation(null);
    setError("");
    setUnconfirmedStart(false);
    // The same three-way comparison the status card uses. It is advisory: a
    // failed, stalled or unreadable check never delays or blocks Confirm.
    void readApiJson("/api/system/backup/destination/location", {
      signal: controller.signal,
      params: { directory },
    })
      .then((body) => parseWire(backupDestinationLocationResponseSchema, body).backupLocation)
      .catch(() => "unknown" as const)
      .then((backupLocation) => {
        if (mounted.current && !controller.signal.aborted && current === generation.current)
          setLocation(backupLocation);
      });
    try {
      const response = parseWire(
        backupDestinationReviewResponseSchema,
        await writeApiJson("/api/system/backup/destination/review", {
          method: "POST",
          body: { directory },
          writeToken,
          signal: controller.signal,
        }),
      );
      if (!mounted.current || controller.signal.aborted || current !== generation.current) return;
      setReview(response);
    } catch (failure) {
      if (!mounted.current || controller.signal.aborted || current !== generation.current) return;
      setError(failure instanceof Error ? failure.message : "The folder could not be reviewed.");
    } finally {
      if (mounted.current && current === generation.current) setLoading(false);
    }
  }
  function cancelReview() {
    if (!loading) return;
    generation.current += 1;
    request.current?.abort();
    request.current = null;
    setLoading(false);
    setError("The folder review was cancelled.");
  }
  async function startBackup() {
    if (!review || !review.capacity.sufficient || busy || applying || !capability) return;
    if (Date.now() >= Date.parse(review.expiresAt)) {
      setReview(null);
      setError("This review expired. Review the folder again before creating a backup.");
      return;
    }
    const persistDestination = capability.persistenceSupported;
    setApplying(true);
    try {
      const accepted = await onStart(review.reviewId, persistDestination);
      if (!mounted.current) return;
      if (accepted) {
        // The one-use review is spent; keep the dialog mounted but start clean if
        // it is opened again for another backup.
        setReview(null);
        setDirectory("");
        // Drop the old folder's drive notice and any late answer for it.
        generation.current += 1;
        setLocation(null);
        setError("");
        setUnconfirmedStart(false);
        onClose();
      } else {
        setReview(null);
        setUnconfirmedStart(true);
        setError("The backup request was not confirmed. Check its status before reviewing this folder again.");
      }
    } catch (failure) {
      if (mounted.current) {
        setReview(null);
        setUnconfirmedStart(true);
        setError(failure instanceof Error ? failure.message : "The backup request was not confirmed.");
      }
    } finally {
      if (mounted.current) setApplying(false);
    }
  }
  const locationNotice = location ? backupLocationNotice(location) : null;
  return (
    <dialog
      ref={dialog}
      className="deck-text-export-dialog backup-destination-dialog"
      aria-labelledby="backup-destination-title"
      onCancel={(event) => {
        event.preventDefault();
        if (!applying) onClose();
      }}
      {...backdrop}
      onKeyDown={(event) => containFocus(event.currentTarget, event)}
    >
      <h2 id="backup-destination-title">Use another backup folder</h2>
      {!capability && <p role="status">Checking whether this installation can remember a backup folder.</p>}
      {capability?.persistenceSupported && (
        <p>
          Choose an existing local folder. <strong>Use folder and back up</strong> saves it for future backups;
          reviewing or cancelling does not save it.
        </p>
      )}
      {capability && !capability.persistenceSupported && (
        <p>
          This installation cannot save a folder choice. This backup uses the chosen folder once; your saved backup
          folder stays the same.
        </p>
      )}
      {capability?.persistenceSupported && capability.configuredDirectory && (
        <p>
          Current saved folder: <strong>{capability.configuredDirectory}</strong>
        </p>
      )}
      <label htmlFor="backup-destination-path">Local folder path</label>
      <div className="backup-destination-path-row">
        <input
          ref={input}
          id="backup-destination-path"
          aria-describedby={locationNotice ? "backup-destination-location-notice" : undefined}
          value={directory}
          placeholder={"D:\\Archive Backups"}
          spellCheck={false}
          autoComplete="off"
          disabled={applying}
          onChange={(event) => chooseDirectory(event.target.value)}
        />
        {typeof window !== "undefined" && window.archiveShell?.pickFolder && (
          <button type="button" disabled={applying} onClick={() => void browseForFolder()}>
            Browse…
          </button>
        )}
      </div>
      <p className="backup-destination-hint">
        Choose an existing folder on this computer. Shortcuts and shared network folders do not work.
      </p>
      {/* Always mounted so the advisory result is announced whenever it arrives. */}
      <p
        id="backup-destination-location-notice"
        role="status"
        className={locationNotice ? "backup-destination-hint safety-warning" : undefined}
      >
        {locationNotice}
      </p>
      <button
        type="button"
        disabled={!directory || !writeToken || busy || applying || loading}
        onClick={() => void reviewFolder()}
      >
        {loading ? "Reviewing folder…" : "Review folder"}
      </button>
      {loading && (
        <button type="button" aria-label="Cancel folder review" onClick={cancelReview}>
          Cancel review
        </button>
      )}
      {loading && <p role="status">Checking the folder and required backup headroom…</p>}
      {error && (
        <p role="alert" className="safety-error">
          {error}
        </p>
      )}
      {unconfirmedStart && <p>This dialog does not stop an already-running backup. Close it to check backup status.</p>}
      {review && (
        <section aria-label="Reviewed backup folder">
          <p>
            {capability?.persistenceSupported ? "Will become your saved folder" : "Use once"}:{" "}
            <strong>{review.directory}</strong>
          </p>
          <BackupCapacitySummary capacity={review.capacity} />
          {!review.capacity.sufficient && (
            <p role="status">
              This folder does not currently have enough free space. Choose another folder or free space, then review
              again.
            </p>
          )}
          <p className="backup-destination-hint">
            {capability?.persistenceSupported &&
              "The folder is saved before the backup starts; if saving fails, no backup is created. "}
            The actual backup validates every catalog component and rechecks space before writing. This review expires
            in at most five minutes.
          </p>
        </section>
      )}
      {busy && <p role="status">Another maintenance job is running. Wait for it before starting this backup.</p>}
      <div className="deck-text-export-actions">
        <button
          type="button"
          className="primary-button"
          disabled={!review?.capacity.sufficient || busy || applying || !capability}
          onClick={() => void startBackup()}
        >
          {applying
            ? "Starting backup…"
            : capability?.persistenceSupported
              ? "Use folder and back up"
              : "Create one-time backup here"}
        </button>
        <button type="button" disabled={applying} onClick={onClose}>
          {unconfirmedStart ? "Close" : "Cancel"}
        </button>
      </div>
    </dialog>
  );
}
