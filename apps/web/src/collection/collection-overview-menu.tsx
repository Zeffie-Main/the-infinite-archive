import {
  type CSSProperties,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import { useBackdropDismiss } from "../shared/backdrop-dismiss.js";
import { placeViewportPanel } from "../shared/floating-panel-placement.js";
import { Icon } from "../shared/icons.js";
import { containFocus } from "../shared/modal-focus.js";
import { BinderDialog } from "./binder-dialog.js";
import {
  EXPORT_TOAST_TIMEOUT_MS,
  allCollectionsNotice,
  requestAllCollectionsCsv,
  saveCsvDownload,
} from "./collection-export-download.js";
import type { ImportBusyState } from "./collection-import-panel.js";
import "./collection-overview-menu.css";

export type CollectionOverviewCommand = { id: "import" | "export-all" | "new-binder" | "settings"; token: number };

/**
 * Compact overview actions. The popover uses dialog semantics because its three
 * actions open a nested panel or modal dialogs; native Tab order and Escape are
 * the expected keyboard model rather than a roving menu/menuitem pattern.
 */
export function CollectionOptionsMenu({
  active,
  importAvailable,
  importExpanded,
  importBusy,
  importPendingLabel,
  metadataAvailable,
  hideOverviewValues,
  binderCount,
  writeToken,
  anchorRef,
  onToggleImport,
  onSaveDisplayPreferences,
  onResetDisplayPreferences,
  onCreated,
  command,
  onCommandHandled,
}: {
  active: boolean;
  importAvailable: boolean;
  importExpanded: boolean;
  importBusy: ImportBusyState;
  importPendingLabel: string;
  metadataAvailable: boolean;
  hideOverviewValues: boolean;
  binderCount: number;
  writeToken: string;
  anchorRef: RefObject<HTMLButtonElement | null>;
  onToggleImport: () => void;
  onSaveDisplayPreferences: (hideOverviewValues: boolean) => boolean;
  onResetDisplayPreferences: () => boolean;
  onCreated: (collectionId: string) => void;
  /** Right-click actions reuse this menu's import sheet and dialogs. */
  command?: CollectionOverviewCommand | null;
  /** Clears the consumed command in the parent so a remount cannot replay it. */
  onCommandHandled?: (token: number) => void;
}) {
  const baseId = useId();
  const menuId = "collection-options-menu";
  const settingsTitleId = `${baseId}-settings-title`;
  const exportTitleId = `${baseId}-export-title`;
  const [menuOpen, setMenuOpen] = useState(false);
  const [menuPosition, setMenuPosition] = useState<CSSProperties>();
  const [exportOpen, setExportOpen] = useState(false);
  const [exportBusy, setExportBusy] = useState(false);
  const [exportError, setExportError] = useState("");
  const [exportNotice, setExportNotice] = useState("");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsHideValues, setSettingsHideValues] = useState(hideOverviewValues);
  const [settingsError, setSettingsError] = useState("");
  const [newBinderOpen, setNewBinderOpen] = useState(false);
  const menu = useRef<HTMLDivElement | null>(null);
  const firstAction = useRef<HTMLButtonElement | null>(null);
  const settingsDialog = useRef<HTMLDivElement | null>(null);
  const settingsHeading = useRef<HTMLHeadingElement | null>(null);
  const exportDialog = useRef<HTMLDivElement | null>(null);
  const exportHeading = useRef<HTMLHeadingElement | null>(null);
  const pendingExport = useRef<AbortController | null>(null);
  const exportToken = useRef(0);
  const activeRef = useRef(active);
  activeRef.current = active;

  const focusAnchor = useCallback(() => {
    window.requestAnimationFrame(() => {
      if (activeRef.current) anchorRef.current?.focus();
    });
  }, [anchorRef]);

  const dismissMenu = useCallback(
    (restoreFocus = true) => {
      setMenuOpen(false);
      if (restoreFocus) focusAnchor();
    },
    [focusAnchor],
  );

  const dismissSettings = useCallback(
    (restoreFocus = true) => {
      setSettingsOpen(false);
      setSettingsError("");
      if (restoreFocus) focusAnchor();
    },
    [focusAnchor],
  );

  const dismissExport = useCallback(
    (restoreFocus = true) => {
      pendingExport.current?.abort();
      pendingExport.current = null;
      exportToken.current += 1;
      setExportOpen(false);
      setExportBusy(false);
      setExportError("");
      if (restoreFocus) focusAnchor();
    },
    [focusAnchor],
  );

  // Backdrop dismissal reuses the same functions as Cancel/Escape (including
  // focus restoration). It stays disabled while an export is being prepared or
  // the display setting has an unsaved edit.
  const exportBackdrop = useBackdropDismiss(dismissExport, !exportBusy, exportDialog);
  const settingsBackdrop = useBackdropDismiss(
    dismissSettings,
    settingsHideValues === hideOverviewValues,
    settingsDialog,
  );

  // Leaving the visible overview closes transient chrome and prevents a read
  // that started on that screen from creating a late download.
  useEffect(() => {
    if (active) return;
    setMenuOpen(false);
    pendingExport.current?.abort();
    pendingExport.current = null;
    exportToken.current += 1;
    setExportOpen(false);
    setExportBusy(false);
    setExportError("");
    setExportNotice("");
    setSettingsOpen(false);
    setSettingsError("");
  }, [active]);

  useEffect(() => {
    if (!exportNotice) return;
    const timer = window.setTimeout(() => setExportNotice(""), EXPORT_TOAST_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [exportNotice]);

  useEffect(
    () => () => {
      pendingExport.current?.abort();
      pendingExport.current = null;
      exportToken.current += 1;
    },
    [],
  );

  useEffect(() => {
    if (!menuOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissMenu();
    };
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node)) return;
      if (anchorRef.current?.contains(event.target) || menu.current?.contains(event.target)) return;
      // An outside click moves focus to the user's own target; do not reclaim it.
      dismissMenu(false);
    };
    const onFocusIn = (event: FocusEvent) => {
      if (!(event.target instanceof Node)) return;
      if (anchorRef.current?.contains(event.target) || menu.current?.contains(event.target)) return;
      dismissMenu(false);
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("focusin", onFocusIn);
    const frame = window.requestAnimationFrame(() => firstAction.current?.focus());
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("focusin", onFocusIn);
      window.cancelAnimationFrame(frame);
    };
  }, [anchorRef, dismissMenu, menuOpen]);

  // Anchor the portaled popover to the compact trigger. Repositioning follows
  // resize/scroll; an off-screen anchor closes without pulling focus to it.
  useLayoutEffect(() => {
    if (!menuOpen) return;
    const positionMenu = () => {
      const trigger = anchorRef.current;
      if (!trigger || !menu.current) return;
      const triggerRect = trigger.getBoundingClientRect();
      const menuRect = menu.current.getBoundingClientRect();
      setMenuPosition(placeViewportPanel(menu.current, triggerRect, menuRect));
    };
    positionMenu();
    const resizeObserver = new ResizeObserver(positionMenu);
    if (menu.current) resizeObserver.observe(menu.current);
    resizeObserver.observe(document.documentElement);
    const visualViewport = window.visualViewport;
    const closeOrReposition = () => {
      const triggerRect = anchorRef.current?.getBoundingClientRect();
      if (
        triggerRect &&
        (triggerRect.bottom <= 0 ||
          triggerRect.top >= window.innerHeight ||
          triggerRect.right <= 0 ||
          triggerRect.left >= window.innerWidth)
      ) {
        dismissMenu(false);
        return;
      }
      positionMenu();
    };
    window.addEventListener("resize", positionMenu);
    window.addEventListener("scroll", closeOrReposition, true);
    visualViewport?.addEventListener("resize", positionMenu);
    visualViewport?.addEventListener("scroll", closeOrReposition);
    return () => {
      resizeObserver.disconnect();
      window.removeEventListener("resize", positionMenu);
      window.removeEventListener("scroll", closeOrReposition, true);
      visualViewport?.removeEventListener("resize", positionMenu);
      visualViewport?.removeEventListener("scroll", closeOrReposition);
    };
  }, [anchorRef, dismissMenu, menuOpen]);

  useEffect(() => {
    if (!settingsOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissSettings();
    };
    window.addEventListener("keydown", onKeyDown);
    const frame = window.requestAnimationFrame(() => settingsHeading.current?.focus());
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.cancelAnimationFrame(frame);
    };
  }, [dismissSettings, settingsOpen]);

  useEffect(() => {
    if (!exportOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      dismissExport();
    };
    window.addEventListener("keydown", onKeyDown);
    const frame = window.requestAnimationFrame(() => exportHeading.current?.focus());
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.cancelAnimationFrame(frame);
    };
  }, [dismissExport, exportOpen]);

  const openMenu = () => {
    if (!active || !importAvailable) return;
    setMenuOpen(true);
  };

  const showSettings = () => {
    setMenuOpen(false);
    setSettingsHideValues(hideOverviewValues);
    setSettingsError("");
    setSettingsOpen(true);
  };

  const showExport = () => {
    setMenuOpen(false);
    setExportError("");
    setExportNotice("");
    setExportOpen(true);
  };

  // The overview's right-click menu has no dialog state of its own; it sends the
  // same action through this menu so the import sheet and dialogs stay single.
  const handledCommand = useRef(0);
  useEffect(() => {
    if (!command || !active || handledCommand.current === command.token) return;
    handledCommand.current = command.token;
    onCommandHandled?.(command.token);
    if (command.id === "new-binder") {
      if (metadataAvailable) setNewBinderOpen(true);
      return;
    }
    if (command.id === "settings") {
      showSettings();
      return;
    }
    if (command.id === "export-all") {
      if (metadataAvailable) {
        setMenuOpen(false);
        setExportError("");
        setExportNotice("");
        setExportOpen(true);
      }
      return;
    }
    if (importBusy === "idle") onToggleImport();
  }, [active, command, importBusy, importExpanded, metadataAvailable, onCommandHandled, onToggleImport]);

  const saveSettings = () => {
    if (!onSaveDisplayPreferences(settingsHideValues)) {
      setSettingsError("This browser could not save the display setting.");
      return;
    }
    dismissSettings();
  };

  const resetSettings = () => {
    if (!onResetDisplayPreferences()) {
      setSettingsError("This browser could not save the display setting.");
      return;
    }
    setSettingsHideValues(false);
    dismissSettings();
  };

  const exportAll = async () => {
    if (pendingExport.current) return;
    const controller = new AbortController();
    pendingExport.current = controller;
    const token = ++exportToken.current;
    setExportBusy(true);
    setExportError("");
    setExportNotice("");
    try {
      // Preserve the exact response body bytes; no CSV decoding or rewriting.
      const { blob, filename, counts } = await requestAllCollectionsCsv(controller.signal);
      if (
        controller.signal.aborted ||
        pendingExport.current !== controller ||
        exportToken.current !== token ||
        !activeRef.current
      ) {
        return;
      }
      saveCsvDownload(blob, filename);
      setExportNotice(allCollectionsNotice(counts));
      dismissExport();
    } catch (cause) {
      if (
        controller.signal.aborted ||
        pendingExport.current !== controller ||
        exportToken.current !== token ||
        !activeRef.current
      ) {
        return;
      }
      setExportError(cause instanceof Error ? cause.message : "Export failed.");
    } finally {
      if (pendingExport.current === controller) {
        pendingExport.current = null;
        setExportBusy(false);
      }
    }
  };

  const containDialogFocus = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    containFocus(event.currentTarget, event);
  };

  return (
    <div className="collection-options">
      <div className="collection-options__actions">
        <button
          type="button"
          className="collection-new-binder"
          aria-label="New binder"
          title="New binder"
          disabled={!active || !metadataAvailable}
          onClick={() => setNewBinderOpen(true)}
        >
          <Icon name="folder-plus" className={binderCount === 0 ? undefined : "ui-icon--button"} />
          {binderCount === 0 && <span>New binder</span>}
        </button>
        <button
          ref={anchorRef}
          type="button"
          className="collection-options__trigger"
          aria-label="Collection options"
          aria-haspopup="dialog"
          aria-expanded={menuOpen}
          aria-controls={menuId}
          aria-busy={importBusy !== "idle"}
          disabled={!active}
          title="Collection options"
          onClick={() => (menuOpen ? dismissMenu() : openMenu())}
        >
          <Icon name="dots" className="ui-icon--button" />
        </button>
      </div>
      {importPendingLabel && (
        <span className="collection-import-pending" role="status">
          {importPendingLabel}
        </span>
      )}
      {exportNotice && (
        <div className="deck-message" role="status">
          <span>{exportNotice}</span>
          <button type="button" onClick={() => setExportNotice("")}>
            Dismiss
          </button>
        </div>
      )}
      {menuOpen &&
        createPortal(
          <div
            className="collection-options__menu"
            id={menuId}
            ref={menu}
            style={menuPosition}
            role="dialog"
            aria-label="Collection options"
            onKeyDown={containDialogFocus}
          >
            <p className="collection-options__menu-title">Collection options</p>
            <button
              ref={firstAction}
              type="button"
              className="collection-options__action"
              aria-label={importExpanded ? "Hide import" : "Import"}
              disabled={importBusy !== "idle"}
              title={importBusy !== "idle" ? "Wait for the current operation to finish." : undefined}
              onClick={() => {
                if (importBusy !== "idle") return;
                setMenuOpen(false);
                onToggleImport();
              }}
            >
              <span>{importExpanded ? "Hide import" : "Import"}</span>
              <small>{importExpanded ? "Collapse the panel" : "Text or CSV"}</small>
            </button>
            <button
              type="button"
              className="collection-options__action"
              aria-label="Export all collections"
              disabled={!metadataAvailable}
              title={
                metadataAvailable ? "Download every active binder as one CSV" : "Available after collections are set up"
              }
              onClick={showExport}
            >
              <span>Export all collections</span>
              <small>One CSV</small>
            </button>
            <button
              type="button"
              className="collection-options__action"
              aria-label="New binder"
              disabled={!metadataAvailable}
              title={metadataAvailable ? undefined : "Available after collections are set up"}
              onClick={() => {
                setMenuOpen(false);
                setNewBinderOpen(true);
              }}
            >
              <span>New binder</span>
              <small>Empty binder</small>
            </button>
            <button type="button" className="collection-options__action" aria-label="Settings" onClick={showSettings}>
              <span>Settings</span>
              <small>Display</small>
            </button>
          </div>,
          document.body,
        )}
      {exportOpen &&
        createPortal(
          <div className="collection-options-backdrop" {...exportBackdrop}>
            <div
              className="collection-options-dialog"
              ref={exportDialog}
              role="dialog"
              aria-modal="true"
              aria-labelledby={exportTitleId}
              onKeyDown={containDialogFocus}
            >
              <h2 id={exportTitleId} ref={exportHeading} tabIndex={-1}>
                Export all collections
              </h2>
              <p>
                One CSV file with every card in your binders. Importing it later puts all the cards into one binder.
              </p>
              {exportError && (
                <p className="collection-options-dialog__error" role="alert">
                  {exportError}
                </p>
              )}
              <div className="collection-options-dialog__actions">
                <button type="button" onClick={() => dismissExport()}>
                  Cancel
                </button>
                <button
                  type="button"
                  className="collection-options-dialog__primary"
                  disabled={exportBusy}
                  onClick={() => void exportAll()}
                >
                  {exportBusy ? "Preparing\u2026" : "Export CSV"}
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
      {newBinderOpen && (
        <BinderDialog
          writeToken={writeToken}
          onCancel={() => setNewBinderOpen(false)}
          onSaved={(collectionId) => {
            setNewBinderOpen(false);
            onCreated(collectionId);
          }}
        />
      )}
      {settingsOpen &&
        createPortal(
          <div className="collection-options-backdrop" {...settingsBackdrop}>
            <div
              className="collection-options-dialog"
              ref={settingsDialog}
              role="dialog"
              aria-modal="true"
              aria-labelledby={settingsTitleId}
              onKeyDown={containDialogFocus}
            >
              <h2 id={settingsTitleId} ref={settingsHeading} tabIndex={-1}>
                Collection display
              </h2>
              <label className="collection-options-setting">
                <input
                  type="checkbox"
                  checked={settingsHideValues}
                  onChange={(event) => setSettingsHideValues(event.currentTarget.checked)}
                />
                <span>
                  <strong>Hide overview values</strong>
                  <small>Card counts stay visible.</small>
                </span>
              </label>
              {settingsError && (
                <p className="collection-options-dialog__error" role="alert">
                  {settingsError}
                </p>
              )}
              <div className="collection-options-dialog__actions">
                <button type="button" onClick={resetSettings}>
                  Reset
                </button>
                <button type="button" onClick={() => dismissSettings()}>
                  Cancel
                </button>
                <button type="button" className="collection-options-dialog__primary" onClick={saveSettings}>
                  Save
                </button>
              </div>
            </div>
          </div>,
          document.body,
        )}
    </div>
  );
}
