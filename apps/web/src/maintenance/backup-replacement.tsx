import type { ManagedBackupRetirement } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import {
  backupReplacementConfirmationScope,
  backupReplacementExplanation,
  backupReplacementOutcomeView,
  backupReplacementStopLabel,
  backupReplacementView,
  type ManagedEnrollmentMaintenance,
} from "./backup-replacement-view.js";
import "./backup-replacement.css";
import { SettingsRow } from "./settings-row.js";

const confirmId = "backup-replacement-confirm";
const headingId = "backup-replacement-heading";
const busyReason = "Wait until the running update, backup or check has finished.";

/**
 * Enrollment controls for replacing the previous verified managed backup. The
 * section only changes state after a guarded request the service accepted; a
 * refusal (including 409 while another maintenance job runs) is shown verbatim
 * and never rendered as enrollment.
 */
export function BackupReplacementControls({
  enrollment,
  managedEnrollmentPending,
  busy,
  writeToken,
  replacement,
  onEnroll,
  onUnenroll,
  onRefreshStatus,
}: {
  enrollment: ManagedEnrollmentMaintenance;
  managedEnrollmentPending: boolean;
  /** A backup, folder review, or storage observation is occupying the writer. */
  busy: boolean;
  writeToken: string;
  replacement?: ManagedBackupRetirement;
  onEnroll: () => Promise<boolean>;
  onUnenroll: () => Promise<boolean>;
  onRefreshStatus: () => Promise<void>;
}) {
  const heading = useRef<HTMLHeadingElement>(null);
  const [confirmed, setConfirmed] = useState(false);
  const view = backupReplacementView(enrollment);
  const confirmationScope = backupReplacementConfirmationScope(view);
  // Reset the tick whenever the folder or Trash location it was given for changes.
  useEffect(() => setConfirmed(false), [confirmationScope]);
  const outcome = backupReplacementOutcomeView(replacement);
  const disabled = !writeToken || busy || managedEnrollmentPending;
  const disabledReason = !writeToken
    ? "This screen cannot make changes right now."
    : busy
      ? busyReason
      : managedEnrollmentPending
        ? "Saving this setting…"
        : null;
  const enrollDisabledReason = !confirmed
    ? "Tick the box to confirm that the previous backup will be deleted."
    : (disabledReason ?? null);

  async function enroll() {
    if (!confirmed || disabled) return;
    const accepted = await onEnroll();
    // A fresh confirmation is required before the next enrollment, including
    // after an explicit turn-off or a refused request.
    setConfirmed(false);
    if (accepted) heading.current?.focus();
  }

  async function unenroll() {
    if (disabled) return;
    if (await onUnenroll()) heading.current?.focus();
  }

  const notes = (
    <>
      {outcome && (
        <p className="backup-replacement__outcome" role="status">
          {outcome.text}
        </p>
      )}

      {view.state === "loading" && (
        <small role="status" className="backup-replacement__state">
          Checking whether this folder can replace its previous backup…
        </small>
      )}

      {view.state === "unavailable" && (
        <div className="backup-replacement__problem">
          <small role="status">{view.message}</small>
        </div>
      )}

      {view.state === "unsupported" && <small className="backup-replacement__state">{view.message}</small>}

      {view.state === "automatic" && (
        <>
          <p className="backup-replacement__state">This is always on.</p>
          {view.reason && (
            <small role="status" className="backup-replacement__reason">
              {view.reason}
            </small>
          )}
        </>
      )}

      {view.state === "not-enrolled" && (
        <>
          {view.reason && (
            <small role="status" className="backup-replacement__reason">
              {view.reason}
            </small>
          )}
          <p>{backupReplacementExplanation}</p>
          {view.folder && (
            <small className="backup-replacement__paths">
              <span>Backup folder: {view.folder}</span>
            </small>
          )}
        </>
      )}

      {view.state === "enrolled" && (
        <>
          <p className="backup-replacement__state">On for {view.folder ?? "the current backup folder"}</p>
          {view.reason && (
            <small role="status" className="backup-replacement__reason">
              {view.reason}
            </small>
          )}
          <small>{backupReplacementExplanation}</small>
        </>
      )}

      {busy && view.state !== "loading" && view.state !== "unavailable" && view.state !== "unsupported" && (
        <small id="backup-replacement-busy" role="status" className="backup-replacement__busy">
          {busyReason}
        </small>
      )}
      {(view.state === "automatic" || view.state === "enrolled") && enrollment.error && (
        <p role="alert" className="safety-error">
          {enrollment.error}
        </p>
      )}
      {view.state === "not-enrolled" && enrollment.error && (
        <p role="alert" className="safety-error">
          {enrollment.error}
        </p>
      )}
    </>
  );

  const controls = (
    <>
      {view.state === "unavailable" && (
        <button type="button" className="safety-action safety-action--quiet" onClick={() => void onRefreshStatus()}>
          Try again
        </button>
      )}
      {view.state === "not-enrolled" && (
        <>
          <label htmlFor={confirmId} className="backup-replacement__confirm-label">
            <input
              id={confirmId}
              type="checkbox"
              checked={confirmed}
              disabled={disabled}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>Replace the previous backup when a new backup is verified</span>
          </label>
          <button
            type="button"
            className="safety-action"
            aria-describedby={
              enrollDisabledReason
                ? busy && enrollDisabledReason === busyReason
                  ? "backup-replacement-busy"
                  : "backup-replacement-enroll-reason"
                : undefined
            }
            disabled={!confirmed || disabled}
            onClick={() => void enroll()}
          >
            {managedEnrollmentPending ? "Turning on…" : "Turn on replacement for this folder"}
          </button>
        </>
      )}
      {view.state === "automatic" && view.folder && (
        <button
          type="button"
          className="safety-action safety-action--quiet"
          aria-describedby={
            disabled && disabledReason
              ? disabledReason === busyReason
                ? "backup-replacement-busy"
                : "backup-replacement-reason"
              : undefined
          }
          disabled={disabled}
          onClick={() => void unenroll()}
        >
          {managedEnrollmentPending ? "Stopping…" : backupReplacementStopLabel(view.folder)}
        </button>
      )}
      {view.state === "enrolled" && (
        <button
          type="button"
          className="safety-action safety-action--quiet"
          aria-describedby={
            disabled && disabledReason
              ? disabledReason === busyReason
                ? "backup-replacement-busy"
                : "backup-replacement-reason"
              : undefined
          }
          disabled={disabled}
          onClick={() => void unenroll()}
        >
          {managedEnrollmentPending ? "Stopping…" : backupReplacementStopLabel(view.folder)}
        </button>
      )}
    </>
  );

  return (
    <section className="backup-replacement" aria-labelledby={headingId}>
      <SettingsRow
        id="backup-replacement"
        title="Keep only the newest backup"
        description="Once a new backup is checked, the older one is deleted for good. Saves disk space."
        headingRef={heading}
        notes={
          <>
            {notes}
            {view.state === "not-enrolled" &&
              enrollDisabledReason &&
              !(busy && enrollDisabledReason === busyReason) && (
                <p id="backup-replacement-enroll-reason" className="why">
                  {enrollDisabledReason}
                </p>
              )}
            {view.state !== "unavailable" &&
              view.state !== "not-enrolled" &&
              disabled &&
              disabledReason &&
              disabledReason !== busyReason && (
                <p id="backup-replacement-reason" className="why">
                  {disabledReason}
                </p>
              )}
          </>
        }
      >
        {controls}
      </SettingsRow>
    </section>
  );
}
