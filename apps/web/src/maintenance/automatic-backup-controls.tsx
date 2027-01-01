import { automaticBackupSettingSchema, automaticBackupStatusSchema } from "@mtg-tool/shared";
import { useEffect, useRef, useState } from "react";
import { parseWire, readApiJson, writeApiJson } from "../api/client.js";
import { backupReplacementExplanation } from "./backup-replacement-view.js";
import { SettingsRow, SettingsSwitch } from "./settings-row.js";

type Status = ReturnType<typeof automaticBackupStatusSchema.parse>;
export function AutomaticBackupControls({
  active,
  enrolled,
  refreshKey,
  busy,
  writeToken,
  onEnroll,
  enrollError,
}: {
  active: boolean;
  enrolled: boolean;
  refreshKey: string;
  busy: boolean;
  writeToken: string;
  /** Present only when the saved folder can be enrolled by turning this on. */
  onEnroll?: () => Promise<boolean>;
  enrollError?: string | null;
}) {
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [enrollFailed, setEnrollFailed] = useState(false);
  const [retry, setRetry] = useState(0);
  const generation = useRef(0);
  const writing = useRef(false);
  useEffect(() => {
    if (!active || writing.current) return;
    const current = ++generation.current;
    let disposed = false;
    void (async () => {
      try {
        const next = parseWire(automaticBackupStatusSchema, await readApiJson("/api/system/backup/auto/status"));
        if (!disposed && current === generation.current) {
          setStatus(next);
          setError(null);
        }
      } catch (cause) {
        if (!disposed && current === generation.current)
          setError(cause instanceof Error ? cause.message : "Automatic backup status is unavailable.");
      }
    })();
    return () => {
      disposed = true;
    };
  }, [active, refreshKey, enrolled, retry]);
  const blocked = !status?.enabled && !enrolled && !onEnroll;
  async function save() {
    if (writing.current || busy || !writeToken || !status?.supported || blocked) return;
    writing.current = true;
    generation.current++;
    setPending(true);
    setError(null);
    setEnrollFailed(false);
    try {
      if (!status.enabled && !enrolled && !(await onEnroll?.())) {
        setEnrollFailed(true);
        return;
      }
      const next = parseWire(
        automaticBackupSettingSchema,
        await writeApiJson("/api/system/backup/auto", {
          method: "POST",
          writeToken,
          body: { enabled: !status.enabled },
        }),
      );
      setStatus({ ...next, state: status.state });
      setRetry((value) => value + 1);
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : "Automatic backups could not be changed.";
      try {
        setStatus(parseWire(automaticBackupStatusSchema, await readApiJson("/api/system/backup/auto/status")));
      } catch {
        setStatus(null);
      }
      setError(message);
    } finally {
      writing.current = false;
      setPending(false);
    }
  }
  const statusText = pending
    ? "Saving…"
    : error
      ? `This setting could not be confirmed: ${error}`
      : !status
        ? "Checking this setting…"
        : !status.supported
          ? "Backing up by itself is not available here."
          : status.state === "failed"
            ? "The last automatic backup failed."
            : null;
  return (
    <SettingsRow
      id="automatic-backups"
      title="Back up by itself"
      description="When you start the app and the last backup is more than a day old, it makes a new one in the background."
      notes={
        <>
          {statusText && <p role="status">{statusText}</p>}
          {enrollFailed && enrollError && <p role="alert">Not turned on: {enrollError}</p>}
          {status?.reason && !onEnroll && <p>{status.reason}</p>}
          {status?.supported && !status.enabled && onEnroll && (
            <p>Uses the backup folder below. {backupReplacementExplanation}</p>
          )}
          {status && blocked && <p>Choose a backup folder first.</p>}
          {error && (
            <button
              type="button"
              className="safety-action safety-action--quiet"
              disabled={pending}
              onClick={() => setRetry((value) => value + 1)}
            >
              Try again
            </button>
          )}
        </>
      }
    >
      <SettingsSwitch
        checked={status?.enabled ?? false}
        disabled={pending || busy || !writeToken || !status?.supported || blocked}
        onChange={() => void save()}
      />
    </SettingsRow>
  );
}
