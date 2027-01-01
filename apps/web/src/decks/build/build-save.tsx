import { useEffect, useRef, useState } from "react";
import { parseAppRoute, parseSettingsSection, setLeaveGuard } from "../../navigation.js";
import { SheetActions, SheetDialog } from "../../shared/sheet.js";
import type { DeckWorkspace } from "../use-deck-workspace.js";

/** The Navigation API slice used to name history entries; absent in older engines and the test DOM. */
type NavigationApi = {
  currentEntry: { key: string; url: string | null } | null;
  entries(): { key: string }[];
  traverseTo(key: string): { committed: Promise<unknown>; finished: Promise<unknown> };
  addEventListener(type: "currententrychange", listener: () => void): void;
  removeEventListener(type: "currententrychange", listener: () => void): void;
};
const navigationApi = () => (window as { navigation?: NavigationApi }).navigation;

/** Build mode keeps edits as a draft; Save (or Ctrl+S) writes them as one revision. */
export function BuildSaveButton({ workspace }: { workspace: DeckWorkspace }) {
  const current = useRef(workspace);
  current.current = workspace;
  const canSave = workspace.saveState === "unsaved" || workspace.saveState === "failed";
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey || event.key.toLowerCase() !== "s")
        return;
      // The browser's own "save page" never applies here.
      event.preventDefault();
      // Build decisions and overlays own the keyboard; the picker also holds an uncommitted quantity draft.
      if (
        document.querySelector(
          "dialog.build-leave-dialog[open], .build-key-help, #settings-overlay[open], .deck-printing-sheet",
        )
      )
        return;
      const w = current.current;
      if ((w.saveState === "unsaved" || w.saveState === "failed") && !w.constructionBusy) void w.saveDraft();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, []);
  return (
    <button
      type="button"
      className="primary-button build-save"
      // aria-disabled keeps focus on Save after it writes, instead of dropping it to the page.
      aria-disabled={!canSave}
      title="Save (Ctrl+S)"
      aria-keyshortcuts="Control+S"
      onClick={() => canSave && void workspace.saveDraft()}
    >
      Save
    </button>
  );
}

/** Validate checks a saved version; with unsaved edits it asks first, and Cancel (or Escape) leaves the draft untouched (#1673). */
export function SaveAndValidateDialog({ onConfirm, onCancel }: { onConfirm: () => void; onCancel: () => void }) {
  const cancel = useRef<HTMLButtonElement>(null);
  // The dialog's own first-control focus runs before this parent effect, so this one wins: start on the safe choice.
  useEffect(() => cancel.current?.focus(), []);
  return (
    <SheetDialog
      title="Save and validate?"
      subtitle="Validation checks a saved version. Your unsaved changes will be saved as a new revision first."
      className="build-leave-dialog"
      onClose={onCancel}
    >
      <SheetActions>
        <button type="button" className="sheet-primary" onClick={onConfirm}>
          Save and validate
        </button>
        <button ref={cancel} type="button" className="sheet-text-button" onClick={onCancel}>
          Cancel
        </button>
      </SheetActions>
    </SheetDialog>
  );
}

/** Asks Save / Leave without saving / Keep editing before a dirty Build draft is left by the back arrow, the Build toggle, any other navigation. */
export function BuildLeaveGuard({ workspace }: { workspace: DeckWorkspace }) {
  const { leaveAction, setLeaveAction } = workspace;
  const keepEditing = useRef<HTMLButtonElement>(null);
  const [busy, setBusy] = useState(false);
  // Bumped when Keep editing abandons a save, so its late answer cannot touch a newer dialog.
  const counter = useRef(0);
  const current = useRef(workspace);
  current.current = workspace;
  // The left-behind entry (by identity, never by address: URLs repeat) and the one the user asked for; set while a decision is pending, so later links only return to `originKey`.
  const pending = useRef<{ restoreUrl: string; originKey?: string; destKey?: string } | null>(null);
  // The entry the user is validly on: the last one that was clean, the same deck, or Settings.
  const settledKey = useRef(navigationApi()?.currentEntry?.key);
  useEffect(() => {
    const nav = navigationApi();
    const settle = () => {
      const entry = nav?.currentEntry;
      if (!entry?.url) return;
      const w = current.current;
      const hash = new URL(entry.url).hash;
      const next = parseAppRoute(hash);
      if (!w.draftUnsaved || parseSettingsSection(hash) || (next.view === "decks" && next.deckId === w.deckId))
        settledKey.current = entry.key;
    };
    nav?.addEventListener("currententrychange", settle);
    const traverse = (key?: string) => {
      if (!key || !nav?.entries().some((entry) => entry.key === key)) return false;
      if (nav.currentEntry?.key !== key) {
        // A failed or superseded traversal is the user moving again; nothing to repair.
        const traversal = nav.traverseTo(key);
        traversal.committed.catch(() => {});
        traversal.finished.catch(() => {});
      }
      return true;
    };
    setLeaveGuard({
      vetoHashChange: (event) => {
        const w = current.current;
        // A clean draft, the same deck's own routes and the Settings overlay pass through.
        if (!w.draftUnsaved) return false;
        const target = new URL(event.newURL).hash;
        const next = parseAppRoute(target);
        if (parseSettingsSection(target) || (next.view === "decks" && next.deckId === w.deckId)) return false;
        const asking = pending.current !== null;
        pending.current ??= {
          restoreUrl: event.oldURL,
          originKey: settledKey.current,
          // Rapid links can advance currentEntry before the first hashchange runs.
          destKey: nav?.currentEntry?.url === event.newURL ? nav.currentEntry.key : undefined,
        };
        // A hash change cannot be cancelled: step history back to the entry it left, so none is lost or doubled, before the shell routes.
        if (!traverse(pending.current.originKey))
          window.history.replaceState(window.history.state, "", pending.current.restoreUrl);
        const { destKey } = pending.current;
        if (!asking)
          w.guardLeave(() => {
            // Approval retraces the same step, so Forward still reaches this deck; without the API the hash is set.
            if (nav?.currentEntry?.key === destKey || !traverse(destKey)) window.location.hash = target;
          });
        return true;
      },
      ask: (action) => {
        if (!current.current.draftUnsaved) return false;
        if (pending.current === null) current.current.guardLeave(action);
        return true;
      },
    });
    return () => {
      nav?.removeEventListener("currententrychange", settle);
      setLeaveGuard(null);
    };
  }, []);
  useEffect(() => {
    if (!leaveAction) pending.current = null;
  }, [leaveAction]);
  // The dialog's own first-control focus runs before this parent effect, so this one wins: start on the safe choice.
  useEffect(() => {
    if (leaveAction) keepEditing.current?.focus();
  }, [leaveAction]);
  // Disabling the pressed Save button must not drop keyboard focus to the page.
  useEffect(() => {
    if (!busy) return;
    const active = document.activeElement;
    if (!(active instanceof HTMLElement) || !active.closest("dialog") || active.matches(":disabled"))
      keepEditing.current?.focus();
  }, [busy]);
  if (!leaveAction) return null;
  const finish = async (leave: boolean) => {
    const attempt = counter.current;
    setBusy(true);
    try {
      // A failed Save keeps the draft; its error shows in the save-failure bar.
      if (leave) workspace.discardUnsavedEdits();
      else {
        const saved = await workspace.saveDraft();
        if (attempt !== counter.current) return;
        if (!saved) {
          setLeaveAction(null);
          return;
        }
      }
      if (attempt !== counter.current) return;
      setLeaveAction(null);
      pending.current = null;
      leaveAction();
    } finally {
      if (attempt === counter.current) setBusy(false);
    }
  };
  return (
    <SheetDialog
      title="Save your changes?"
      label="Unsaved changes"
      subtitle="This deck has changes that are not saved yet."
      busy={busy}
      className="build-leave-dialog"
      onClose={() => setLeaveAction(null)}
    >
      <SheetActions>
        <button type="button" className="sheet-danger" disabled={busy} onClick={() => void finish(true)}>
          Leave without saving
        </button>
        <button type="button" className="sheet-primary" disabled={busy} onClick={() => void finish(false)}>
          {busy ? "Saving…" : "Save"}
        </button>
        <button
          ref={keepEditing}
          type="button"
          className="sheet-text-button"
          onClick={() => {
            counter.current += 1;
            setBusy(false);
            setLeaveAction(null);
          }}
        >
          Keep editing
        </button>
      </SheetActions>
    </SheetDialog>
  );
}
