import { automaticBackupStatusSchema } from "@mtg-tool/shared";
import { useCallback, useRef, useState } from "react";
import { parseWire, readApiJson } from "../api/client.js";

const preferenceKey = "mtg-tool.backup-reminder.never";
const sessionKey = "mtg-tool.backup-reminder.shown";

function eligible() {
  try {
    if (localStorage.getItem(preferenceKey) || sessionStorage.getItem(sessionKey)) return false;
    // Probe writes too: a readable store may still be blocked or full.
    for (const storage of [localStorage, sessionStorage]) {
      storage.setItem(`${sessionKey}.probe`, "1");
      storage.removeItem(`${sessionKey}.probe`);
    }
    return true;
  } catch {
    return false;
  }
}

export function useAutomaticBackupReminder() {
  const [visible, setVisible] = useState(false);
  const [never, setNever] = useState(false);
  const pending = useRef(false);
  const consumed = useRef(false);
  const afterSave = useCallback(() => {
    if (pending.current || consumed.current || !eligible()) return;
    pending.current = true;
    void (async () => {
      try {
        const status = parseWire(automaticBackupStatusSchema, await readApiJson("/api/system/backup/auto/status"));
        if (!status.supported || status.enabled || status.reason || !eligible()) return;
        sessionStorage.setItem(sessionKey, "1");
        consumed.current = true;
        setVisible(true);
      } catch {
        // A reminder requires confirmed settings and usable preferences.
      } finally {
        pending.current = false;
      }
    })();
  }, []);
  const optOut = () => {
    setNever(true);
    try {
      localStorage.setItem(preferenceKey, "1");
    } catch {
      setVisible(false);
    }
  };
  return { visible, never, afterSave, optOut, dismiss: () => setVisible(false) };
}

export function AutomaticBackupReminder({
  reminder,
  onOpenSettings,
}: {
  reminder: ReturnType<typeof useAutomaticBackupReminder>;
  onOpenSettings: () => void;
}) {
  return (
    <>
      <div className="deck-undo-live" role="status">
        {reminder.visible ? "Turn on automatic backups?" : ""}
      </div>
      <div className="deck-undo-live" role="status">
        {reminder.never ? "You could lose your collection and decks if something goes wrong." : ""}
      </div>
      {reminder.visible && (
        <aside className="automatic-backup-reminder" aria-label="Automatic backup reminder">
          <p>Turn on automatic backups?</p>
          <button
            type="button"
            onClick={() => {
              reminder.dismiss();
              onOpenSettings();
            }}
          >
            Open backup settings
          </button>
          <button type="button" onClick={reminder.dismiss}>
            Dismiss
          </button>
          <label>
            <input type="checkbox" checked={reminder.never} disabled={reminder.never} onChange={reminder.optOut} />{" "}
            Never remind me
          </label>
          {reminder.never && <p>You could lose your collection and decks if something goes wrong.</p>}
        </aside>
      )}
    </>
  );
}
